import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Transcript, AGENTS } from './transcript.mjs';
import { Orchestrator } from './orchestrator.mjs';
import { Budget } from './budget.mjs';
import { ClaudeCodeProvider } from './providers/claude-code.mjs';
import { XaiProvider } from './providers/xai.mjs';
import { MockProvider } from './providers/mock.mjs';
import { Keychain, resolveKey } from './keychain.mjs';
import { exportToVault, resolveVault } from './obsidian.mjs';
import { otherOf } from './router.mjs';
import { Workspace } from './workspace.mjs';

/** Events a view needs, forwarded from the orchestrator. */
export const ORCH_EVENTS = ['lanes:start', 'lane:delta', 'lane:error', 'lane:end', 'lanes:end', 'note', 'output'];
const SESSION_FILE = /^[\w.-]+\.jsonl$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * duet without a terminal: one engine for any view (the desktop app, a browser tab).
 * Owns the providers, the budget, the current session and its orchestrator, runs one command at
 * a time, and re-emits everything as `event` (type, data) for the view to draw.
 * Settings that aren't secrets live in ~/.duet/config.json; keys only in the OS keychain.
 */
export class Engine extends EventEmitter {
  constructor({ providers = null, home = path.join(os.homedir(), '.duet'), keychain = new Keychain(), mock = Boolean(process.env.DUET_MOCK) } = {}) {
    super();
    this.home = home;
    this.sessionsDir = path.join(home, 'sessions');
    this.configFile = path.join(home, 'config.json');
    this.keychain = keychain;
    this.config = this.#readConfig();
    this.providers = providers ?? (mock
      ? { claude: new MockProvider('claude'), grok: new MockProvider('grok') }
      : { claude: new ClaudeCodeProvider(), grok: new XaiProvider({ apiKey: resolveKey('xai', { keychain }).value ?? undefined }) });
    if (this.config.claudeModel) this.providers.claude.model = this.config.claudeModel;
    if (this.config.grokModel) this.providers.grok.model = this.config.grokModel;
    this.budget = new Budget({ maxUsd: this.config.maxUsd ?? Number(process.env.DUET_MAX_USD || Infinity) });
    this.task = null; // the running command, if any
    this.workspace = new Workspace({ home });
    this.project = 'chats';
    this.open(null);
  }

  get busy() { return this.task !== null; }

  // --- sessions -------------------------------------------------------------------------------

  /** Open a saved Chats session by file name, or start a new one (name = null). Kept for the CLI and old UI. */
  open(name) {
    if (name && !SESSION_FILE.test(name)) throw new HttpError(400, 'bad session name');
    return this.openThread('chats', name ? name.replace(/\.jsonl$/, '') : null);
  }

  /** Open a thread of a project, or start a new one (threadId = null). The file is created on first write. */
  openThread(projectId, threadId) {
    if (this.busy) throw new HttpError(409, 'a turn is running; stop it first');
    let transcript;
    if (threadId) {
      const file = this.workspace.threadFile(projectId, threadId);
      if (!fs.existsSync(file)) throw new HttpError(404, 'no such thread');
      transcript = Transcript.open(file);
    } else {
      transcript = new Transcript({ file: this.workspace.newThreadFile(projectId, { claim: false }).file });
    }
    this.project = projectId;
    this.orch?.removeAllListeners();
    this.transcript?.removeAllListeners('append');
    this.transcript = transcript;
    this.orch = new Orchestrator({ providers: this.providers, transcript, budget: this.budget, out: null });
    for (const type of ORCH_EVENTS) this.orch.on(type, (data) => this.#send(type, data));
    transcript.on('append', (ev) => this.#send('append', ev));
    this.#send('session', this.state());
    return this.state();
  }

  /** Saved sessions, newest first, titled by their first question. */
  sessions(limit = 100) {
    const current = path.basename(this.transcript.file ?? '');
    return this.workspace.listThreads('chats').slice(0, limit)
      .map(({ id, title, turns, mtime }) => ({ name: `${id}.jsonl`, title, turns, mtime }))
      .filter((s) => s.turns > 0 || s.name === current);
  }

  // --- projects -------------------------------------------------------------------------------

  projects() { return this.workspace.listProjects(); }

  createProject(body = {}) {
    const p = this.workspace.createProject(body);
    this.#send('projects', this.projects());
    return p;
  }

  /** Threads of a project with at least one model turn, plus the open one. */
  threads(projectId) {
    const current = this.project === projectId ? path.basename(this.transcript.file ?? '', '.jsonl') : null;
    return this.workspace.listThreads(projectId).filter((t) => t.turns > 0 || t.id === current);
  }

  state() {
    return {
      project: this.project,
      thread: this.transcript.file && fs.existsSync(this.transcript.file) ? path.basename(this.transcript.file, '.jsonl') : null,
      session: this.transcript.file ? path.basename(this.transcript.file) : null,
      events: this.transcript.events,
      busy: this.busy,
      budget: { summary: this.budget.summary(), billed: this.budget.billed, notional: this.budget.notional, maxUsd: Number.isFinite(this.budget.maxUsd) ? this.budget.maxUsd : null },
      lanes: Object.fromEntries(AGENTS.map((a) => [a, { model: this.providers[a].model ?? null, problem: this.providers[a].check() }])),
      settings: { vault: this.config.vault ?? resolveVault(undefined) ?? null, maxUsd: this.config.maxUsd ?? null },
      keychain: { backend: this.keychain.backend, problem: this.keychain.unavailable() },
    };
  }

  // --- commands (one at a time) ---------------------------------------------------------------

  ask(text, to = 'both') {
    const targets = to === 'both' ? [...AGENTS] : AGENTS.includes(to) ? [to] : null;
    if (!targets) throw new HttpError(400, 'to must be claude, grok or both');
    if (!text?.trim()) throw new HttpError(400, 'empty message');
    return this.#run('ask', () => this.orch.say(text.trim(), targets));
  }

  collab(topic, rounds = 3) {
    if (!topic?.trim()) throw new HttpError(400, 'empty topic');
    const n = Number(rounds);
    if (!Number.isInteger(n) || n < 1 || n > 6) throw new HttpError(400, 'rounds must be 1 to 6');
    return this.#run('collab', () => this.orch.collab(topic.trim(), n));
  }

  synth({ judge = false } = {}) { return this.#run(judge ? 'judge' : 'synth', () => (judge ? this.orch.judge() : this.orch.jointSynthesis())); }

  review(target) {
    const who = AGENTS.includes(target) ? target : otherOf(this.transcript.events.findLast((e) => AGENTS.includes(e.author))?.author || 'grok');
    return this.#run('review', () => this.orch.critique(who));
  }

  trim({ summarize = true } = {}) { return this.#run('trim', () => this.orch.trim({ summarize })); }

  abort() {
    if (!this.busy) return false;
    this.orch.abort();
    return true;
  }

  // --- settings, keys, export -----------------------------------------------------------------

  setSettings({ vault, maxUsd, claudeModel, grokModel } = {}) {
    if (vault !== undefined) this.config.vault = vault ? String(vault) : undefined;
    if (maxUsd !== undefined) {
      const v = maxUsd === null || maxUsd === '' ? null : Number(maxUsd);
      if (v !== null && !(Number.isFinite(v) && v > 0)) throw new HttpError(400, 'the cap must be a positive number of dollars');
      this.config.maxUsd = v ?? undefined;
      this.budget.maxUsd = v ?? Infinity;
    }
    for (const [lane, id] of [['claude', claudeModel], ['grok', grokModel]]) {
      if (id === undefined) continue;
      this.config[`${lane}Model`] = id || undefined;
      if (id) this.providers[lane].model = String(id);
      else if (lane === 'claude') this.providers.claude.model = null; // back to the CLI's default
    }
    this.#writeConfig();
    this.#send('state', this.state());
    return this.state();
  }

  setKey(value) {
    const v = String(value ?? '').trim();
    if (UUID.test(v)) throw new HttpError(400, 'That is a key ID, not the secret key. The secret starts with "xai-" and is shown once, when you create the key at console.x.ai.');
    if (!v) throw new HttpError(400, 'empty key');
    const problem = this.keychain.unavailable();
    if (problem) throw new HttpError(503, `No usable keychain (${problem}). duet will not write keys to a plaintext file.`);
    this.keychain.set('xai', v);
    if (this.providers.grok instanceof XaiProvider) this.providers.grok.apiKey = v;
    this.#send('state', this.state());
    return { stored: this.keychain.backend, warning: v.startsWith('xai-') ? null : 'xAI secret keys start with "xai-"; stored it anyway.' };
  }

  exportObsidian() {
    const r = exportToVault({ vault: this.config.vault ?? resolveVault(undefined), transcript: this.transcript });
    return { file: r.file, isVault: r.isVault };
  }

  markdown() { return this.transcript.toMarkdown(); }

  // --- internals ------------------------------------------------------------------------------

  #run(kind, fn) {
    if (this.busy) throw new HttpError(409, 'a turn is already running');
    this.task = kind;
    this.#send('busy', { busy: true, kind });
    // Fire and forget: progress and results arrive as events, failures as a `failure` event.
    Promise.resolve()
      .then(fn)
      .catch((e) => this.#send('failure', { message: e.message, kind: e.constructor?.name }))
      .finally(() => {
        this.task = null;
        this.#send('busy', { busy: false, kind });
        this.#send('state', this.state());
      });
    return { started: kind };
  }

  #send(type, data) {
    try { this.emit('event', type, data); } catch { /* a broken view must not break a run */ }
  }

  #readConfig() {
    try { return JSON.parse(fs.readFileSync(this.configFile, 'utf8')) ?? {}; } catch { return {}; }
  }

  #writeConfig() {
    fs.mkdirSync(this.home, { recursive: true });
    const clean = Object.fromEntries(Object.entries(this.config).filter(([, v]) => v !== undefined));
    fs.writeFileSync(this.configFile, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  }
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
