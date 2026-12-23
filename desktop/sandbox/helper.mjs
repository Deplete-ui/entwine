// One sandboxed command, in a process of its own (the engine takes one set of rules per process).
// Started by entwine (Grok's commands: the request and the answers go over IPC) or by the shell
// wrapper Claude Code runs (argv: a request file and Git's folder; the command on stdin; answers
// over HTTP to the hub). Prints the command's own output and ends with its exit code. When the
// sandbox can't start, nothing runs.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';

const NOT_RUN = 126; // the shell's own code for "found, but could not be run"
const BUSY_RETRY_MS = 400;
const BUSY_FOR_MS = 10 * 60_000; // Windows has ports for five commands at once: later ones wait their turn
const SETTLE_MS = 150; // macOS reports what it blocked through the system log, a moment later
const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** entwine started this process itself. */
function ipcLink() {
  let nextId = 0; const waiting = new Map();
  let begin; const request = new Promise((r) => { begin = r; });
  process.on('message', (m) => { if (m.type === 'request') begin(m.request); else waiting.get(m.id)?.(m.answer); });
  process.on('disconnect', () => process.exit(1)); // entwine is gone: so is the command
  return {
    request: () => request,
    start: async () => ({}),
    ask: (host) => new Promise((r) => { const id = nextId++; waiting.set(id, r); process.send({ type: 'ask', id, host }); }),
    started: () => process.send({ type: 'started' }),
    done: (result) => new Promise((r) => { process.send({ type: 'result', ...result }, () => r()); }),
  };
}

const readStdin = async () => { const all = []; for await (const c of process.stdin) all.push(c); return Buffer.concat(all).toString('utf8'); };

/** Claude Code writes its command for the user's own shell, zsh on a Mac. */
const posixShell = (script) => {
  const names = /\/shell-snapshots\/snapshot-zsh-/.test(script) ? ['/bin/zsh', '/usr/bin/zsh', '/bin/bash'] : ['/bin/bash', '/usr/bin/bash'];
  return names.find((f) => fs.existsSync(f)) ?? '/bin/sh';
};

/** Claude Code started this process, through the wrapper. */
function httpLink(file, gitFolder) {
  const { hub, srtWin } = JSON.parse(fs.readFileSync(file, 'utf8'));
  /** Waits as long as the user takes: node:http has no headers timeout (fetch does, 300 s). */
  const post = (body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(hub.url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), authorization: `Bearer ${hub.token}` } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => { try { if (res.statusCode !== 200) throw new Error(`entwine answered ${res.statusCode}`); resolve(JSON.parse(text)); } catch (err) { reject(err); } });
    });
    req.setTimeout(0);
    req.on('error', reject);
    req.end(data);
  });
  let script = '';
  return {
    request: async () => {
      script = await readStdin();
      const shell = WIN ? path.join(gitFolder, 'bin', 'bash.exe') : posixShell(script);
      if (WIN && !fs.existsSync(shell)) throw new Error(`Git Bash is not at ${shell}`);
      return { srtWin, script, bash: shell, cwd: process.cwd() };
    },
    start: () => post({ hook: 'sandbox_start', script, pid: process.pid, cwd: process.cwd() }),
    ask: async (host) => (await post({ hook: 'sandbox_host', script, host })).behavior === 'allow',
    started: () => {},
    done: async (result) => {
      const { note } = await post({ hook: 'sandbox_done', pid: process.pid, blocked: result.blocked ?? [] }).catch(() => ({}));
      if (note) process.stderr.write(`\n${note}\n`);
    },
  };
}

const within = (dir, p) => { const rel = path.relative(dir, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };

function engineConfig({ policy, srtWin }) {
  return {
    network: { allowedDomains: policy.domains, deniedDomains: [], allowLocalBinding: true },
    filesystem: { allowWrite: policy.allowWrite, denyWrite: policy.denyWrite, denyRead: policy.denyRead },
    ...(WIN ? { windows: { srtWin: { path: srtWin } } } : {}),
  };
}

/** Start the engine; on Windows wait while other commands hold its ports. */
async function engage(request, ask) {
  const asked = new Map();
  const onHost = ({ host }) => { if (!asked.has(host)) asked.set(host, Promise.resolve(ask(host)).catch(() => false)); return asked.get(host); };
  const until = Date.now() + BUSY_FOR_MS;
  for (;;) {
    try {
      await SandboxManager.initialize(engineConfig(request), onHost, true);
      return;
    } catch (err) {
      await SandboxManager.reset().catch(() => {});
      if (!/EADDRINUSE|no free port|port range/i.test(String(err?.message)) || Date.now() > until) throw err;
      await sleep(BUSY_RETRY_MS + Math.random() * BUSY_RETRY_MS);
    }
  }
}

/** What to run, and the shell that runs it. */
function shellFor(request) {
  if (request.script === undefined) return { line: request.line, shell: request.shell };
  if (!WIN) return { line: request.script, shell: request.bash };
  const file = path.join(request.policy.env.TMP, `run-${randomBytes(8).toString('hex')}.sh`); // too long, and too quoted, for a Windows command line
  fs.writeFileSync(file, request.script);
  return { line: file.replaceAll('\\', '/'), shell: { exe: request.bash, args: [] }, file };
}

const childEnv = (env, more) => { const { ELECTRON_RUN_AS_NODE, ...rest } = env; return { ...rest, ...more }; };
const finished = (child) => new Promise((resolve) => {
  child.on('error', (err) => { process.stderr.write(`could not run the command: ${err.message}\n`); resolve(NOT_RUN); });
  child.on('close', (code) => resolve(code ?? 1));
});

/**
 * Windows lets a command rename a folder it may change even when something inside is denied to it, and
 * then put its own copy in place. It refuses while anything inside is open, so hold the denied paths open.
 */
function pin(paths) {
  const open = paths.map((p) => (fs.statSync(p).isDirectory() ? fs.opendirSync(p) : { fd: fs.openSync(p, 'r'), closeSync() { fs.closeSync(this.fd); } }));
  return () => open.forEach((h) => h.closeSync());
}

/** "deny file-write-create /path" and the like, from the engine's log of one command. */
function refusals(commandId) {
  const found = (SandboxManager.getViolationsForCommand?.(commandId) ?? []).map((v) => /\b(file-(write|read)[\w-]*|network[\w-]*)\s+(.+)$/.exec(String(v.line ?? v))).filter(Boolean)
    .map((m) => ({ kind: m[2] ?? 'network', target: m[3].trim() }));
  return [...new Map(found.map((b) => [`${b.kind} ${b.target}`, b])).values()].slice(0, 20);
}

async function runSandboxed(request, link) {
  const { policy, cwd = policy.cwd } = request;
  if (policy.allowWrite.some((dir) => within(dir, import.meta.filename))) throw new Error("the sandbox's own files are in a folder this command may change");
  process.env.CLAUDE_CODE_TMPDIR = policy.env.TMPDIR; // the engine sets TMPDIR from it
  // The engine guards a fixed list of files in and under the folder it is started from (.git/config, .bashrc…): on Linux by putting
  // empty ones in the project, where "git add ." trips over them; and no "git init" or "git clone" works in there. entwine has a list of its own.
  process.chdir(policy.env.TMPDIR);
  await engage(request, link.ask);
  const { line, shell, file } = shellFor(request);
  const commandId = randomBytes(18).toString('base64url');
  const extra = { ...policy.env, ...request.env };
  const { argv, env } = await SandboxManager.wrapWithSandboxArgv(line, shell, undefined, undefined, cwd, { commandId, commandText: 'command' });
  if (WIN) argv.splice(argv.indexOf('--'), 0, ...Object.entries(extra).flatMap(([k, v]) => ['--env', `${k}=${v}`])); // the command gets an environment of its own there
  const unpin = WIN ? pin(policy.denyWrite) : () => {};
  link.started();
  const code = await finished(spawn(argv[0], argv.slice(1), { cwd, env: childEnv(env, WIN ? {} : extra), shell: false, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] }));
  unpin();
  if (file) fs.rmSync(file, { force: true });
  if (process.platform === 'darwin') await sleep(SETTLE_MS);
  const blocked = refusals(commandId);
  SandboxManager.cleanupAfterCommand?.();
  await SandboxManager.reset().catch(() => {});
  return { code, blocked };
}

async function main() {
  const link = process.send ? ipcLink() : httpLink(process.argv[2], process.argv[3]);
  let result;
  try {
    const request = await link.request();
    const { deny, outside, ...answer } = await link.start();
    if (deny) { process.stderr.write(`${deny}\n`); process.exit(NOT_RUN); }
    if (outside) result = { code: await finished(spawn(request.bash, ['-c', request.script], { env: childEnv(process.env, answer.env), windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] })) };
    else result = await runSandboxed({ ...request, ...answer }, link);
  } catch (err) {
    const reason = String(err?.message ?? err).slice(0, 600);
    result = { code: NOT_RUN, error: reason };
    if (!process.send) process.stderr.write(`entwine: the sandbox could not start, so this command did not run (${reason})\n`);
  }
  await link.done(result);
  process.exit(result.code);
}

main();
