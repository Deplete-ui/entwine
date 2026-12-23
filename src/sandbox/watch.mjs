// Files a sandboxed command must not create, where the system can't refuse just that (Windows and
// Linux: the engine would have to put an empty file in their place). entwine looks while commands
// run and once more when they end or are killed, and moves what appeared to another name.
import fs from 'node:fs';
import path from 'node:path';
import { isInside } from '../agents/confine.mjs';

const EVERY_MS = 250;
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };

/** What to move for `file`: a link on the way to it (never what the link leads to), the file itself, or null when nothing is there. */
function appeared(file, roots) {
  const root = roots.find((r) => file !== r && isInside(r, file));
  if (!root) return null;
  let at = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    at = path.join(at, part);
    const s = lstat(at);
    if (!s) return null;
    if (s.isSymbolicLink()) return at;
  }
  return at;
}

export class Watch {
  #commands = new Map(); // the process that runs a command -> { files, roots, found }
  #timer = null;

  /** `onFound(list)`: what a command left that ended without a word (it was killed). */
  constructor({ everyMs = EVERY_MS, alive = isAlive, onFound = () => {} } = {}) { Object.assign(this, { everyMs, alive, onFound }); }

  /** The command run by process `pid` has started, with this policy. */
  during(pid, { watch = [], allowWrite = [] }) {
    if (!watch.length) return;
    this.#commands.set(pid, { files: new Set(watch), roots: allowWrite, found: [] });
    this.#timer ??= setInterval(() => this.check(), this.everyMs);
    this.#timer.unref?.();
  }

  /** The user allowed a file tool to write `file`: it isn't a command's. */
  forget(file) {
    for (const c of this.#commands.values()) c.files = new Set([...c.files].filter((f) => !isInside(f, file)));
  }

  check() {
    for (const [pid, c] of [...this.#commands]) {
      const over = !this.alive(pid); // asked first: what it wrote just before is still seen
      this.#look(c);
      if (over) { const found = this.release(pid); if (found.length) this.onFound(found); }
    }
  }

  #look(c) {
    for (const file of c.files) {
      const at = appeared(file, c.roots);
      if (!at) continue;
      const aside = `${at}.blocked-${Date.now()}`;
      try { fs.renameSync(at, aside); } catch { continue; } // still held open: tried again, and at the latest when the command is over
      c.found = [...c.found, { kind: 'write', target: at, aside }];
    }
  }

  /** The command is over: `[{ kind, target, aside }]`, without `aside` where the file could not be moved (`left`). */
  release(pid) {
    const c = this.#commands.get(pid);
    if (!c) return [];
    this.#look(c);
    this.#commands.delete(pid);
    if (!this.#commands.size) { clearInterval(this.#timer); this.#timer = null; }
    const left = [...c.files].map((f) => appeared(f, c.roots)).filter(Boolean).map((target) => ({ kind: 'write', target, left: true }));
    return [...c.found, ...left];
  }

  /** The run is over, and with it every command: the last look. */
  close() { return [...this.#commands.keys()].flatMap((pid) => this.release(pid)); }
}
