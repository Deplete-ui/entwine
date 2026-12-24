// Starting sandboxed commands. The engine itself is desktop/sandbox/helper.mjs, a process per
// command; this side only knows how to ask it, so the core needs no package.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { commandEnv } from '../agents/command.mjs';

const GIT_MS = 15_000;
/** From the user's own git settings, what a commit needs. Not the ones that sign, sign in or rewrite addresses: they can't work inside. */
const GIT_KEYS = /^(user\.(name|email)|core\.(autocrlf|eol|safecrlf|longpaths|quotepath|symlinks|filemode|ignorecase|precomposeunicode|excludesfile|attributesfile)|(init|pull|merge|rebase|diff|push|fetch|filter|alias|color)\..+)$/i;
/** On Windows a sandboxed command starts with a bare environment: where the user's tools are installed. */
const TOOL_ENV = ['JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'GOROOT', 'DOTNET_ROOT', 'NVM_HOME', 'NVM_SYMLINK', 'VCPKG_ROOT', 'CI', 'NODE_ENV', 'LANG'];
/** A sign-in prompt inside would wait for ever on a window nobody sees. */
const NO_PROMPTS = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };

/** Told to the agent, so it doesn't fight what it can't see. */
export const SANDBOX_NOTE = "Your shell commands run in entwine's sandbox: they can change only the project folder, its git data and temp files, and reach only the usual package sites (another website asks the user first). Git hooks, git config, and editor and agent settings can't be changed from a command. A command that needs the user's sign-in (git push, gh, npm publish), a path outside the project, or git init in the project folder asks the user and then runs outside it: run it as a command of its own.";
/** Claude Code hands a wrapped command to Windows in one piece, and refuses one that doesn't fit (measured: 6,000 to 8,000 characters, fewer with accents or quotes). */
export const CLAUDE_NOTE = process.platform === 'win32' ? `${SANDBOX_NOTE} Keep a command under 2,500 characters: put longer text or scripts in a file with your file tools first.` : SANDBOX_NOTE;

/** The user's own git settings, as git lists them. */
export const globalGit = (env = commandEnv()) => new Promise((resolve) => {
  execFile('git', ['config', '--global', '--list', '-z'], { env, windowsHide: true, timeout: GIT_MS, encoding: 'utf8' }, (err, out) => resolve(err ? '' : out));
});
const quoted = (v) => `"${v.replace(/[\\"]/g, '\\$&').replaceAll('\n', '\\n')}"`;

/** The text of a git settings file with the user's GIT_KEYS in it. */
export function gitConfigText(list) {
  return list.split('\0').filter(Boolean).map((entry) => {
    const [key, ...value] = entry.split('\n');
    if (!GIT_KEYS.test(key)) return '';
    const [section, name] = [key.slice(0, key.indexOf('.')), key.slice(key.lastIndexOf('.') + 1)];
    const sub = key.slice(section.length + 1, -name.length - 1);
    return `[${section}${sub ? ` ${quoted(sub)}` : ''}]\n\t${name} = ${quoted(value.join('\n'))}\n`;
  }).join('');
}

/** The environment a sandboxed command gets on top of the policy's: the user's git settings (from globalGit) in a file it can read, no sign-in prompts. */
export function sandboxEnv(policy, settings, env = process.env, platform = process.platform) {
  const file = path.join(policy.env.TMP, 'gitconfig');
  const fresh = `${file}-${randomBytes(6).toString('hex')}`;
  fs.writeFileSync(fresh, gitConfigText(settings), { flag: 'wx' });
  try { fs.renameSync(fresh, file); } catch { // commands may write in this folder. A link one left there is replaced, never followed; a folder has to go first
    fs.rmSync(file, { recursive: true, force: true });
    fs.renameSync(fresh, file);
  }
  const tools = platform === 'win32' ? Object.fromEntries(TOOL_ENV.filter((k) => env[k]).map((k) => [k, env[k]])) : {};
  return { ...tools, ...NO_PROMPTS, GIT_CONFIG_GLOBAL: file };
}

const nodeEnv = (env) => ({ ...commandEnv(env), ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) });

/**
 * Start one command. `child` is the helper: its stdout and stderr are the command's. `started`
 * settles when the command itself runs (it may wait its turn first) or never will; `result` with
 * `{ error }` when it did not run, else `{}`. `ask(host)` answers for a website not on the list;
 * `waiting(on)` says when the command waits for that answer. `script` with `bash` runs in place of `line` with `shell`.
 */
export function startSandboxed({ helper, srtWin = null, policy, env, vars = {}, line, shell, script, bash, ask = () => false, waiting = () => {}, spawnFn = spawn }) {
  let asking = 0; // commands ask for several websites at once: the clock goes on when all are answered
  const child = spawnFn(process.execPath, [helper], { cwd: policy.cwd, env: nodeEnv(process.env), stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, detached: process.platform !== 'win32' });
  let result = null; let start; const started = new Promise((r) => { start = r; });
  child.on('message', async (m) => {
    if (m.type === 'started') start();
    else if (m.type === 'result') result = m;
    else if (m.type === 'ask') {
      if (!asking++) waiting(true);
      const answer = await Promise.resolve().then(() => ask(m.host)).catch(() => false);
      if (!--asking) waiting(false);
      if (child.connected) child.send({ id: m.id, answer: answer === true }, () => {});
    }
  });
  child.on('error', () => start());
  const ended = new Promise((resolve) => {
    child.on('close', () => { start(); resolve(result?.error ? { error: result.error } : result ? {} : { error: 'it stopped before it could say how the command ended' }); });
    child.on('error', (err) => resolve({ error: err.message }));
  });
  if (child.connected) child.send({ type: 'request', request: { policy, env: { ...env, ...vars }, srtWin, line, shell, script, bash } }, () => {});
  return { child, started, result: ended };
}
