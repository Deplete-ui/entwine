// Grok hands its shell commands to entwine (ACP's terminal methods), its helpers' and the ones in
// the background too, so they run as entwine's own do: only once allowed, and in the project's
// sandbox where that is on.
import { randomUUID } from 'node:crypto';
import { firstWord } from '../sandbox/claude-shell.mjs';
import { isInside } from './confine.mjs';
import { runCommand } from './command.mjs';

const HARD_CAP = 64 * 1024 * 1024; // only the first and last part are kept: this stops a command that prints for ever
const WRAPPED = /^\S*sh -lc /; // how Grok hands a command over on a Mac and on Linux
const KEPT_ENV = new Set(['MSYS_NO_PATHCONV', 'MSYS2_ARG_CONV_EXCL']); // Grok writes its commands with these set; the rest asks for color
const COULD_NOT_RUN = 126; // ACP has no negative exit codes
const DENIED = 'The user has not allowed this command.';

/** The command itself, without the login shell Grok puts around it. */
export function unwrap(command) {
  const m = WRAPPED.exec(command);
  const read = m && firstWord(command.slice(m[0].length));
  return read && !read.rest.trim() ? read.word : command;
}

export class Terminals {
  #all = new Map(); // terminalId -> { ac, output, exit, ended }
  #allowed = []; // commands that may run and haven't started

  /** `ask(command)` for one that comes without having been allowed: `{ behavior }`. */
  constructor({ cwd, bash = null, sandbox = null, ask, run = runCommand }) { Object.assign(this, { cwd, bash, sandbox, ask, run, closed: false }); }

  allow(command) { this.#allowed.push(command); }

  async #mayRun(command) {
    const i = this.#allowed.indexOf(command);
    if (i >= 0) { this.#allowed.splice(i, 1); return; }
    const d = await this.ask(command);
    if (d?.behavior !== 'allow') throw new Error(d?.message || DENIED);
  }

  async #create({ command: line, env, cwd }) {
    if (typeof line !== 'string' || !line.trim()) throw new Error('a command is needed');
    const at = cwd ?? this.cwd;
    if (!isInside(this.cwd, at) || !isInside(at, this.cwd)) throw new Error(`commands here start in ${this.cwd}: use cd in the command for another folder`);
    const command = unwrap(line);
    await this.#mayRun(command);
    let box = null;
    try { box = this.sandbox && await this.sandbox.next(command); } catch (err) { throw new Error(`the sandbox could not start, so this command did not run: ${err.message}`); }
    if (this.closed) throw new Error('the run ended');
    const id = randomUUID(); const ac = new AbortController();
    const t = { ac, output: () => '', exit: null };
    this.#all.set(id, t);
    t.ended = this.run({
      cwd: this.cwd, command, bash: this.bash, sandbox: box, outside: Boolean(this.sandbox && !box), signal: ac.signal, timeoutMs: null, hardCapBytes: HARD_CAP, exitNote: false,
      vars: Object.fromEntries((env ?? []).filter((v) => KEPT_ENV.has(v?.name)).map((v) => [v.name, String(v.value)])),
      onOutput: (read) => { t.output = read; },
    }).then((r) => { t.output = () => r.text; t.exit = { exitCode: r.killed ? null : r.exitCode === null || r.exitCode < 0 ? COULD_NOT_RUN : r.exitCode, signal: r.killed ? 'SIGKILL' : null }; return t.exit; });
    return { terminalId: id };
  }

  /** One ACP terminal method; undefined when it isn't one. */
  async handle(method, params) {
    if (method === 'terminal/create') return this.#create(params);
    if (!['terminal/output', 'terminal/wait_for_exit', 'terminal/kill', 'terminal/release'].includes(method)) return undefined;
    const t = this.#all.get(params.terminalId);
    if (!t) throw new Error('no such terminal');
    if (method === 'terminal/output') return { output: t.output(), truncated: false, exitStatus: t.exit };
    if (method === 'terminal/wait_for_exit') return t.ended;
    t.ac.abort(); // nothing to stop when it has ended
    if (method === 'terminal/release') this.#all.delete(params.terminalId);
    return {};
  }

  /** The run is over: stop what still runs. Resolves when all of it is gone. */
  async close() {
    this.closed = true;
    const all = [...this.#all.values()];
    for (const t of all) t.ac.abort();
    await Promise.all(all.map((t) => t.ended));
  }
}
