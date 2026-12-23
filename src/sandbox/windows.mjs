// The sandbox's setup on Windows: a local account commands run as, and what that account may read in
// the user's folder. The work is done by desktop/sandbox/windows.mjs, one short process per call.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { commandEnv } from '../agents/command.mjs';
import { isInside } from '../agents/confine.mjs';

const CALL_MS = 40 * 60_000; // the first setup may walk many files, and waits for the user's yes
const BUSY = 'profile_grant_blocked_by_session'; // what can be read changes only while no command runs
const BUSY_RETRY_MS = 500;
const BUSY_FOR_MS = 120_000;

function call(script, srtWin, args) {
  return new Promise((resolve, reject) => {
    const env = { ...commandEnv(), ENTWINE_SRT_WIN: srtWin, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
    execFile(process.execPath, [script, ...args], { env, windowsHide: true, timeout: CALL_MS, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, out, errOut) => {
      let r;
      try { r = JSON.parse(out.trim().split('\n').at(-1)); } catch { reject(new Error(`Windows setup gave no answer: ${String(errOut || err?.message || '').slice(0, 400)}`)); return; }
      if (r.ok) resolve(r.value); else reject(Object.assign(new Error(r.message), { code: r.code }));
    });
  });
}

export class WindowsSetup {
  #open = []; // what commands can already read
  #refused = new Map(); // folder -> why Windows' own rules keep it closed
  #last = Promise.resolve(); // one change at a time

  /** `script`: windows.mjs; `srtWin`: the engine's program, which that account has to be able to read. */
  constructor({ script, srtWin, run = call, wait = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
    Object.assign(this, { script, srtWin, run, wait });
  }

  async state() {
    const { user, wfp } = await this.run(this.script, this.srtWin, ['state']);
    const installed = Boolean(user?.provisioned && user.credPresent && user.inSandboxGroup && wfp?.state !== 'absent');
    return { installed, detail: installed ? null : JSON.stringify({ provisioned: user?.provisioned, wfp: wfp?.state }) };
  }

  /** Let commands reach these folders, besides those opened before. `each`: go on with the others where Windows keeps one closed, and try again those it did. Otherwise that one is an error. */
  open(folders, { each = false } = {}) {
    const next = this.#last.then(async () => {
      if (each) this.#refused.clear();
      await this.#widen(folders);
      const no = each ? undefined : [path.dirname(this.srtWin), ...folders].find((f) => this.#refused.has(f));
      if (no === undefined) return;
      const why = this.#refused.get(no);
      this.#refused.delete(no); // the next run tries again
      throw new Error(`Windows keeps ${no} closed to the sandbox (${why}). Nothing was run`);
    });
    this.#last = next.catch(() => {});
    return next;
  }

  async #widen(folders) {
    const wanted = [path.dirname(this.srtWin), ...folders].filter((f) => !this.#open.some((o) => isInside(o, f)) && !this.#refused.has(f));
    if (wanted.length) {
      try { await this.#grant([...this.#open, ...wanted]); } catch (err) {
        if (err.code === BUSY) throw err;
        for (const f of wanted) { // one folder Windows keeps closed must not take the others with it
          try { await this.#grant([...this.#open, f]); } catch (e) { if (e.code === BUSY) throw e; this.#refused.set(f, e.message); }
        }
      }
    }
  }

  async #grant(all) {
    const top = all.filter((f, i) => !all.some((o, j) => i !== j && isInside(o, f) && !(isInside(f, o) && i < j)));
    for (let waited = 0; ; waited += BUSY_RETRY_MS) {
      try { await this.run(this.script, this.srtWin, ['open', JSON.stringify(top)]); this.#open = top; return; } catch (err) {
        if (err.code !== BUSY) throw err;
        if (waited >= BUSY_FOR_MS) throw Object.assign(new Error('another command is still running in the sandbox, and Windows opens a new folder to it only when none is. Try again when it is done'), { code: BUSY });
        await this.wait(BUSY_RETRY_MS);
      }
    }
  }

  /** Drop what is left of folders that are gone. Resolves with how many. */
  tidy() {
    const next = this.#last.then(() => this.run(this.script, this.srtWin, ['tidy']));
    this.#last = next.catch(() => {});
    return next;
  }

  /** Windows asks the user for permission. Throws when they say no. */
  async install() { await this.#change('install'); }
  async uninstall() { await this.#change('uninstall'); }

  async #change(verb) {
    const r = await this.run(this.script, this.srtWin, [verb]);
    this.#open = []; this.#refused.clear();
    if (r?.cancelled) throw Object.assign(new Error('Windows did not get your permission, so nothing changed.'), { status: 409 });
  }
}
