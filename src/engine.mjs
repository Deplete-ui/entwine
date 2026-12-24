import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { defaultHome, legacyEnv } from './home.mjs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Transcript, AGENTS } from './transcript.mjs';
import { Orchestrator } from './orchestrator.mjs';
import { Budget } from './budget.mjs';
import { ClaudeCodeProvider } from './providers/claude-code.mjs';
import { GrokProvider } from './providers/grok.mjs';
import { XaiProvider } from './providers/xai.mjs';
import { MockProvider } from './providers/mock.mjs';
import { Keychain, resolveKey, validateKey } from './keychain.mjs';
import { readJson, writeJson } from './json-file.mjs';
import { Log, redact } from './log.mjs';
import { exportToVault, resolveVault } from './obsidian.mjs';
import { otherOf } from './router.mjs';
import { Workspace } from './workspace.mjs';
import { FileFinder, readAttachments } from './attach.mjs';
import { AgentManager } from './agents/manager.mjs';
import { REASONS, Sandbox, sandboxBrief, sandboxText } from './sandbox/sandbox.mjs';
import { runAgentTask } from './agents/claude-agent.mjs';
import { agentLanes } from './agents/lanes.mjs';
import { whyNoBranch } from './agents/worktrees.mjs';
import { evaluateSetup, probeTools as probeInstalledTools } from './setup.mjs';
import { resolveClaude } from './providers/claude-bin.mjs';

const THEMES = ['system', 'light', 'dark'];

/** Events a view needs, forwarded from the orchestrator. */
export const ORCH_EVENTS = ['lanes:start', 'lane:delta', 'lane:retry', 'lane:error', 'lane:end', 'lanes:end', 'note', 'output'];
const SESSION_FILE = /^[\w.-]+\.jsonl$/;
const KEY_CHECK_MS = 10_000;
const DIAGNOSTIC_LOG_LINES = 50;
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version; } catch { return 'unknown'; } })();

legacyEnv(); // before any setting is read

/**
 * entwine without a terminal: one engine for any view (the desktop app, a browser tab).
 * Owns the providers, the budget, the current session and its orchestrator, runs one command at
 * a time, and re-emits everything as `event` (type, data) for the view to draw.
 * Settings that aren't secrets live in ~/.entwine/config.json; keys only in the OS keychain.
 */
export class Engine extends EventEmitter {
  constructor({ providers = null, home = defaultHome(), keychain = new Keychain(), mock = Boolean(process.env.ENTWINE_MOCK), runTask = runAgentTask, lanes = null, fetchFn = globalThis.fetch, log = null, probeTools = null, sandbox = null } = {}) {
    super();
    this.log = log ?? new Log({ dir: path.join(home, 'logs') }); // local only, secrets redacted
    this.log.info('entwine started', { platform: process.platform, node: process.version, electron: process.versions.electron ?? null });
    this.fetchFn = fetchFn; // checks a pasted Anthropic key; injectable for tests
    this.home = home;
    this.sessionsDir = path.join(home, 'sessions');
    this.configFile = path.join(home, 'config.json');
    this.keychain = keychain;
    this.existingUser = fs.existsSync(this.configFile); // used entwine before setup existed: no setup screen, the banner covers gaps
    this.config = this.#readConfig();
    this.providers = providers ?? (mock
      ? { claude: new MockProvider('claude'), grok: new MockProvider('grok') }
      : { claude: new ClaudeCodeProvider({ apiKey: resolveKey('anthropic', { keychain }).value ?? null }), grok: new GrokProvider({ apiKey: resolveKey('xai', { keychain }).value ?? undefined, cwd: path.join(home, 'runs', 'chat') }) });
    this.defaultModels = Object.fromEntries(AGENTS.map((a) => [a, this.providers[a]?.model ?? null])); // before the user's own choice
    if (this.config.claudeModel) this.providers.claude.model = this.config.claudeModel;
    if (this.config.grokModel) this.providers.grok.model = this.config.grokModel;
    this.probeTools = probeTools ?? (() => probeInstalledTools({ launch: this.providers.claude?.launch })); // git and the Claude CLI, for setup; injectable for tests
    this.budget = new Budget({ maxUsd: this.config.maxUsd ?? Number(process.env.ENTWINE_MAX_USD || Infinity) });
    this.running = null; // the chat command under way ({ orch, transcript, project }); its thread need not be the open one
    this.workspace = new Workspace({ home });
    this.project = 'chats';
    // Agents work in project folders; the server tells them where to ask for approvals once it listens.
    // The agents a work thread can run; keys are read live, so saving one in Settings enables its agent at once.
    this.lanes = lanes ?? agentLanes({ keyFor: (name) => this.#keyFor(name), providers: this.providers, runClaude: runTask, home, log: this.log });
    this.sandbox = sandbox ?? new Sandbox({ home, log: this.log }); // only the desktop app brings the engine that runs one
    this.sandbox.folders = () => this.workspace.listProjects().filter((p) => p.sandbox && !p.folderMissing).map((p) => p.folder);
    this.agents = new AgentManager({ workspace: this.workspace, budget: this.budget, lanes: this.lanes, approveUrl: null, sandbox: this.sandbox });
    // The open thread's events reach the view as 'append' (see openThread); other threads report status only.
    this.agents.on('status', (d) => this.#send('agent-status', d));
    this.agents.on('approval', (d) => this.#send('approval', d));
    // Activity's current step and changed files: any work thread, open or not
    this.agents.on('thread-event', ({ project, thread, event }) => {
      if (event.meta?.type === 'tool:call' || event.meta?.type === 'file:change') this.#send('agent-activity', { project, thread });
      if (event.meta?.type === 'agent:status' && event.meta.status === 'error') this.log.error('agent run failed', null, { agent: event.author, reason: event.meta.reason });
    });
    this.open(null);
    this.grokSignIn = this.providers.grok?.signIn ?? null; // the user's Grok plan; a stand-in Grok has none
    this.grokSignIn?.on('change', () => this.#send('state', this.state()));
    this.grokSignIn?.refresh().catch((err) => this.log.error('could not ask Grok Build who is signed in', err));
  }

  get busy() { return this.running !== null; }
  /** No chat turn, agent run, queued task or approval: safe to restart (updates wait for this). */
  get idle() { return !this.busy && !this.agents.live; }

  #onAppend = (ev) => this.#send('append', ev);

  /** Which thread the chat command under way belongs to, or null. */
  #busyIn() {
    return this.running && { project: this.running.project, thread: path.basename(this.running.transcript.file ?? '', '.jsonl') };
  }

  // --- sessions -------------------------------------------------------------------------------

  /** Open a saved Chats session by file name, or start a new one (name = null). Kept for the CLI and old UI. */
  open(name) {
    if (name && !SESSION_FILE.test(name)) throw new HttpError(400, 'bad session name');
    return this.openThread('chats', name ? name.replace(/\.jsonl$/, '') : null);
  }

  /**
   * Open a thread of a project, or start a new one (threadId = null). The file is created on first
   * write. An answer being written elsewhere goes on; opening its thread again shows it live.
   */
  openThread(projectId, threadId) {
    let transcript; let kind = 'chat';
    const at = this.#busyIn();
    const underWay = threadId && at?.project === projectId && at.thread === threadId ? this.running : null;
    if (underWay) transcript = underWay.transcript; // one writer per file
    else if (threadId) {
      const file = this.workspace.threadFile(projectId, threadId);
      if (!fs.existsSync(file)) throw new HttpError(404, 'no such thread');
      transcript = Transcript.open(file);
      if (transcript.events[0]?.author === 'thread' && transcript.events[0].meta?.kind === 'work') {
        transcript = this.agents.transcript(projectId, threadId); // the manager is the only writer of a work thread
        kind = 'work';
      }
    } else {
      transcript = new Transcript({ file: this.workspace.newThreadFile(projectId, { claim: false }).file });
    }
    this.project = projectId;
    this.kind = kind;
    this.orch?.removeAllListeners(); // the open thread's events only
    this.transcript?.off('append', this.#onAppend); // only ours: the agent manager listens to work threads too
    this.transcript = transcript;
    this.orch = underWay?.orch ?? new Orchestrator({ providers: this.providers, transcript, budget: this.budget, out: null });
    for (const type of ORCH_EVENTS) this.orch.on(type, (data) => this.#send(type, data));
    transcript.on('append', this.#onAppend);
    this.#send('session', this.state());
    return this.state();
  }

  /** Saved sessions, newest first, titled by their first question. */
  sessions(limit = 100) {
    const current = path.basename(this.transcript.file ?? '');
    return this.workspace.listThreads('chats', { limit })
      .map(({ id, title, turns, mtime }) => ({ name: `${id}.jsonl`, title, turns, mtime }))
      .filter((s) => s.turns > 0 || s.name === current);
  }

  // --- projects -------------------------------------------------------------------------------

  projects() { return this.workspace.listProjects(); }

  createProject(body = {}) {
    const p = this.workspace.createProject(body);
    const sandbox = this.sandbox.works === true && !this.sandbox.whyNot(p.folder); // on from the start where it is known to work
    if (sandbox) this.workspace.setSandbox(p.id, true);
    this.#send('projects', this.projects());
    return { ...p, sandbox };
  }

  /** Point a project at another folder. */
  setProjectFolder({ project, folder } = {}) {
    const p = this.agents.setFolder(String(project ?? ''), folder);
    this.#send('projects', this.projects());
    return p;
  }

  /** Whether agents in a project ask only before what can't be undone (Auto), or before every edit and command. */
  setProjectAuto({ project, on } = {}) {
    if (typeof on !== 'boolean') throw new HttpError(400, 'on must be true or false');
    const r = this.workspace.setAuto(String(project ?? ''), on);
    this.#send('projects', this.projects());
    return r;
  }

  /** Whether a project's commands run in the sandbox, whether they can, and the words for it. */
  async sandboxInfo({ project, fresh = false } = {}) {
    const p = this.workspace.project(String(project ?? ''));
    if (fresh) await this.#checkSandbox();
    const { state, reason } = await this.sandbox.stateOf(p);
    return { project: p.id, on: p.sandbox === true, state, reason, text: sandboxText(state, reason), brief: sandboxBrief(state), setup: reason === REASONS.windows };
  }

  /** Find out whether the sandbox works here (one real command, in the background after the window opens). */
  async trySandbox() {
    await this.sandbox.status();
    this.#send('state', this.state());
  }

  /** Try it again, and tell every window what came of it. */
  async #checkSandbox() {
    const r = await this.sandbox.status({ fresh: true });
    this.#send('state', this.state());
    return r;
  }

  /** Turn a project's sandbox on (refused where it can't run) or off. The next task uses it. */
  async setProjectSandbox({ project, on } = {}) {
    if (typeof on !== 'boolean') throw new HttpError(400, 'on must be true or false');
    const p = this.workspace.project(String(project ?? ''));
    if (on) {
      const { state, reason } = await this.sandbox.stateOf(p);
      if (state === 'cant') throw new HttpError(409, sandboxText(state, reason));
    }
    this.workspace.setSandbox(p.id, on);
    this.#send('projects', this.projects());
    return this.sandboxInfo({ project: p.id });
  }

  /** The one-time Windows setup (Windows asks for permission), or taking it off again. */
  async setupSandbox({ remove = false } = {}) {
    if (!this.sandbox.windows) throw new HttpError(409, 'only Windows needs this');
    if (this.agents.live) throw new HttpError(409, 'an agent is working: stop it or wait, then try again');
    let r;
    try { await (remove ? this.sandbox.windows.uninstall() : this.sandbox.windows.install()); } finally { r = await this.#checkSandbox(); } // it may have changed something before it failed
    this.log.info(remove ? 'sandbox setup removed' : 'sandbox set up', r);
    return { ok: r.ok, reason: r.reason };
  }

  /** Put back the files one agent run changed. */
  undoWork({ project, thread, run } = {}) {
    return this.agents.undo(String(project ?? ''), String(thread ?? ''), String(run ?? ''));
  }

  /** Threads of a project: chats with at least one model turn, every work thread, and the open one. */
  threads(projectId) {
    const current = this.project === projectId ? path.basename(this.transcript.file ?? '', '.jsonl') : null;
    const answering = this.#busyIn();
    return this.workspace.listThreads(projectId)
      .filter((t) => t.turns > 0 || t.asked || t.kind === 'work' || t.id === current) // a question whose answer is on its way, or failed, is still the user's
      .map((t) => (t.kind === 'work' ? { ...t, status: this.agents.status(projectId, t.id) } : { ...t, ...(answering?.project === projectId && answering.thread === t.id ? { status: 'running' } : {}) }));
  }

  // --- work threads (an agent working in the project folder) ----------------------------------

  /** Start a work thread in a project, run by `agents` (lane ids; one is a solo thread, more work in tandem), and open it. */
  newWorkThread(projectId, { agent = 'claude', agents = [agent] } = {}) {
    if (!Array.isArray(agents) || !agents.length) throw new HttpError(400, 'pick at least one agent');
    const ids = agents.map(String);
    if (new Set(ids).size !== ids.length) throw new HttpError(400, 'each agent can join a thread once');
    for (const id of ids) {
      if (!this.lanes.has(id)) throw new HttpError(400, `no agent called "${id}": pick from ${[...this.lanes.keys()].join(', ')}`);
    }
    for (const id of ids) {
      const why = this.lanes.get(id).available();
      if (why) throw new HttpError(409, why);
    }
    const { threadId } = this.workspace.newWorkThread(String(projectId ?? ''), { agents: ids });
    return this.openThread(projectId, threadId);
  }

  /** Give the open work thread's agent a task. */
  work(text, { overCapOnce = false, to } = {}) {
    if (this.kind !== 'work') throw new HttpError(409, 'this is a chat thread: start a work thread to give an agent a task');
    if (to !== undefined && !Array.isArray(to)) throw new HttpError(400, 'to must be a list of agents');
    return this.agents.send(this.project, this.state().thread, text, { overCapOnce: Boolean(overCapOnce), ...(to !== undefined ? { to: to.map(String) } : {}) });
  }

  /** A work thread's member's diff since it forked (tandem threads in a git folder). */
  threadDiff({ project, thread, agent } = {}) {
    return this.agents.diff(String(project ?? ''), String(thread ?? ''), String(agent ?? ''));
  }

  /** Merge a member's branch into the project folder's checked-out branch. */
  threadMerge({ project, thread, agent } = {}) {
    return this.agents.merge(String(project ?? ''), String(thread ?? ''), String(agent ?? ''));
  }

  /** Set (or with `to: null` clear) a thread's automatic hand-off. */
  handoffRule({ project, thread, after, to = null, request = '' } = {}) {
    return this.agents.setHandoffRule(String(project ?? ''), String(thread ?? ''), { after: String(after ?? ''), to: to === null ? null : String(to), request: String(request ?? '') });
  }

  /** The user's go-ahead for a thread's paused hand-off. */
  handoffContinue({ project, thread } = {}) {
    return this.agents.continueHandoff(String(project ?? ''), String(thread ?? ''));
  }

  /**
   * Stop a work thread's agent: the one named (from Activity), else the open one. A no-op when it
   * isn't running; 404 when the named thread is no work thread.
   */
  async stopAgent({ project, thread, agent } = {}) {
    let where;
    if (project && thread) where = [String(project), String(thread)];
    else if (this.kind === 'work') where = [this.project, this.state().thread];
    else return { stopped: false };
    const members = this.agents.members(...where); // 404 or 400 when it isn't a work thread
    if (agent !== undefined && agent !== null && !members.includes(String(agent))) throw new HttpError(400, `${agent} is not a member of this thread`);
    return { stopped: await this.agents.stop(...where, agent == null ? undefined : String(agent)) };
  }

  /** Answer a pending approval from any thread: allow, deny, or always (read tools and exact commands only). */
  answerApproval(id, decision) {
    if (!['allow', 'deny', 'always'].includes(decision)) throw new HttpError(400, 'decision must be allow, deny or always');
    const key = String(id ?? '');
    if (!this.agents.approvals.item(key)) throw new HttpError(404, 'that approval is no longer waiting (answered, or its run ended)');
    if (!this.agents.answer(key, decision)) throw new HttpError(400, '"Always in this thread" is only offered for read tools and exact commands');
    return { answered: true };
  }

  /** Forget a work thread's "always" rules. */
  clearApprovalRules({ project, thread } = {}) {
    return { cleared: this.agents.clearRules(String(project ?? ''), String(thread ?? '')) };
  }

  /** The Activity view: every agent across projects, every approval waiting, and the spend. */
  activity() {
    return { rows: this.agents.activity(), approvals: this.agents.pendingApprovals(), budget: this.#budgetState() };
  }

  #budgetState() {
    return { summary: this.budget.summary(), billed: this.budget.billed, notional: this.budget.notional, maxUsd: Number.isFinite(this.budget.maxUsd) ? this.budget.maxUsd : null };
  }

  /** How Grok runs: on the user's plan (signed in to Grok Build) or on an xAI key; null for a stand-in. */
  #grokState() {
    const g = this.providers.grok;
    return g?.signIn ? { ...g.signIn.state(), plan: g.onPlan, key: Boolean(g.apiKey), models: g.signIn.models } : null;
  }

  /** Start signing in to the user's Grok plan: the page to open and the code it shows. `state().grok` says how it goes. */
  async grokStart() {
    if (!this.grokSignIn) throw new HttpError(409, 'this Grok is a stand-in: there is nothing to sign in to');
    try { return (await this.grokSignIn.start()) ?? { signedIn: true }; } catch (err) { throw new HttpError(409, err.message); }
  }

  grokCancel() {
    this.grokSignIn?.cancel();
    return { cancelled: true };
  }

  setApproveUrl(url) { this.agents.setApproveUrl(url); }

  /** Stop every agent run (the app is closing). */
  shutdown() {
    this.grokSignIn?.cancel();
    return this.agents.stopAll();
  }

  state() {
    const thread = this.transcript.file && fs.existsSync(this.transcript.file) ? path.basename(this.transcript.file, '.jsonl') : null;
    const pending = this.agents.pendingApprovals();
    return {
      project: this.project,
      thread,
      kind: this.kind,
      agent: this.kind === 'work' && thread
        ? { status: this.agents.status(this.project, thread), pending: pending.filter((p) => p.project === this.project && p.thread === thread), members: Object.fromEntries(this.agents.members(this.project, thread).map((a) => [a, this.agents.agentStatus(this.project, thread, a)])) }
        : null,
      pendingByThread: pending.reduce((m, p) => ({ ...m, [`${p.project}/${p.thread}`]: (m[`${p.project}/${p.thread}`] ?? 0) + 1 }), {}), // badges, keyed project/thread
      pendingTotal: pending.length,
      session: this.transcript.file ? path.basename(this.transcript.file) : null,
      events: this.transcript.events,
      busy: this.busy,
      busyIn: this.#busyIn(),
      live: this.orch.live, // what is being written in this thread now
      budget: this.#budgetState(),
      agents: [...this.lanes.values()].map((l) => { const why = l.available(); return { id: l.id, label: l.label, available: !why, why: why ?? null }; }),
      lanes: Object.fromEntries(AGENTS.map((a) => [a, { model: this.providers[a].model ?? null, problem: this.providers[a].check() }])),
      grok: this.#grokState(),
      settings: { vault: this.config.vault ?? resolveVault(undefined) ?? null, maxUsd: this.config.maxUsd ?? null, theme: this.config.theme ?? 'system' },
      sandbox: { works: this.sandbox.works, reason: this.sandbox.reason, windows: Boolean(this.sandbox.windows), setUp: this.sandbox.setUp },
      keychain: { backend: this.keychain.backend, problem: this.keychain.unavailable() },
    };
  }

  // --- commands (one at a time) ---------------------------------------------------------------

  /** Refuse a command one chat lane can't take part in, with that lane's reason (one agent set up). */
  #needLanes(what, lanes = AGENTS) {
    const down = lanes.map((a) => this.providers[a].check()).filter(Boolean);
    if (!down.length) return;
    throw new HttpError(409, lanes.length > 1 ? `${what} needs both Claude and Grok. ${down.join(' ')}` : down[0]);
  }

  ask(text, to = 'both') {
    const targets = to === 'both' ? [...AGENTS] : AGENTS.includes(to) ? [to] : null;
    if (!targets) throw new HttpError(400, 'to must be claude, grok or both');
    if (!text?.trim()) throw new HttpError(400, 'empty message');
    this.#needLanes('Both', targets);
    const files = this.#attached(text);
    return this.#run('ask', (orch) => orch.say(text.trim(), targets, { files }));
  }

  #finder = new FileFinder();

  /** The project files a chat message names with @. The Chats list has no folder, so nothing to attach. */
  #attached(text) {
    if (this.project === 'chats' || this.kind === 'work') return [];
    return readAttachments(this.workspace.project(this.project).folder, text);
  }

  /** Files to offer while the user types @ in a project's thread. */
  async findFiles({ project, query } = {}) {
    if (project === 'chats') return { files: [] };
    return { files: await this.#finder.find(this.workspace.project(String(project ?? '')).folder, query) };
  }

  collab(topic, rounds = 3) {
    if (!topic?.trim()) throw new HttpError(400, 'empty topic');
    const n = Number(rounds);
    if (!Number.isInteger(n) || n < 1 || n > 6) throw new HttpError(400, 'rounds must be 1 to 6');
    this.#needLanes('Collaborate');
    const files = this.#attached(topic);
    return this.#run('collab', (orch) => orch.collab(topic.trim(), n, { files }));
  }

  synth({ judge = false } = {}) {
    this.#needLanes(judge ? 'Blind judge' : 'Joint answer');
    return this.#run(judge ? 'judge' : 'synth', (orch) => (judge ? orch.judge() : orch.jointSynthesis()));
  }

  review(target) {
    this.#needLanes('Review');
    const who = AGENTS.includes(target) ? target : otherOf(this.transcript.events.findLast((e) => AGENTS.includes(e.author))?.author || 'grok');
    return this.#run('review', (orch) => orch.critique(who));
  }

  trim({ summarize = true } = {}) { return this.#run('trim', (orch) => orch.trim({ summarize })); }

  abort() {
    if (!this.busy) return false;
    this.running.orch.abort();
    return true;
  }

  // --- first-run setup ------------------------------------------------------------------------

  /** What setup checks: tools, keys, the cap and the first project (see setup.mjs). `show` until setup was finished once. */
  async setupState({ fresh = false } = {}) {
    if (fresh) { this.#findClaudeAgain(); await this.grokSignIn?.refresh(); }
    if (fresh || !this.tools) this.tools = this.probeTools(); // one probe per launch (each starts processes); Check again re-probes
    const tools = await this.tools.catch(() => { this.tools = null; return { git: { ok: false, version: null }, claude: { found: false, version: null, help: '' } }; });
    const p = this.workspace.listProjects().find((x) => !x.builtin && !x.folderMissing) ?? null;
    return evaluateSetup({
      tools,
      claudeKeyProblem: this.providers.claude.check(),
      grok: this.#grokState() ?? { plan: false, key: !this.providers.grok.check() }, // a stand-in
      maxUsd: Number.isFinite(this.budget.maxUsd) ? this.budget.maxUsd : null, // Settings or ENTWINE_MAX_USD
      project: p ? { id: p.id, wholeDrive: p.wholeDrive, name: p.name, folder: p.folder, why: await whyNoBranch(p.folder) } : null,
      done: this.config.setupDone === true || this.existingUser,
    });
  }

  /** Claude Code installed after launch: look again, so Check again finds it without a restart. */
  #findClaudeAgain() {
    const p = this.providers.claude;
    if (!(p instanceof ClaudeCodeProvider) || !p.launch?.missing) return;
    const found = resolveClaude();
    if (found.missing) return;
    p.launch = found;
    p.bin = found.path;
  }

  /** Setup's Done: only once entwine is ready. Later problems show as a banner, not setup again. */
  async finishSetup() {
    const s = await this.setupState();
    if (!s.ready) throw new HttpError(409, 'entwine is not ready yet: finish the steps marked with a cross first');
    this.config.setupDone = true;
    this.#writeConfig();
    return { ...s, show: false };
  }

  // --- settings, keys, export -----------------------------------------------------------------

  setSettings({ vault, maxUsd, claudeModel, grokModel, theme } = {}) {
    if (theme !== undefined) {
      if (!THEMES.includes(theme)) throw new HttpError(400, 'the theme must be system, light or dark');
      this.config.theme = theme === 'system' ? undefined : theme;
    }
    if (vault !== undefined) this.config.vault = vault ? String(vault) : undefined;
    if (maxUsd !== undefined) {
      const v = maxUsd === null || maxUsd === '' ? null : Number(maxUsd);
      if (v !== null && !(Number.isFinite(v) && v > 0)) throw new HttpError(400, 'the cap must be a positive number of dollars');
      this.config.maxUsd = v ?? undefined;
      this.budget.maxUsd = v ?? Infinity;
    }
    for (const [lane, id] of [['claude', claudeModel], ['grok', grokModel]]) {
      if (id === undefined) continue;
      const own = id && id !== this.defaultModels[lane] ? String(id) : undefined; // the default isn't saved: a later entwine may bring a newer one
      this.config[`${lane}Model`] = own;
      this.providers[lane].model = own ?? this.defaultModels[lane];
    }
    this.#writeConfig();
    this.#send('state', this.state());
    return this.state();
  }

  /**
   * A stored key, read live. With a stand-in Claude (mock mode, tests) Claude is not gated on a key:
   * nothing reaches Anthropic there.
   */
  #keyFor(name) {
    if (name === 'xai') return this.providers.grok?.apiKey ?? null;
    if (name === 'anthropic') return this.providers.claude instanceof ClaudeCodeProvider ? this.providers.claude.apiKey ?? null : 'stand-in';
    return null;
  }

  /** Store a pasted key ({ provider: 'xai' | 'anthropic', value }). An Anthropic key is checked with Anthropic first. */
  async setKey({ provider = 'xai', value } = {}) {
    const { value: v, error, warning: kindWarning } = validateKey(provider, value);
    if (error) throw new HttpError(400, error);
    const problem = this.keychain.unavailable();
    if (problem) throw new HttpError(503, `No usable keychain (${problem}). entwine will not write keys to a plaintext file.`);
    const warning = provider === 'anthropic' ? await this.#checkAnthropicKey(v) : kindWarning ?? null;
    this.keychain.set(provider, v);
    if (provider === 'xai' && this.providers.grok instanceof XaiProvider) this.providers.grok.apiKey = v;
    if (provider === 'anthropic' && this.providers.claude instanceof ClaudeCodeProvider) this.providers.claude.apiKey = v;
    this.#send('state', this.state());
    return { stored: this.keychain.backend, warning };
  }

  /**
   * What to paste into a bug report: versions, OS, the checks, the agents and the last log lines.
   * Never a key, the UI token, transcript text or file contents; the home folder shows as ~.
   */
  diagnostics() {
    const has = (name) => (resolveKey(name, { keychain: this.keychain }).value ? 'set' : 'not set');
    const kc = this.keychain.unavailable();
    const launch = this.providers.claude?.launch;
    const e = process.versions.electron;
    const text = [
      `entwine ${VERSION}`,
      `${process.platform} ${process.arch} ${os.release()}; node ${process.version}${e ? `; electron ${e}` : ''}`,
      `keychain: ${this.keychain.backend}${kc ? ` (unavailable: ${kc})` : ''}`,
      `keys: anthropic ${has('anthropic')}, xai ${has('xai')}`,
      `claude CLI: ${launch ? (launch.missing ? 'not found' : `${launch.path} (${launch.source})`) : 'stand-in'}`,
      `grok build: ${this.grokSignIn?.bin ?? 'none'}${this.grokSignIn?.problem ? ` (${this.grokSignIn.problem})` : ''}; ${this.grokSignIn?.signedIn ? 'signed in' : 'not signed in'}`,
      `agents: ${[...this.lanes.values()].map((l) => { const why = l.available(); return `${l.id} ${why ? `unavailable (${why})` : 'available'}`; }).join('; ')}`,
      `sandbox: ${this.sandbox.works === null ? 'not tried yet' : this.sandbox.works ? 'works' : `can't run (${this.sandbox.reason})`}`,
      `spending cap: ${Number.isFinite(this.budget.maxUsd) ? `$${this.budget.maxUsd}` : 'none'}`,
      '',
      `last ${DIAGNOSTIC_LOG_LINES} log lines:`,
      ...this.log.tail(DIAGNOSTIC_LOG_LINES),
    ].join('\n');
    const home = os.homedir();
    return { text: redact(text).split(home).join('~').split(JSON.stringify(home).slice(1, -1)).join('~') }; // log lines hold JSON-escaped paths
  }

  /** GET /v1/models costs nothing. A rejected key throws; a check that can't run is only a warning. */
  async #checkAnthropicKey(key) {
    let r;
    try {
      r = await this.fetchFn('https://api.anthropic.com/v1/models', { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(KEY_CHECK_MS) });
    } catch {
      return 'Saved, but entwine could not check it with Anthropic (no connection).';
    }
    if (r.status === 401 || r.status === 403) throw new HttpError(400, 'Anthropic says this key is not valid (mistyped, or revoked). Nothing was stored.');
    if (r.status === 400 && /not scoped to a workspace/.test((await r.json().catch(() => null))?.error?.message ?? '')) {
      throw new HttpError(400, 'This key is for your whole organization, which entwine cannot use. Create one with Scope set to a single workspace. Nothing was stored.');
    }
    return r.ok ? null : `Saved, but entwine could not check it with Anthropic (HTTP ${r.status}).`;
  }

  exportObsidian() {
    const r = exportToVault({ vault: this.config.vault ?? resolveVault(undefined), transcript: this.transcript });
    return { file: r.file, isVault: r.isVault };
  }

  markdown() { return this.transcript.toMarkdown(); }

  // --- internals ------------------------------------------------------------------------------

  #run(kind, fn) {
    if (this.kind === 'work') throw new HttpError(409, 'this is a work thread: give the agent a task instead');
    const here = { orch: this.orch, transcript: this.transcript, project: this.project };
    if (this.busy) throw new HttpError(409, this.running.orch === here.orch ? 'an answer is still being written: wait for it or stop it' : 'an answer is still being written in another thread: wait for it or stop it');
    this.running = here;
    this.#send('busy', { busy: true, kind, ...this.#busyIn() });
    // Fire and forget: progress and results arrive as events, failures as a `failure` event.
    Promise.resolve()
      .then(() => fn(here.orch))
      .catch((e) => this.#send('failure', { message: e.message, kind: e.constructor?.name, ...this.#busyIn() }))
      .finally(() => {
        const where = this.#busyIn();
        this.running = null;
        this.#send('busy', { busy: false, kind, ...where });
        this.#send('state', this.state());
      });
    return { started: kind };
  }

  #send(type, data) {
    if (['failure', 'lane:retry', 'lane:error'].includes(type)) this.log.error(type, null, data);
    try { this.emit('event', type, data); } catch { /* a broken view must not break a run */ }
  }

  /** The saved settings. A file that can't be read as settings is copied aside before anything is saved over it. */
  #readConfig() {
    try {
      const v = readJson(this.configFile);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
      throw new SyntaxError('not a list of settings');
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      this.log.error('the settings file could not be read; starting without it', err);
      try { fs.copyFileSync(this.configFile, `${this.configFile}.broken`); } catch { /* unreadable altogether */ }
      return {};
    }
  }

  #writeConfig() {
    writeJson(this.configFile, Object.fromEntries(Object.entries(this.config).filter(([, v]) => v !== undefined)));
  }
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
