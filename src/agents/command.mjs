// Running a command for an agent whose tools the hub runs itself: a pinned shell in the project
// folder, an environment with no keys in it, output capped (first and last 16 KB kept, killed past
// a hard cap), a timeout, and Stop. A kill always takes the whole process tree.
import { spawn } from 'node:child_process';
import path from 'node:path';

const KEEP_BYTES = 16 * 1024;
const KILL_GRACE_MS = 3000; // after a kill, stop waiting for pipes a stray grandchild still holds
const SECRET_ENV = /^(XAI_|ENTWINE_|DUET_|ANTHROPIC_|CLAUDE_CODE_OAUTH)|GROK/i; // LEGACY: DUET_ too

/**
 * Kill `child` and everything it started: taskkill /T /F on Windows; elsewhere SIGTERM to its
 * process group when it leads one (`group`), then SIGKILL to the group once `graceMs` passes;
 * else the same to the child alone.
 */
export function killTree(child, { spawnFn = spawn, platform = process.platform, group = false, killFn = process.kill, graceMs = KILL_GRACE_MS } = {}) {
  if (!child?.pid) return;
  if (platform === 'win32') {
    const tk = spawnFn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    tk.on?.('error', () => child.kill());
    return;
  }
  if (group) {
    try {
      killFn(-child.pid, 'SIGTERM');
      setTimeout(() => { try { killFn(-child.pid, 'SIGKILL'); } catch { /* the group is gone */ } }, graceMs).unref?.();
      return;
    } catch { /* not a group leader any more: fall through */ }
  }
  child.kill('SIGTERM');
  setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, graceMs).unref?.();
}

/**
 * Windows looks for a program in the folder it is started from before anywhere else, so a file named
 * git.exe in a project would run in git's place. With this set, entwine's own programs are never found there.
 */
const ONLY_FROM_PATH = 'NoDefaultCurrentDirectoryInExePath';
const setHere = process.platform === 'win32' && process.env[ONLY_FROM_PATH] === undefined;
if (setHere) process.env[ONLY_FROM_PATH] = '1';

/** The environment a command runs with: the hub's, minus every key and hub setting. */
export function commandEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !SECRET_ENV.test(k) && !(setHere && k === ONLY_FROM_PATH))); // a project's own gradlew keeps working by its bare name
}

/**
 * What a command gets on top when the user let it out of the sandbox: other commands could write in
 * the folder it starts in, so no program is found there by its bare name, and no git repo without a .git.
 */
export const OUTSIDE_ENV = { ...(process.platform === 'win32' ? { [ONLY_FROM_PATH]: '1' } : {}), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.bareRepository', GIT_CONFIG_VALUE_0: 'explicit' };

/** What the agent is told when the sandbox stopped part of its command. */
export const blockedNote = (blocked) => `[entwine's sandbox stopped this command from changing ${blocked.map(({ target, aside }) => `${target} ${aside ? `(now ${aside})` : '(it could not be moved away: delete it)'}`).join(', ')}]`;

const kb = (n) => `${Math.round(n / 1024)} KB`;
const MB = 1024 * 1024;
const size = (n) => (n >= MB && n % MB === 0 ? `${n / MB} MB` : kb(n));

/**
 * `command` escaped so an outer cmd passes it to an inner one unchanged: metacharacters and quotes
 * caret-escaped (the outer never enters quote mode), and a caret after every % but a final one, so
 * each %name% the outer sees starts with ^, is undefined and stays as typed; the outer's caret pass
 * then removes it, and only the inner cmd expands variables, once, as a prompt would.
 */
export const caretEscape = (command) => command.replace(/[\^&|<>()"]/g, '^$&').replace(/%(?![\^\r]|$)/g, '%^'); // cmd deletes CRs before its caret pass

/**
 * The shell to run `command` with, never taken from COMSPEC or SHELL. On Windows a pinned cmd.exe
 * switches the console to UTF-8 and then runs the command in a second cmd: cmd fixes its output code
 * page when it reads a line, so built-ins (cd, dir, echo) would otherwise print names like é in the
 * OEM code page. With `bash` that one runs it, wherever it is.
 */
function shell(command, bash) {
  if (bash) return { file: bash, args: ['-c', command], opts: { detached: process.platform !== 'win32' }, inside: { script: command, bash } };
  if (process.platform !== 'win32') return { file: '/bin/sh', args: ['-c', command], opts: { detached: true }, inside: { line: command, shell: '/bin/sh' } };
  const file = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const line = `chcp 65001>nul & "${file}" /d /s /c ^"${caretEscape(command)}^"`;
  // /v:off: the outer cmd never expands !VAR!, even where the registry turns delayed expansion on
  const args = ['/d', '/v:off', '/s', '/c'];
  return { file, args: [...args, `"${line}"`], opts: { windowsVerbatimArguments: true }, inside: { line, shell: { exe: file, args } } };
}

/**
 * Run one approved command in `cwd`. Resolves (never rejects) with the output to show the model:
 * `{ text, isError, exitCode, killed: 'timeout'|'output'|'stop'|null }`.
 * With `sandbox` (see src/sandbox/sandbox.mjs) it runs there or not at all; `outside`: the user let it out of there.
 * `timeoutMs` null: no limit. `onOutput(read)` gets, once, a function for the output so far; `vars` are added to its environment.
 */
export function runCommand({ cwd, command, signal, sandbox = null, outside = false, timeoutMs = 120_000, hardCapBytes = 2 * MB, bash = null, vars = {}, exitNote = true, onOutput = () => {} }) {
  if (signal?.aborted) return Promise.resolve({ text: '[stopped before it started]', isError: true, exitCode: null, killed: 'stop' });
  // cmd drops CRs and stops at a line break, so what ran would differ from the approved text
  if (process.platform === 'win32' && !bash && /[\r\n]/.test(command)) return Promise.resolve({ text: 'a command here must be one line: join commands with &', isError: true, exitCode: null, killed: null });
  return new Promise((resolve) => {
    const { file, args, opts, inside } = shell(command, bash);
    let child; let boxed = null; let timer = null;
    const hold = () => clearTimeout(timer); // the clock stops while the command waits for its turn or for the user
    const run = () => { hold(); if (!done && timeoutMs !== null) timer = setTimeout(() => kill('timeout'), timeoutMs); };
    try {
      if (sandbox) { boxed = sandbox.start({ ...inside, vars, command, waiting: (on) => (on ? hold() : run()) }); child = boxed.child; } else child = spawn(file, args, { cwd, env: { ...commandEnv(), ...vars, ...(outside ? OUTSIDE_ENV : {}) }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...opts });
    } catch (err) {
      resolve({ text: `could not start the shell: ${err.message}`, isError: true, exitCode: null, killed: null });
      return;
    }
    let head = Buffer.alloc(0); let tail = Buffer.alloc(0); let total = 0;
    let killed = null; let done = false; let grace = null;
    const read = () => { const omitted = total - head.length - tail.length; return head.toString('utf8') + (omitted > 0 ? `\n[… ${omitted} bytes omitted …]\n` : '') + tail.toString('utf8'); };
    onOutput(read);
    const kill = (why) => {
      if (killed || done) return;
      killed = why;
      killTree(child, { group: true });
      grace = setTimeout(() => finish(null), KILL_GRACE_MS);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (head.length < KEEP_BYTES) {
        const take = Math.min(KEEP_BYTES - head.length, chunk.length);
        head = Buffer.concat([head, chunk.subarray(0, take)]);
        chunk = chunk.subarray(take);
      }
      if (chunk.length) { tail = Buffer.concat([tail, chunk]); if (tail.length > KEEP_BYTES) tail = tail.subarray(tail.length - KEEP_BYTES); }
      if (total > hardCapBytes) kill('output');
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    if (boxed) boxed.started.then(run); else run();
    const onAbort = () => kill('stop');
    signal?.addEventListener('abort', onAbort, { once: true });

    function finish(code) {
      if (done) return;
      done = true;
      clearTimeout(timer); clearTimeout(grace);
      signal?.removeEventListener('abort', onAbort);
      child.stdout.destroy(); child.stderr.destroy();
      let text = read();
      if (!text.trim()) text = '(no output)';
      const note = {
        timeout: `[stopped: still running after ${Math.round(timeoutMs / 1000)} s]`,
        output: `[stopped: more than ${size(hardCapBytes)} of output]`,
        stop: '[stopped by the user]',
      }[killed];
      if (note) text += `\n${note}`;
      else if (exitNote && code > 0) text += `\n[exit code ${code}]`;
      resolve({ text, isError: Boolean(killed) || code !== 0, exitCode: killed ? null : code, killed });
    }
    child.on('error', (err) => { onData(Buffer.from(`could not run the command: ${err.message}`)); finish(-1); });
    child.on('close', async (code) => {
      const box = await boxed?.result;
      if (box?.error && !killed) { onData(Buffer.from(`the sandbox could not start, so this command did not run: ${box.error}`)); finish(-1); return; }
      if (box?.blocked?.length) onData(Buffer.from(`\n${blockedNote(box.blocked)}`));
      finish(code);
    });
  });
}
