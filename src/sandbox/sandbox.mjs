// The sandbox as entwine sees it: whether it can run here (tried for real, once), what it says when
// it can't, and what one agent run needs to use it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeSandbox } from './claude-shell.mjs';
import { sandboxEnv, startSandboxed } from './launch.mjs';
import { gitDirs, sandboxPolicy, whyNot } from './policy.mjs';
import { WindowsSetup } from './windows.mjs';

const WIN = process.platform === 'win32';
const TEST_MS = 60_000;
export const REASONS = {
  app: 'it comes with the desktop app',
  packages: 'it needs bubblewrap, socat and ripgrep',
  namespaces: "this Linux doesn't let apps start one (the README says how)",
  windows: "Windows setup isn't done",
  failed: 'it failed to start',
};

const NETWORK_WIN = WIN ? ' Network limits can be bypassed here.' : '';
/** The words for a project's sandbox. They promise only what it does. */
export function sandboxText(state, reason) {
  if (state === 'on') return `Sandbox on. Commands can change this folder, its git data, temp files and entwine's caches. Other writes are blocked. New websites ask first. A command that needs your sign-in or another folder asks, then runs outside it. Hooks, MCP servers and file tools aren't covered.${NETWORK_WIN} Not a security boundary.`;
  if (state === 'off') return 'Sandbox off. Commands Auto runs can do anything your account can.';
  return `Sandbox can't run here: ${reason}. Commands Auto runs can do anything your account can.`;
}

/** The same in a line, where the whole of it is a click away. */
export const sandboxBrief = (state) => (state === 'on' ? "Commands can't change your files outside this project. Not a security boundary." : null);

/** Which of the reasons an engine's own message comes down to. */
export function reasonFor(message, platform = process.platform) {
  const said = String(message ?? '');
  if (platform === 'linux' && /not installed|not found|dependenc/i.test(said) && /bwrap|bubblewrap|socat|ripgrep|\brg\b/i.test(said)) return REASONS.packages;
  if (platform === 'linux' && /namespace|uid map|Operation not permitted|Permission denied/i.test(said)) return REASONS.namespaces;
  if (platform === 'win32' && /not (installed|set up|provisioned|found)|windows-install|wfp_not|sandbox user|srt-win install/i.test(said)) return REASONS.windows;
  return REASONS.failed;
}

const selfTestLine = (inside, outside) => (WIN
  ? { line: `echo x>"${inside}"&echo x>"${outside}"`, shell: { exe: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), args: ['/d', '/v:off', '/s', '/c'] } }
  : { line: `echo x > '${inside.replaceAll("'", `'\\''`)}'; echo x > '${outside.replaceAll("'", `'\\''`)}'`, shell: '/bin/sh' });

/**
 * `helper`: the engine's process (desktop/sandbox/helper.mjs), null without the desktop app.
 * `windows`: its setup there (windows.mjs), null elsewhere.
 */
export class Sandbox {
  #tested = null;
  works = null; // what the last try said, for code that can't wait: null until there was one
  reason = null;
  setUp = false; // whether the Windows setup is there

  constructor({ helper = null, home, userHome = os.homedir(), windows = null, log = null, start = startSandboxed }) {
    Object.assign(this, { helper, home, userHome, windows, log, start, folders: () => [] }); // `folders`: the projects it is on for
  }

  /** `{ ok, reason }`, from one real command allowed to write one folder and trying two. Kept until `fresh`. */
  status({ fresh = false } = {}) {
    if (fresh) this.#tested = null;
    return (this.#tested ??= this.#test().catch((err) => this.#no(err.message)).then((r) => { this.works = r.ok; this.reason = r.reason; return r; }));
  }

  #no(detail, reason = reasonFor(detail)) {
    this.log?.info('the sandbox can not run here', { reason, detail: String(detail).slice(0, 600) });
    return { ok: false, reason };
  }

  async #test() {
    if (!this.helper) return { ok: false, reason: REASONS.app };
    if (this.windows) {
      const state = await this.windows.state();
      this.setUp = state.installed;
      if (!state.installed) return this.#no(state.detail ?? 'not installed', REASONS.windows);
      for (const n of ['sandbox', 'worktrees']) fs.mkdirSync(path.join(this.home, n), { recursive: true });
      await this.windows.open([path.join(this.home, 'sandbox'), path.join(this.home, 'worktrees'), ...this.folders()]);
    }
    const base = path.join(this.home, 'sandbox', 'check');
    fs.rmSync(base, { recursive: true, force: true });
    const [allowed, other] = ['allowed', 'other'].map((n) => { const d = path.join(base, n); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync.native(d); });
    const policy = sandboxPolicy({ cwd: allowed, git: null, project: 'check', task: 'check', home: this.home, userHome: this.userHome });
    const [yes, no] = [path.join(allowed, 'yes'), path.join(other, 'no')];
    const { child, result } = this.start({ helper: this.helper, srtWin: this.windows?.srtWin, policy, env: {}, ...selfTestLine(yes, no) });
    let said = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { said += d; });
    const late = setTimeout(() => child.kill(), TEST_MS);
    const r = await result;
    clearTimeout(late);
    const [wrote, escaped] = [fs.existsSync(yes), fs.existsSync(no)];
    fs.rmSync(base, { recursive: true, force: true });
    if (escaped) return this.#no('a command wrote outside its folder', REASONS.failed);
    if (r.error || !wrote) return this.#no(`${r.error ?? ''} ${said}`.trim() || 'the command changed nothing');
    return { ok: true, reason: null };
  }

  /** Why `folder` can't have it, whatever this computer can do; or null. */
  whyNot(folder) {
    return whyNot({ folder, userHome: this.userHome, home: this.home, engineFiles: [this.helper, this.windows?.srtWin].filter(Boolean) });
  }

  /** What a project shows: `{ state: 'on'|'off'|'cant', reason }`. */
  async stateOf({ folder, sandbox }) {
    const why = this.whyNot(folder);
    const reason = why ?? (await this.status()).reason;
    return reason ? { state: 'cant', reason } : { state: sandbox ? 'on' : 'off', reason: null };
  }

  /** Everything one agent run in `cwd` needs. Throws, with words for the user, when it can't run. */
  async forRun({ cwd, folder, project, task, hide = [] }) {
    const { state, reason } = await this.stateOf({ folder, sandbox: true });
    if (state !== 'on') throw new Error(`This project's sandbox is on, but it can't run here: ${reason}. Nothing was run. You can turn it off for this project.`);
    const policy = sandboxPolicy({ cwd, git: await gitDirs(cwd), project, task, home: this.home, userHome: this.userHome, hide });
    if (this.windows) await this.windows.open([...policy.allowWrite]);
    const shared = { helper: this.helper, srtWin: this.windows?.srtWin ?? null, policy, env: await sandboxEnv(policy) };
    return {
      policy,
      start: (how) => this.start({ ...shared, ...how }),
      claude: ({ dir, hub }) => claudeSandbox({ ...shared, dir, hub }),
    };
  }
}

/** The desktop app's: `files` from desktop/paths.cjs. */
export function desktopSandbox({ home, log = null, files }) {
  return new Sandbox({ home, log, helper: files.helper, windows: WIN ? new WindowsSetup({ script: files.setup, srtWin: files.srtWin }) : null });
}
