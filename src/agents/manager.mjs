// The agent manager: runs agent tasks in work threads, one process per task, and is the single
// writer of each work thread's file. Everything an agent does (its text, tool calls and results,
// file changes, hooks, approval requests and answers, how the run ended) is a thread event, so a
// thread reads the same after a restart. Approvals wait in `approvals` until the user answers.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Approvals } from './approvals.mjs';
import { runAgentTask } from './claude-agent.mjs';
import { historyFrom } from './grok-agent.mjs';
import { Transcript } from '../transcript.mjs';
import { WorkspaceError } from '../workspace.mjs';

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const RUN_ENDED = 'the run ended';
const APP_CLOSED = 'the app closed';
const REASON_CAP = 500;
const STEP_MAX = 140;
const ACTIVITY_LIMIT = 50;
const LIVE_FIRST = { waiting: 0, running: 1 }; // then everything else, newest first

/** One line saying what a tool call touches (the Activity view's "current step"). */
const stepText = (name, input = {}) => {
  const v = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.path
    ?? Object.values(input).find((x) => typeof x === 'string') ?? '';
  const t = String(v).replace(/\s+/g, ' ').trim();
  return `${name} ${t.length > STEP_MAX ? `${t.slice(0, STEP_MAX)}…` : t}`.trim();
};

/** Tools that only read: "Always in this thread" may cover the whole tool. */
export const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);

const PATH_FIELD = { Read: 'file_path', NotebookRead: 'notebook_path', LS: 'path', Glob: 'path', Grep: 'path' };
const FILE_FIELD = new Set(['Read', 'NotebookRead']); // their path is a file: the rule covers its folder
const REACHES_OUT = /^([a-zA-Z]:)?[\\/]|(^|[\\/])\.\.([\\/]|$)/; // a glob pattern that is absolute or climbs out

/**
 * The "Always in this thread" rule a request could get, or null when none is offered:
 * - a read tool, scoped to the folder it reads (a file's folder, or the searched folder);
 * - a Bash command, by its exact text, unless it asks to run outside the sandbox;
 * - never writes, edits, or any other tool.
 */
export function ruleFor(tool, input = {}, cwd) {
  if (READ_TOOLS.has(tool)) {
    const p = input?.[PATH_FIELD[tool]];
    if (typeof p !== 'string' || !p.trim() || (!path.isAbsolute(p) && !cwd)) return null;
    if (tool === 'Glob' && REACHES_OUT.test(String(input.pattern ?? ''))) return null;
    const full = path.resolve(cwd ?? '', p);
    return { tool, under: FILE_FIELD.has(tool) ? path.dirname(full) : full };
  }
  if (tool === 'Bash' && typeof input?.command === 'string' && input.command.trim() && !input.dangerouslyDisableSandbox) return { tool: 'Bash', command: input.command };
  return null;
}

/** What an "always" button says it covers. */
export function ruleLabel(rule) {
  if (!rule) return null;
  return rule.tool === 'Bash' ? 'Always allow this exact command' : `Always allow ${rule.tool} in ${rule.under}`;
}

const foldCase = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
/** Whether `p` is `dir` or inside it (no lookalike prefixes, no climbing out). */
function inside(dir, p) {
  const rel = path.relative(foldCase(dir), foldCase(p));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const keyOf = (projectId, threadId) => `${projectId}/${threadId}`; // neither id can contain '/'
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const sameFolder = (a, b) => {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(a) === norm(b);
};

export class AgentManager extends EventEmitter {
  #runs = new Map(); // threadKey -> run
  #closing = false; // set by stopAll: the app is quitting, so no new run may start
  #transcripts = new Map(); // threadKey -> Transcript (this manager is the only writer)
  #billed = new Map(); // agent -> whether its latest run was billed (an API key) or on a plan

  /** `lanes`: the agent registry (lanes.mjs). Without one, `runTask` runs every thread's agent. */
  constructor({ workspace, budget, approvals = new Approvals(), runTask = runAgentTask, lanes = null, approveUrl }) {
    super();
    Object.assign(this, { workspace, budget, approvals, runTask, lanes, approveUrl });
  }

  /** The lane that runs `agent`; 409 when it isn't registered or can't run now. */
  #lane(agent) {
    if (!this.lanes) return { runTask: this.runTask };
    const lane = this.lanes.get(agent);
    if (!lane) throw new WorkspaceError(409, `this thread's agent (${agent}) is not available in this app`);
    const why = lane.available?.();
    if (why) throw new WorkspaceError(409, why);
    return lane;
  }

  /** Where runs' bridges send approval requests (the hub server's /agent/approve). */
  setApproveUrl(url) { this.approveUrl = url; }

  /** The work thread's transcript. 404 for a missing thread, 400 for a chat thread. */
  transcript(projectId, threadId) {
    const key = keyOf(projectId, threadId);
    const cached = this.#transcripts.get(key);
    if (cached) return cached;
    const file = this.workspace.threadFile(projectId, threadId);
    if (!fs.existsSync(file)) throw new WorkspaceError(404, 'no such thread');
    const t = Transcript.open(file);
    const header = t.events[0];
    if (header?.author !== 'thread' || header.meta?.kind !== 'work') throw new WorkspaceError(400, 'this is a chat thread, not a work thread');
    t.on('append', (event) => this.emit('thread-event', { project: projectId, thread: threadId, event }));
    this.#transcripts.set(key, t);
    return t;
  }

  /**
   * Start a task. Refused (409) while this thread or another thread in the same folder is working.
   * A billed agent over the spending cap is paused instead, unless `overCapOnce`.
   */
  async send(projectId, threadId, text, { overCapOnce = false } = {}) {
    const task = String(text ?? '').trim();
    if (!task) throw new WorkspaceError(400, 'a task needs some text');
    if (this.#closing) throw new WorkspaceError(503, 'the app is closing: send the task again after it restarts');
    const key = keyOf(projectId, threadId);
    const t = this.transcript(projectId, threadId);
    if (this.#runs.has(key)) throw new WorkspaceError(409, 'this thread is already working: wait for it or stop it');
    const project = this.workspace.project(projectId);
    if (!isDir(project.folder)) throw new WorkspaceError(409, `this project's folder is missing (${project.folder})`);
    if ([...this.#runs.values()].some((r) => sameFolder(r.cwd, project.folder))) {
      throw new WorkspaceError(409, 'another thread is already working in this project folder: one task per folder at a time');
    }
    const agent = t.events[0].meta.agent;
    this.#lane(agent);
    if (!overCapOnce && this.#overCap(t, agent)) {
      const cap = this.budget.maxUsd.toFixed(2);
      t.append(agent, '', { type: 'agent:status', status: 'paused', reason: `the $${cap} spending cap is reached: raise the cap, or run this task anyway once`, task });
      this.#emitStatus(projectId, threadId);
      return { status: 'paused' };
    }
    t.append('user', task, { type: 'task' });
    const run = { key, projectId, threadId, agent, cwd: project.folder, token: crypto.randomBytes(32).toString('base64url'), stopReason: null, handle: null, overCapOnce, task, taskAt: t.events.length - 1 };
    this.#runs.set(key, run);
    run.done = this.#drive(run, t, { task, ...this.#session(t) });
    this.#emitStatus(projectId, threadId);
    return { status: 'running' };
  }

  /** Stop one thread's run: its pending approvals are denied and its process tree killed. */
  async stop(projectId, threadId) {
    const run = this.#runs.get(keyOf(projectId, threadId));
    if (!run) return false;
    run.stopReason ??= 'user';
    this.approvals.denyAll(run.key, RUN_ENDED);
    await run.handle?.stop();
    await run.done;
    return true;
  }

  /** Stop every run (the app is closing). Resolves once every process tree is gone. */
  async stopAll() {
    this.#closing = true; // before the snapshot, so a task sent while these stop can't slip past it
    const runs = [...this.#runs.values()];
    for (const run of runs) {
      run.stopReason = 'app';
      this.approvals.denyAll(run.key, APP_CLOSED);
    }
    await Promise.all(runs.map((r) => r.handle?.stop()));
    await Promise.all(runs.map((r) => r.done));
  }

  /** Resolves when the thread has no run (never rejects). */
  whenIdle(projectId, threadId) {
    return this.#runs.get(keyOf(projectId, threadId))?.done ?? Promise.resolve();
  }

  status(projectId, threadId) {
    const key = keyOf(projectId, threadId);
    if (this.#runs.has(key)) return this.approvals.pending(key).length ? 'waiting' : 'running';
    const last = this.transcript(projectId, threadId).events.findLast((e) => e.meta?.type === 'agent:status');
    return last?.meta.status ?? 'idle';
  }

  /**
   * Every work thread's agent across projects, for the Activity view: live runs first (waiting, then
   * running), then the rest newest first, at most `limit`. A thread that can't be read is left out.
   */
  activity({ limit = ACTIVITY_LIMIT } = {}) {
    const rows = [];
    for (const project of this.workspace.listProjects()) {
      for (const th of this.workspace.listThreads(project.id)) {
        if (th.kind !== 'work') continue;
        const row = this.#row(project, th);
        if (row) rows.push(row);
      }
    }
    rows.sort((a, b) => (LIVE_FIRST[a.status] ?? 2) - (LIVE_FIRST[b.status] ?? 2) || b.mtime - a.mtime);
    return rows.slice(0, limit);
  }

  /** Every approval waiting on the user, oldest first, with the thread and folder it belongs to. */
  pendingApprovals() {
    return this.approvals.pending().flatMap((i) => {
      const run = this.#runs.get(i.agentKey);
      if (!run) return [];
      const alwaysLabel = ruleLabel(ruleFor(i.tool, i.input, run.cwd));
      return [{ id: i.id, project: run.projectId, thread: run.threadId, agent: run.agent, tool: i.tool, input: i.input, cwd: run.cwd, ts: i.ts, always: alwaysLabel !== null, alwaysLabel }];
    });
  }

  /**
   * The user's answer to a pending approval: allow, deny, or always (allow, and allow this exact
   * request in this thread from now on). False when it isn't pending, or always isn't offered for it.
   */
  answer(id, decision) {
    const item = this.approvals.item(id);
    if (!item) return false;
    if (decision !== 'always') return this.approvals.answer(id, decision);
    const run = this.#runs.get(item.agentKey);
    const rule = run ? ruleFor(item.tool, item.input, run.cwd) : null;
    if (!rule) return false;
    this.transcript(run.projectId, run.threadId).append(run.agent, '', { type: 'approval:rule', ...rule });
    return this.approvals.answer(id, 'allow');
  }

  /** Forget the thread's "always" rules: later requests ask again. */
  clearRules(projectId, threadId) {
    const t = this.transcript(projectId, threadId);
    t.append(t.events[0].meta.agent, '', { type: 'approval:rules-cleared' });
    return true;
  }

  /** The run a bridge token belongs to, or null. Compares against every live token in constant time. */
  authorize(token) {
    if (typeof token !== 'string' || !token) return null;
    const given = sha(token);
    let found = null;
    for (const run of this.#runs.values()) if (crypto.timingSafeEqual(given, sha(run.token))) found = run.key;
    return found;
  }

  /**
   * A permission prompt from a run's bridge: it waits in the thread until the user answers, the run
   * ends, or `signal` aborts (the bridge request went away). An allow carries the exact input asked about.
   */
  async approve(agentKey, body, { signal } = {}) {
    const run = this.#runs.get(agentKey);
    if (!run) return { behavior: 'deny', message: RUN_ENDED };
    const tool = String(body?.tool_name ?? 'unknown');
    const input = body?.input && typeof body.input === 'object' ? body.input : {};
    const t = this.transcript(run.projectId, run.threadId);
    const rule = this.#ruleMatch(t, tool, input, run.cwd);
    if (rule) {
      t.append(run.agent, '', { type: 'approval:auto', tool, input, rule }); // allowed by a rule, still in the thread
      return { behavior: 'allow', updatedInput: input };
    }
    const { id, decision } = this.approvals.request({ agentKey, tool, input, toolUseId: body?.tool_use_id ?? null });
    const where = { project: run.projectId, thread: run.threadId, agent: run.agent };
    t.append(run.agent, '', { type: 'approval:request', approvalId: id, tool, input });
    const alwaysLabel = ruleLabel(ruleFor(tool, input, run.cwd));
    this.emit('approval', { state: 'pending', id, ...where, tool, input, cwd: run.cwd, always: alwaysLabel !== null, alwaysLabel });
    this.#emitStatus(run.projectId, run.threadId);
    const onAbort = () => this.approvals.cancel(id, RUN_ENDED);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const d = await decision;
    signal?.removeEventListener('abort', onAbort);
    t.append(run.agent, '', { type: 'approval:answer', approvalId: id, behavior: d.behavior, ...(d.behavior === 'deny' && d.message !== 'The user denied this in the hub.' ? { message: d.message } : {}) });
    this.emit('approval', { state: 'answered', id, ...where, behavior: d.behavior });
    this.#emitStatus(run.projectId, run.threadId);
    return d;
  }

  #row(project, th) {
    let t;
    try { t = this.transcript(project.id, th.id); } catch { return null; }
    const ev = t.events;
    const from = ev.findLastIndex((e) => e.meta?.type === 'task');
    const since = from >= 0 ? ev.slice(from) : ev;
    const status = this.status(project.id, th.id);
    const live = this.#runs.has(keyOf(project.id, th.id));
    const pending = this.approvals.pending(keyOf(project.id, th.id));
    let step = '';
    if (status === 'waiting') step = `approve ${pending[0].tool}`;
    else if (status === 'running') {
      const call = since.findLast((e) => e.meta?.type === 'tool:call');
      step = call ? stepText(call.meta.name, call.meta.input) : 'thinking';
    }
    const reason = live ? undefined : ev.findLast((e) => e.meta?.type === 'agent:status')?.meta.reason;
    return {
      project: project.id, projectName: project.name, thread: th.id, title: th.title, agent: ev[0].meta.agent,
      status, ...(reason ? { reason } : {}), step,
      files: [...new Set(since.filter((e) => e.meta?.type === 'file:change').map((e) => e.meta.path))],
      costUsd: ev.reduce((sum, e) => sum + (e.meta?.type === 'agent:end' ? Number(e.meta.costUsd) || 0 : 0), 0),
      costUnknown: ev.some((e) => e.meta?.type === 'agent:end' && e.meta.costUnknown === true), // xAI gave no price or no usage for a call
      billed: ev.findLast((e) => e.meta?.type === 'agent:end' && typeof e.meta.billed === 'boolean')?.meta.billed ?? null, // false: a plan, not money
      pending: pending.length, mtime: th.mtime,
    };
  }

  /** The thread's rule covering this request (rules since the latest clear), or undefined. */
  #ruleMatch(t, tool, input, cwd) {
    const want = ruleFor(tool, input, cwd);
    if (!want) return undefined;
    const from = t.events.findLastIndex((e) => e.meta?.type === 'approval:rules-cleared');
    return t.events.slice(from + 1)
      .filter((e) => e.meta?.type === 'approval:rule' && e.meta.tool === want.tool)
      .map((e) => (want.tool === 'Bash' ? { tool: 'Bash', command: e.meta.command } : { tool: e.meta.tool, under: e.meta.under }))
      .find((r) => (want.tool === 'Bash' ? r.command === want.command : typeof r.under === 'string' && inside(r.under, want.under)));
  }

  /** The session this thread continues: the latest session:new, else the header's; resumed once a run in it got started. */
  #session(t) {
    let sessionId = t.events[0].meta.sessionId; let from = 0;
    t.events.forEach((e, i) => { if (e.meta?.type === 'session:new') { sessionId = e.meta.sessionId; from = i; } });
    const resume = t.events.slice(from).some((e) => e.meta?.type === 'agent:end' && e.meta.started);
    return { sessionId, resume };
  }

  /** At the cap, an agent is paused unless it is known to run on a plan: its latest run anywhere, else this thread's, else assume billed. */
  #overCap(t, agent) {
    if (!Number.isFinite(this.budget.maxUsd) || this.budget.spent < this.budget.maxUsd) return false;
    const known = this.#billed.get(agent) ?? t.events.findLast((e) => e.meta?.type === 'agent:end' && typeof e.meta.billed === 'boolean')?.meta.billed;
    return known !== false;
  }

  async #drive(run, t, { task, sessionId, resume }) {
    let out = { started: false };
    try {
      out = await this.#once(run, t, { task, sessionId, resume });
      if (out.resumeFailed && !run.stopReason) {
        const fresh = crypto.randomUUID();
        t.append(run.agent, '', { type: 'session:new', sessionId: fresh, reason: out.reason.slice(0, REASON_CAP) });
        out = await this.#once(run, t, { task, sessionId: fresh, resume: false });
      }
    } catch (err) {
      out = { ...out, error: err.message };
    } finally {
      this.#finish(run, t, out);
    }
  }

  /** One process: stream its events into the thread. */
  async #once(run, t, { task, sessionId, resume }) {
    const capped = Number.isFinite(this.budget.maxUsd) && !run.overCapOnce; // "run this task anyway once" spends past the cap
    run.handle = this.#lane(run.agent).runTask({
      cwd: run.cwd, sessionId, resume, model: null, prompt: task,
      approve: { url: this.approveUrl, token: run.token }, // the Claude lane's bridge
      ask: (tool, input, toolUseId) => this.approve(run.key, { tool_name: tool, input, tool_use_id: toolUseId }), // lanes the hub runs tools for
      budget: { canSpend: () => !capped || !this.#overCap(t, run.agent), capped },
      history: historyFrom(t.events.slice(0, run.taskAt), run.agent), // everything before this task
    });
    if (run.stopReason) run.handle.stop();
    const out = { started: false, resumeFailed: false, reason: '', end: null, exit: null };
    const calls = new Map();
    for await (const e of run.handle.events) {
      if (e.type === 'init') { out.started = true; run.billed = e.billed; this.#billed.set(run.agent, e.billed); }
      else if (e.type === 'text') t.append(run.agent, e.text, { type: 'agent:text' });
      else if (e.type === 'tool:call') {
        calls.set(e.toolUseId, e);
        t.append(run.agent, '', { type: 'tool:call', toolUseId: e.toolUseId, name: e.name, input: e.input });
      } else if (e.type === 'tool:result') {
        t.append(run.agent, e.text, { type: 'tool:result', toolUseId: e.toolUseId, isError: e.isError });
        const call = calls.get(e.toolUseId);
        const file = call?.input?.file_path ?? call?.input?.notebook_path;
        if (!e.isError && FILE_TOOLS.has(call?.name) && file) t.append(run.agent, '', { type: 'file:change', path: file, tool: call.name });
      } else if (e.type === 'hook') t.append(run.agent, '', { type: 'hook', name: e.name, event: e.event, outcome: e.outcome });
      else if (e.type === 'cost') this.budget.record(run.agent, { costUsd: e.costUsd, billed: e.billed }); // as it is spent, so the cap sees it mid-run
      else if (e.type === 'paused') out.paused = String(e.reason ?? 'paused').slice(0, REASON_CAP);
      else if (e.type === 'turn:end') {
        out.end = e;
        if (!e.recorded) this.budget.record(run.agent, { costUsd: e.costUsd, billed: e.billed });
      } else if (e.type === 'resume:failed') { out.resumeFailed = true; out.reason = e.stderr; }
      else if (e.type === 'exit') out.exit = e;
    }
    return out;
  }

  #finish(run, t, out) {
    this.approvals.denyAll(run.key, run.stopReason === 'app' ? APP_CLOSED : RUN_ENDED);
    this.#runs.delete(run.key); // the run's bridge token dies with it
    const end = out.end;
    t.append(run.agent, '', { type: 'agent:end', costUsd: end?.costUsd ?? 0, ...(end?.costUnknown ? { costUnknown: true } : {}), billed: end?.billed ?? run.billed ?? null, numTurns: end?.numTurns ?? 0, isError: Boolean(end?.isError), started: Boolean(out.started) });
    let status = 'idle'; let reason;
    if (run.stopReason) { status = 'stopped'; reason = run.stopReason === 'app' ? APP_CLOSED : 'you stopped it'; }
    else if (out.paused) { status = 'paused'; reason = out.paused; }
    else if (out.error) { status = 'error'; reason = out.error; }
    else if (!end && out.exit && out.exit.code !== 0) { status = 'error'; reason = (out.exit.stderr || `the agent exited with code ${out.exit.code}`).slice(0, REASON_CAP); }
    else if (end?.isError) { status = 'error'; reason = String(end.result || 'the task ended with an error').slice(0, REASON_CAP); }
    const resend = status === 'paused' ? { task: run.task } : {}; // "Run anyway once" sends it again
    t.append(run.agent, '', { type: 'agent:status', status, ...(reason ? { reason } : {}), ...resend });
    this.#emitStatus(run.projectId, run.threadId);
  }

  #emitStatus(projectId, threadId) {
    this.emit('status', { project: projectId, thread: threadId, status: this.status(projectId, threadId) });
  }
}
