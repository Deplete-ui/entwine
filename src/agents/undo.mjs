// Undo for agents that edit the real folder: before an edit lands, the file's old contents are
// copied under <home>/undo/<project>/<thread>/<run>/. Undoing a run puts those contents back, and
// takes away files the run created, but never touches a file that changed again since.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from '../json-file.mjs';

const MAX_FILE = 50 * 1024 * 1024; // a bigger file is not copied: the edit has to be approved instead
export const KEEP_RUNS = 50; // per thread
const MANIFEST = 'files.json';
const RUN_ID = /^[0-9a-f-]{36}$/;

const sameFile = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const hashOf = (file) => { try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch (err) { if (err.code === 'ENOENT') return 'none'; throw err; } };

export class UndoStore {
  constructor({ dir, maxFile = MAX_FILE }) { this.dir = dir; this.maxFile = maxFile; }

  #runDir(run) {
    if (!RUN_ID.test(String(run))) throw new Error('bad run id');
    return path.join(this.dir, run);
  }

  #read(run) {
    try { return readJson(path.join(this.#runDir(run), MANIFEST)); } catch (err) { if (err.code === 'ENOENT') return []; throw new Error(`entwine can't read its copies of that run's files (${err.message})`); }
  }

  #write(run, list) { writeJson(path.join(this.#runDir(run), MANIFEST), list); }

  /** Copy `file` as it is now, once per run. Throws when it can't be copied (too big, unreadable, a folder). */
  save(run, file) {
    const list = this.#read(run);
    if (list.some((e) => sameFile(e.path, file))) return;
    const dir = this.#runDir(run);
    if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); this.#prune(); }
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0; // looked at before anything reads the whole file
    if (size > this.maxFile) throw new Error('the file is too big for entwine to keep a copy');
    const before = hashOf(file);
    let copy = null;
    if (before !== 'none') {
      copy = `${list.length}.bin`;
      fs.copyFileSync(file, path.join(dir, copy));
    }
    this.#write(run, [...list, { path: file, before, copy, after: null }]);
  }

  /** Remember what the run left in `file`, so a later change by someone else is noticed. Never throws: a busy or damaged record must not end the run (undo then leaves the file alone). */
  seal(run, file) { try { this.#seal(run, (e) => sameFile(e.path, file)); } catch { /* sealAll tries again when the run ends */ } }

  /** The run is over: seal every file, or only those whose edit was cut off before it was sealed. */
  sealAll(run, { onlyOpen = false } = {}) { this.#seal(run, (e) => !onlyOpen || e.after === null); }

  #seal(run, which) {
    const list = this.#read(run);
    if (!list.some(which)) return;
    this.#write(run, list.map((e) => { try { return which(e) ? { ...e, after: hashOf(e.path) } : e; } catch { return e; } })); // unreadable now: not offered
  }

  /** The files a run changed that can be put back. */
  files(run) { return this.#read(run).filter((e) => e.after !== null && e.after !== e.before).map((e) => e.path); }

  /** Put a run's files back: `{ restored, removed, skipped: [{ path, why }] }`. */
  undo(run) {
    const out = { restored: [], removed: [], skipped: [] };
    for (const e of this.#read(run)) {
      if (e.after === null || e.after === e.before) continue;
      try {
        if (hashOf(e.path) !== e.after) { out.skipped.push({ path: e.path, why: 'it changed again after this run' }); continue; }
        if (e.copy === null) { fs.unlinkSync(e.path); out.removed.push(e.path); continue; }
        fs.mkdirSync(path.dirname(e.path), { recursive: true });
        fs.copyFileSync(path.join(this.#runDir(run), e.copy), e.path);
        out.restored.push(e.path);
      } catch (err) { out.skipped.push({ path: e.path, why: err.message }); }
    }
    return out;
  }

  #prune() {
    const runs = fs.readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory() && RUN_ID.test(d.name))
      .map((d) => ({ dir: path.join(this.dir, d.name), at: fs.statSync(path.join(this.dir, d.name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const r of runs.slice(KEEP_RUNS)) try { fs.rmSync(r.dir, { recursive: true, force: true }); } catch { /* the copy of a read-only file, on Windows: it stays, and the edit goes on */ }
  }
}
