// Grok Build, xAI's own program: where it is, who is signed in, and signing in. The sign-in is
// Grok Build's: entwine starts it, shows the link it prints, and never reads or keeps the login.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandEnv, killTree } from '../agents/command.mjs';

const ASK_MS = 20_000;
const SIGN_IN_MS = 15 * 60_000;
const LINK = /https:\/\/[^\s'"<>\x1b]+(?=[\s'"<>\x1b])/; // whole only once something follows it
const HOSTS = new Set(['accounts.x.ai', 'auth.x.ai']); // the sign-in for a Grok plan
const ELSEWHERE = 'This Grok Build signs in with another service, not with your Grok plan. Run "grok update --legacy-stable" in a terminal, then try again.';
export const GROK_INSTALL = 'https://x.ai/cli';

const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
export const grokHome = ({ env = process.env, home = os.homedir(), P = path } = {}) => env.GROK_HOME || P.join(home, '.grok');

/** The program's path, or null: ENTWINE_GROK_BIN when set, else the one on PATH or where its installer puts it. */
export function resolveGrok({ env = process.env, platform = process.platform, home = os.homedir(), exists = isFile } = {}) {
  const win = platform === 'win32'; const P = win ? path.win32 : path.posix;
  const name = win ? 'grok.exe' : 'grok';
  const dirs = (env.PATH ?? env.Path ?? '').split(win ? ';' : ':').map((d) => d.replace(/^"|"$/g, '')).filter((d) => P.isAbsolute(d));
  if (env.ENTWINE_GROK_BIN) return exists(env.ENTWINE_GROK_BIN) ? env.ENTWINE_GROK_BIN : null;
  return [...dirs.map((d) => P.join(d, name)), P.join(grokHome({ env, home, P }), 'bin', name)].find((f) => exists(f)) ?? null;
}

/**
 * Grok Build's own folder trust, left on: what a project sets up to start by itself (MCP servers,
 * hooks, its plugins and allow rules) stays off. Its instructions and skills come from grok-project.mjs.
 */
export const KEEP_TRUST = { GROK_FOLDER_TRUST: '1' };

/** Its environment: no API key (with one it would bill the API, not the plan), and no updating itself mid-task. */
export const grokEnv = (env = process.env) => ({ ...commandEnv(env), ...(env.GROK_HOME ? { GROK_HOME: env.GROK_HOME } : {}), GROK_DISABLE_AUTOUPDATER: '1' });

/** Run it to the end: `{ code, out }`, code null when it couldn't start or took too long. */
function run(bin, args, spawnFn) {
  return new Promise((resolve) => {
    let out = ''; let child;
    try { child = spawnFn(bin, args, { env: grokEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch { resolve({ code: null, out }); return; }
    const late = setTimeout(() => { killTree(child); resolve({ code: null, out }); }, ASK_MS);
    const end = (code) => { clearTimeout(late); resolve({ code, out }); };
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; });
    child.on('error', () => end(null));
    child.on('close', end);
  });
}

/** What `grok models` says: `{ signedIn, models, model }`. */
export function readModels(out) {
  return {
    signedIn: /logged in with grok\.com/i.test(out),
    models: [...out.matchAll(/^\s+[*-]\s+(grok[\w.-]*)/gm)].map((m) => m[1]),
    model: /Default model:\s*(\S+)/.exec(out)?.[1] ?? null,
  };
}

/** Emits 'change' when what `state()` shows may have changed. */
export class GrokSignIn extends EventEmitter {
  #flow = null; // the sign-in under way, or the last one that failed: { child, url, code, error, ready }
  #checking = null;
  signedIn = false;
  models = [];
  model = null; // the plan's own default
  problem = null; // why this Grok Build can't be used

  constructor({ find = resolveGrok, spawnFn = spawn, home = grokHome(), exists = fs.existsSync, signInMs = SIGN_IN_MS } = {}) {
    super();
    Object.assign(this, { find, spawnFn, signInMs, bin: find(), hasLogin: () => exists(path.join(home, 'auth.json')) }); // the file is never opened
    this.signedIn = Boolean(this.bin) && this.hasLogin(); // a guess until refresh() has asked
  }

  state() {
    const f = this.#flow;
    return { installed: Boolean(this.bin), signedIn: this.signedIn, problem: this.problem, signingIn: f && !f.error ? { url: f.url, code: f.code } : null, error: f?.error ?? null };
  }

  /** Why Grok can't work on the user's plan now, or null. */
  why() {
    if (!this.bin) return "Grok works on your Grok subscription through xAI's Grok Build, which isn't installed.";
    return this.problem ?? (this.signedIn ? null : "Grok isn't signed in: sign in with your Grok account in Settings.");
  }

  /** Ask Grok Build again, one question at a time. */
  refresh() {
    this.#checking ??= this.#check().finally(() => { this.#checking = null; this.emit('change'); });
    return this.#checking;
  }

  async #check() {
    this.bin = this.find();
    if (!this.bin) { Object.assign(this, { signedIn: false, problem: null, models: [], model: null }); return; }
    const [version, listed] = await Promise.all([run(this.bin, ['--version'], this.spawnFn), this.#models()]);
    const major = Number(/(\d+)\.\d+\.\d+/.exec(version.out)?.[1] ?? NaN);
    this.problem = version.code === null ? `Grok Build doesn't start (${this.bin}).` : major >= 2 ? ELSEWHERE : null;
    if (listed.code === null && !this.problem) return; // no answer (offline, slow): keep what was known
    const { signedIn, models, model } = readModels(listed.out);
    Object.assign(this, { signedIn: signedIn && !this.problem, models, model });
  }

  /** A login lasts some hours. Once it has run out, `grok models` says "not authenticated" and only then renews it, so ask again. */
  async #models() {
    const ask = () => run(this.bin, ['models'], this.spawnFn);
    const first = await ask();
    return first.code === null || readModels(first.out).signedIn || !this.hasLogin() ? first : ask();
  }

  /** A run found out that the sign-in is gone. */
  lost() {
    if (!this.signedIn) return;
    this.signedIn = false;
    this.emit('change');
  }

  /** Start signing in; resolves with `{ url, code }` once Grok Build has printed them, or null when already signed in. `state()` follows it to its end. */
  async start() {
    if (this.#flow && !this.#flow.error) return this.#flow.ready;
    await this.refresh(); // it may have been installed, updated or signed in since
    if (this.signedIn) return null;
    const why = this.bin ? this.problem : this.why();
    if (why) throw new Error(why);
    if (this.#flow && !this.#flow.error) return this.#flow.ready; // pressed twice
    const flow = { child: this.spawnFn(this.bin, ['login', '--device-auth'], { env: grokEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }), url: null, code: null, error: null };
    this.#flow = flow;
    flow.ready = new Promise((resolve, reject) => this.#follow(flow, resolve, reject));
    flow.ready.catch(() => {}); // a later failure is in state()
    return flow.ready;
  }

  #follow(flow, resolve, reject) {
    let said = '';
    const late = setTimeout(() => fail('Signing in took too long. Try again.'), this.signInMs);
    const fail = (message) => {
      clearTimeout(late);
      reject(new Error(message)); // no effect once the link is out
      if (this.#flow !== flow || flow.error) return;
      flow.error = message;
      killTree(flow.child);
      this.emit('change');
    };
    const read = (d) => {
      said += d;
      const link = flow.url ? null : LINK.exec(said)?.[0];
      if (!link) return;
      const url = URL.canParse(link) ? new URL(link) : null;
      if (!url || !HOSTS.has(url.hostname)) { fail(ELSEWHERE); return; }
      Object.assign(flow, { url: url.href, code: url.searchParams.get('user_code') });
      resolve({ url: flow.url, code: flow.code });
      this.emit('change');
    };
    flow.child.stdout.on('data', read);
    flow.child.stderr.on('data', read);
    flow.child.on('error', (err) => fail(`Grok Build could not start: ${err.message}`));
    flow.child.on('close', async (code) => {
      clearTimeout(late);
      if (this.#flow !== flow || flow.error) { reject(new Error('The sign-in was cancelled.')); return; }
      if (code === 0) await this.refresh();
      if (this.#flow !== flow) { reject(new Error('The sign-in was cancelled.')); return; }
      if (code !== 0 || !this.signedIn) { fail("The sign-in wasn't finished. Try again."); return; }
      this.#flow = null;
      resolve(null); // signed in without a link to show
      this.emit('change');
    });
  }

  cancel() {
    const flow = this.#flow;
    if (!flow) return;
    this.#flow = null;
    if (!flow.error) killTree(flow.child);
    this.emit('change');
  }
}
