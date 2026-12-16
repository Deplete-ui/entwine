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
import { WorkspaceError, membersOf } from '../workspace.mjs';
import { mentionsIn, peerBlock, workPrompt, memberLabel, handoffIn, handoffGuard } from './tandem.mjs';
import * as worktrees from './worktrees.mjs';

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const RUN_ENDED = 'the run ended';
const APP_CLOSED = 'the app closed';
const NO_BRANCH = {
  'no-commit': 'This folder is a git repository with no commit yet, so the agents take turns in it directly. Make a first commit to give each agent its own branch.',
  untracked: "Git doesn't track this project folder (it is new or ignored), so the agents take turns in it directly. Commit it to give each agent its own branch.",
};
const REASON_CAP = 500;
const STEP_MAX = 140;
const ACTIVITY_LIMIT = 50;
const LIVE_FIRST = { waiting: 0, running: 1, queued: 2 }; // then everything else, newest first
const BUSY_FIRST = ['waiting', 'running', 'queued']; // a tandem thread's status: its busiest member's
const COMMIT_TITLE = 72;
const DIFF_FOR_PEER = 20_000; // the most of a sender's diff a hand-off carries as peer data
const REQUEST_CAP = 2000;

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
const runKey = (projectId, threadId, agent) => `${keyOf(projectId, threadId)}/${agent}`; // one run per member of a thread
/** Whether event `e` gives `agent` a task: a user task for it (or for everyone), or a teammate's hand-off to it. */
const taskFor = (e, agent) => (e.meta?.type === 'task' && (!Array.isArray(e.meta.to) || e.meta.to.includes(agent)))
  || (e.meta?.type === 'handoff' && e.meta.to === agent);
const oneLine = (s, n) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const sameFolder = (a, b) => {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(a) === norm(b);
};

export class AgentManager extends EventEmitter {
  #runs = new Map(); // runKey (project/thread/agent) -> run
  #queue = []; // tasks waiting for their agent (one run per member at a time) or, outside git, for the folder
  #cleaning = new Map(); // runKey -> a worktree removal in progress: that agent's next run waits for it
  #closing = false; // set by stopAll: the app is quitting, so no new run may start
  #transcripts = new Map(); // threadKey -> Transcript (this manager is the only writer)
  #billed = new Map(); // agent -> whether its latest run was billed (an API key) or on a plan

  /** `lanes`: the agent registry (lanes.mjs). Without one, `runTask` runs every thread's agent. */
  constructor({ workspace, budget, approvals = new Approvals(), runTask = runAgentTask, lanes = null, approveUrl, home = workspace?.home, git = worktrees }) {
    super();
    Object.assign(this, { workspace, budget, approvals, runTask, lanes, approveUrl, home, git });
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
  async send(projectId, threadId, text, { overCapOnce = false, to } = {}) {
    const task = String(text ?? '').trim();
    if (!task) throw new WorkspaceError(400, 'a task needs some text');
    if (this.#closing) throw new WorkspaceError(503, 'the app is closing: send the task again after it restarts');
    const t = this.transcript(projectId, threadId);
    const members = membersOf(t.events[0]);
    if (members.length > 1) return this.#sendTandem(projectId, threadId, t, task, { overCapOnce, to, members });
    const agent = members[0];
    const key = runKey(projectId, threadId, agent);
    if (this.#runs.has(key)) throw new WorkspaceError(409, 'this thread is already working: wait for it or stop it');
    const project = this.workspace.project(projectId);
    if (!isDir(project.folder)) throw new WorkspaceError(409, `this project's folder is missing (${project.folder})`);
    if ([...this.#runs.values()].some((r) => sameFolder(r.cwd, project.folder))) {
      throw new WorkspaceError(409, 'another thread is already working in this project folder: one task per folder at a time');
    }
    this.#lane(agent);
    if (!overCapOnce && this.#overCap(t, agent)) {
      const cap = this.budget.maxUsd.toFixed(2);
      t.append(agent, '', { type: 'agent:status', status: 'paused', reason: `the $${cap} spending cap is reached: raise the cap, or run this task anyway once`, task });
      this.#emitStatus(projectId, threadId);
      return { status: 'paused' };
    }
    t.append('user', task, { type: 'task' });
    this.#begin(t, { key, projectId, threadId, agent, cwd: project.folder, branch: null, overCapOnce, task, taskAt: t.events.length - 1, prompt: task });
    return { status: 'running' };
  }

  /** A task in a tandem thread: for the members it names (`to`, else its @mentions, else everyone), each queued behind its own runs. */
  async #sendTandem(projectId, threadId, t, task, { overCapOnce, to, members }) {
    const mentioned = mentionsIn(task, members);
    const targets = to ?? (mentioned.length ? mentioned : members);
    if (!Array.isArray(targets) || !targets.length || targets.some((a) => !members.includes(a)) || new Set(targets).size !== targets.length) {
      throw new WorkspaceError(400, `send a task to members of this thread: ${members.join(', ')}`);
    }
    const project = this.workspace.project(projectId);
    if (!isDir(project.folder)) throw new WorkspaceError(409, `this project's folder is missing (${project.folder})`);
    for (const a of targets) this.#lane(a);
    t.append('user', task, { type: 'task', to: targets });
    const taskAt = t.events.length - 1;
    for (const agent of targets) {
      if (!overCapOnce && this.#overCap(t, agent)) {
        const cap = this.budget.maxUsd.toFixed(2);
        t.append(agent, '', { type: 'agent:status', status: 'paused', reason: `the $${cap} spending cap is reached: raise the cap, or run this task anyway once`, task, to: [agent] });
        continue;
      }
      this.#queue.push({ key: runKey(projectId, threadId, agent), projectId, threadId, agent, task, taskAt, overCapOnce });
    }
    await Promise.all(this.#pump()); // so the answer says what is running, not what is still being set up
    this.#emitStatus(projectId, threadId);
    return { status: this.status(projectId, threadId), to: targets };
  }

  /** Start every queued task whose agent is free (in order, one run per member); outside git, one run per folder. Settles when each start has. */
  #pump() {
    const starts = [];
    for (const item of [...this.#queue]) {
      if (this.#closing) break;
      if (item.starting || this.#runs.has(item.key)) continue;
      if (this.#queue.find((q) => q.key === item.key) !== item) continue; // an agent's tasks start in the order they came
      item.starting = true;
      starts.push(this.#start(item).catch((err) => { item.starting = false; this.#drop(item, err.message); }));
    }
    return starts;
  }

  /** Where a queued task runs (its own worktree in a git repo, else the folder once it is free), then run it. */
  async #start(item) {
    const { projectId, threadId, agent } = item;
    await this.#cleaning.get(item.key); // never reuse a worktree that is being removed
    const project = this.workspace.project(projectId);
    let cwd = project.folder; let branch = null;
    if (await this.git.gitRoot(project.folder)) ({ cwd, branch } = await this.git.ensureWorktree({ folder: project.folder, home: this.home, projectId, threadId, agent }));
    else await this.#noticeNoBranch(projectId, threadId, project.folder);
    item.starting = false;
    if (!this.#queue.includes(item) || this.#closing) return; // stopped while its folder was being made
    if (!branch && [...this.#runs.values()].some((r) => sameFolder(r.cwd, cwd))) return; // waits for the folder: a run ending pumps again
    this.#queue.splice(this.#queue.indexOf(item), 1);
    const t = this.transcript(projectId, threadId);
    const since = t.events.slice(0, item.taskAt).findLastIndex((e) => taskFor(e, agent)) + 1;
    const prompt = workPrompt({ task: item.task, from: item.from, diff: item.diff, peer: peerBlock(t.events, agent, { from: since }), folder: branch ? cwd : '' });
    this.#begin(t, { key: item.key, projectId, threadId, agent, cwd, branch, overCapOnce: item.overCapOnce, task: item.task, taskAt: item.taskAt, prompt });
  }

  /** Once per thread: why a git folder gives the agents no branches of their own (a folder outside git is the expected way to take turns). */
  async #noticeNoBranch(projectId, threadId, folder) {
    const why = await this.git.whyNoBranch?.(folder);
    const text = NO_BRANCH[why];
    if (!text) return;
    const t = this.transcript(projectId, threadId);
    if (t.events.some((e) => e.meta?.type === 'work:notice' && e.meta.reason === why)) return;
    t.notice(text, { type: 'work:notice', reason: why });
  }

  /** A queued task that could not start: it leaves the queue with an error status, and the queue moves on. */
  #drop(item, reason) {
    const i = this.#queue.indexOf(item);
    if (i < 0) return;
    this.#queue.splice(i, 1);
    this.transcript(item.projectId, item.threadId).append(item.agent, '', { type: 'agent:status', status: 'error', reason: String(reason).slice(0, REASON_CAP) });
    this.#emitStatus(item.projectId, item.threadId);
    this.#pump();
  }

  #begin(t, fields) {
    const run = { ...fields, token: crypto.randomBytes(32).toString('base64url'), stopReason: null, handle: null, startAt: t.events.length };
    this.#runs.set(run.key, run);
    // in a tandem thread tasks can queue up mid-run: mark where this run starts and which task it answers (Grok's history reads it)
    if (membersOf(t.events[0]).length > 1) t.append(run.agent, '', { type: 'agent:start', taskAt: run.taskAt });
    run.done = this.#drive(run, t, { task: run.task, ...this.#session(t, run.agent) });
    this.#emitStatus(run.projectId, run.threadId);
    return run;
  }

  /**
   * Stop one member's run and clear its queued tasks, or, without `agent`, every member's. Pending
   * approvals are denied and process trees killed. False when there was nothing to stop.
   */
  async stop(projectId, threadId, agent) {
    const keys = agent ? [runKey(projectId, threadId, agent)] : this.#members(projectId, threadId).map((a) => runKey(projectId, threadId, a));
    const dropped = this.#queue.filter((q) => keys.includes(q.key));
    this.#queue = this.#queue.filter((q) => !keys.includes(q.key));
    const runs = keys.map((k) => this.#runs.get(k)).filter(Boolean);
    const t = dropped.length ? this.transcript(projectId, threadId) : null;
    for (const a of new Set(dropped.map((q) => q.agent))) {
      if (!this.#runs.has(runKey(projectId, threadId, a))) t.append(a, '', { type: 'agent:status', status: 'stopped', reason: 'you stopped it before it started' });
    }
    for (const run of runs) { run.stopReason ??= 'user'; this.approvals.denyAll(run.key, RUN_ENDED); }
    if (dropped.length) this.#emitStatus(projectId, threadId);
    await Promise.all(runs.map((r) => r.handle?.stop()));
    await Promise.all(runs.map((r) => r.done));
    return runs.length > 0 || dropped.length > 0;
  }

  #members(projectId, threadId) {
    return membersOf(this.transcript(projectId, threadId).events[0]);
  }

  /** The thread's members (404/400 when it is no work thread). */
  members(projectId, threadId) { return this.#members(projectId, threadId); }

  /** The project folder and `agent`'s branch in this thread; 400 for a non-member, 409 outside a git repo. */
  async #branchOf(projectId, threadId, agent) {
    if (!this.#members(projectId, threadId).includes(agent)) throw new WorkspaceError(400, `${agent} is not a member of this thread`);
    const { folder } = this.workspace.project(projectId);
    if (!(await this.git.gitRoot(folder))) throw new WorkspaceError(409, 'this project folder is not a git repository with a commit: agents work in it directly, so there is no branch to review or merge');
    return { folder, branch: await this.git.branchOf({ folder, projectId, threadId, agent }) };
  }

  /** What `agent` changed on its branch since it forked, for the user to review. */
  async diff(projectId, threadId, agent) {
    const { folder, branch } = await this.#branchOf(projectId, threadId, agent);
    try {
      return { ...(await this.git.diffOf({ folder, branch })), branch };
    } catch (err) {
      throw new WorkspaceError(409, `${memberLabel(agent)} has no work on its branch: nothing yet, or it was merged and cleaned up (${String(err.message).slice(0, 200)})`);
    }
  }

  /** Merge `agent`'s branch into the folder's checked-out branch; refused while it works or the folder is dirty; conflicts are left to the user. */
  async merge(projectId, threadId, agent) {
    const { folder, branch } = await this.#branchOf(projectId, threadId, agent);
    if (this.#runs.has(runKey(projectId, threadId, agent))) throw new WorkspaceError(409, `${memberLabel(agent)} is still working: merge when it is done`);
    const r = await this.git.mergeInto({ folder, branch });
    if (!r.ok) {
      const err = new WorkspaceError(409, r.reason);
      if (r.conflicts) err.detail = { conflicts: r.conflicts };
      throw err;
    }
    this.transcript(projectId, threadId).append('user', '', { type: 'work:merged', agent, branch, sha: r.sha });
    return { ok: true, sha: r.sha, branch, cleaned: await this.#cleanUp(projectId, threadId, agent, folder) };
  }

  /** After a merge the folder has the agent's work: drop its worktree (and the merged branch) unless it is about to work again. */
  async #cleanUp(projectId, threadId, agent, folder) {
    const key = runKey(projectId, threadId, agent);
    if (this.#runs.has(key) || this.#queue.some((q) => q.key === key) || this.#cleaning.has(key)) return false;
    const removal = this.git.removeWorktree({ folder, home: this.home, projectId, threadId, agent })
      .then((r) => r.removed, () => false) // a worktree that stays is reused by the next run
      .finally(() => this.#cleaning.delete(key));
    this.#cleaning.set(key, removal);
    return removal;
  }

  /** Stop every run (the app is closing). Resolves once every process tree is gone. */
  /** Whether any agent run is going or queued (an approval waits inside a run). */
  get live() { return this.#runs.size > 0 || this.#queue.length > 0; }

  async stopAll() {
    this.#closing = true; // before the snapshot, so a task sent while these stop can't slip past it
    for (const q of new Map(this.#queue.map((q) => [q.key, q])).values()) {
      if (!this.#runs.has(q.key)) this.transcript(q.projectId, q.threadId).append(q.agent, '', { type: 'agent:status', status: 'stopped', reason: APP_CLOSED });
    }
    this.#queue = [];
    const runs = [...this.#runs.values()];
    for (const run of runs) {
      run.stopReason = 'app';
      this.approvals.denyAll(run.key, APP_CLOSED);
    }
    await Promise.all(runs.map((r) => r.handle?.stop()));
    await Promise.all(runs.map((r) => r.done));
  }

  /** Resolves when the thread has no run and nothing queued (never rejects). */
  async whenIdle(projectId, threadId) {
    const mine = (k) => k.startsWith(`${keyOf(projectId, threadId)}/`);
    for (;;) {
      const live = [...this.#runs.values()].filter((r) => mine(r.key));
      if (live.length) { await Promise.all(live.map((r) => r.done)); continue; }
      if (!this.#queue.some((q) => mine(q.key))) return;
      await new Promise((r) => setTimeout(r, 10)); // a queued task is being started, or waits for its folder
    }
  }

  /** The thread's status: its busiest member's (waiting, running, queued), else the latest a run reported. */
  status(projectId, threadId) {
    const each = this.#members(projectId, threadId).map((a) => this.agentStatus(projectId, threadId, a));
    const busy = BUSY_FIRST.find((s) => each.includes(s));
    if (busy) return busy;
    return this.transcript(projectId, threadId).events.findLast((e) => e.meta?.type === 'agent:status')?.meta.status ?? 'idle';
  }

  /** One member's status: waiting, running, queued, else the latest its runs reported. */
  agentStatus(projectId, threadId, agent) {
    const key = runKey(projectId, threadId, agent);
    if (this.#runs.has(key)) return this.approvals.pending(key).length ? 'waiting' : 'running';
    if (this.#queue.some((q) => q.key === key)) return 'queued';
    return this.transcript(projectId, threadId).events.findLast((e) => e.author === agent && e.meta?.type === 'agent:status')?.meta.status ?? 'idle';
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
        let members;
        try { members = this.#members(project.id, th.id); } catch { continue; }
        for (const agent of members) {
          const row = this.#row(project, th, agent);
          if (row) rows.push(row);
        }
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

  #row(project, th, agent) {
    let t;
    try { t = this.transcript(project.id, th.id); } catch { return null; }
    const ev = t.events.filter((e, i) => i === 0 || e.author === agent || taskFor(e, agent)); // this member's part of the thread
    const from = ev.findLastIndex((e) => taskFor(e, agent));
    const since = from >= 0 ? ev.slice(from) : ev;
    const key = runKey(project.id, th.id, agent);
    const status = this.agentStatus(project.id, th.id, agent);
    const live = this.#runs.has(key);
    const pending = this.approvals.pending(key);
    let step = '';
    if (status === 'waiting') step = `approve ${pending[0].tool}`;
    else if (status === 'running') {
      const call = since.findLast((e) => e.meta?.type === 'tool:call');
      step = call ? stepText(call.meta.name, call.meta.input) : 'thinking';
    }
    const reason = live ? undefined : ev.findLast((e) => e.meta?.type === 'agent:status')?.meta.reason;
    return {
      project: project.id, projectName: project.name, thread: th.id, title: th.title, agent,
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

  /** The session `agent` continues here: its latest session:new, else the header's; resumed once a run of it got started. */
  #session(t, agent) {
    const header = t.events[0].meta;
    let sessionId = header.sessions?.[agent] ?? header.sessionId; let from = 0;
    t.events.forEach((e, i) => { if (e.author === agent && e.meta?.type === 'session:new') { sessionId = e.meta.sessionId; from = i; } });
    const resume = t.events.slice(from).some((e) => e.author === agent && e.meta?.type === 'agent:end' && e.meta.started);
    return { sessionId, resume };
  }

  /** At the cap, an agent is paused unless it is known to run on a plan: its latest run anywhere, else this thread's, else assume billed. */
  #overCap(t, agent) {
    if (!Number.isFinite(this.budget.maxUsd) || this.budget.spent < this.budget.maxUsd) return false;
    const known = this.#billed.get(agent) ?? t.events.findLast((e) => e.author === agent && e.meta?.type === 'agent:end' && typeof e.meta.billed === 'boolean')?.meta.billed;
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
      // The CLI may have saved the refused run's session before it was stopped: the next task starts a new one.
      if (out.authRefused) t.append(run.agent, '', { type: 'session:new', sessionId: crypto.randomUUID(), reason: 'the last run was refused at sign-in' });
    } catch (err) {
      out = { ...out, error: err.message };
    } finally {
      if (run.branch) await this.#commit(run, t);
      let next = null;
      try { next = await this.#nextHandoff(run, t, out); } catch { /* a diff that failed: no hand-off rather than a stuck run */ }
      this.#finish(run, t, out, next);
    }
  }

  /** How a run ended: idle, stopped, paused or error, with the reason. */
  #outcome(run, out) {
    const end = out.end;
    if (run.stopReason) return { status: 'stopped', reason: run.stopReason === 'app' ? APP_CLOSED : 'you stopped it' };
    if (out.paused) return { status: 'paused', reason: out.paused };
    if (out.error) return { status: 'error', reason: out.error };
    if (!end && out.exit && out.exit.code !== 0) return { status: 'error', reason: (out.exit.stderr || `the agent exited with code ${out.exit.code}`).slice(0, REASON_CAP) };
    if (end?.isError) return { status: 'error', reason: String(end.result || 'the task ended with an error').slice(0, REASON_CAP) };
    return { status: 'idle' };
  }

  /**
   * The hand-off a run that finished well asks for: the last line of its own last message, else the
   * thread's rule for its agent. Never from peer text or tool output. Carries the sender's diff in a worktree.
   */
  async #nextHandoff(run, t, out) {
    const members = membersOf(t.events[0]);
    if (members.length < 2 || this.#outcome(run, out).status !== 'idle') return null;
    const said = t.events.slice(run.startAt).findLast((e) => e.author === run.agent && e.meta?.type === 'agent:text');
    let next = said ? handoffIn(said.text, run.agent, members) : null;
    if (!next) {
      const rule = t.events.findLast((e) => e.meta?.type === 'handoff:rule' && e.meta.after === run.agent);
      if (!rule?.meta.to) return null;
      next = { to: rule.meta.to, request: rule.meta.request, auto: true };
    }
    let diff = ''; let diffError = null;
    if (run.branch) {
      try {
        diff = (await this.git.diffOf({ folder: this.workspace.project(run.projectId).folder, branch: run.branch, maxChars: DIFF_FOR_PEER })).diff.trim();
      } catch (err) {
        diffError = String(err.message).slice(0, REASON_CAP); // the teammate still gets the request, and the thread says why there's no diff
      }
    }
    return { from: run.agent, ...next, diff, ...(diffError ? { diffError } : {}) };
  }

  /** Queue a hand-off, unless the limits (or the teammate's lane, or the cap) say the user must decide first. */
  /** `skipGuard`: the user let the chain go on; `overCapOnce`: the user answered a pause at the cap, so this one runs past it. */
  #handOff(run, t, next, { skipGuard = false, overCapOnce = false } = {}) {
    if (this.#closing) return;
    const meta = { from: next.from, to: next.to, request: next.request, ...(next.auto ? { auto: true } : {}), ...(next.diffError ? { diffError: next.diffError } : {}) };
    let why = skipGuard ? null : handoffGuard(t.events);
    if (!why) { try { this.#lane(next.to); } catch (err) { why = err.message; } }
    const cap = !why && !overCapOnce && this.#overCap(t, next.to);
    if (cap) why = `the $${this.budget.maxUsd.toFixed(2)} spending cap is reached`;
    if (why) { t.append(next.from, '', { type: 'handoff:paused', ...meta, reason: why, ...(cap ? { cap: true } : {}) }); return; }
    t.append(next.from, next.request, { type: 'handoff', ...meta });
    this.#queue.push({ key: runKey(run.projectId, run.threadId, next.to), projectId: run.projectId, threadId: run.threadId, agent: next.to, task: next.request, from: next.from, diff: next.diff, taskAt: t.events.length - 1, overCapOnce });
  }

  /** The user's go-ahead for the thread's paused hand-off; it counts as the user speaking (the limits start over). */
  async continueHandoff(projectId, threadId) {
    if (this.#closing) throw new WorkspaceError(503, 'the app is closing: continue after it restarts');
    const t = this.transcript(projectId, threadId);
    const at = t.events.findLastIndex((e) => e.meta?.type === 'handoff:paused');
    const later = t.events.slice(at + 1).some((e) => ['task', 'handoff', 'handoff:continue'].includes(e.meta?.type));
    if (at < 0 || later) throw new WorkspaceError(409, 'there is no paused hand-off to continue');
    const { from, to, request, auto, cap } = t.events[at].meta;
    if (this.#runs.has(runKey(projectId, threadId, from))) throw new WorkspaceError(409, `${memberLabel(from)} is working again: wait for it`);
    t.append('user', '', { type: 'handoff:continue', from, to, request }); // before any wait, so a second press finds it answered
    const folder = this.workspace.project(projectId).folder;
    let diff = '';
    if (await this.git.gitRoot(folder)) {
      try { diff = (await this.git.diffOf({ folder, branch: await this.git.branchOf({ folder, projectId, threadId, agent: from }), maxChars: DIFF_FOR_PEER })).diff.trim(); } catch { /* no branch yet */ }
    }
    this.#handOff({ projectId, threadId }, t, { from, to, request, auto, diff }, { skipGuard: true, overCapOnce: cap === true }); // past the cap only when that was the pause
    await Promise.all(this.#pump());
    this.#emitStatus(projectId, threadId);
    return { status: this.status(projectId, threadId) };
  }

  /**
   * The thread's automatic hand-off for `after`: when it finishes (without handing off itself), `to`
   * gets `request`. `to: null` clears it.
   */
  setHandoffRule(projectId, threadId, { after, to = null, request = '' } = {}) {
    const t = this.transcript(projectId, threadId);
    const members = membersOf(t.events[0]);
    if (!members.includes(after)) throw new WorkspaceError(400, `pick who finishes from ${members.join(', ')}`);
    if (to !== null && (!members.includes(to) || to === after)) throw new WorkspaceError(400, 'hand off to another member of this thread');
    const ask = String(request ?? '').trim().slice(0, REQUEST_CAP) || `Review what ${memberLabel(after)} just did.`;
    t.append('user', '', { type: 'handoff:rule', after, to, ...(to ? { request: ask } : {}) });
    return { after, to, ...(to ? { request: ask } : {}) };
  }

  /** Commit what the run changed in its worktree, on its own branch. */
  async #commit(run, t) {
    try {
      const c = await this.git.commitAll(run.cwd, `${memberLabel(run.agent)}: ${oneLine(run.task, COMMIT_TITLE)}`);
      if (c.committed) t.append(run.agent, '', { type: 'work:commit', branch: run.branch, sha: c.sha, files: c.files });
    } catch (err) {
      t.append(run.agent, '', { type: 'work:commit', branch: run.branch, error: String(err.message).slice(0, REASON_CAP) });
    }
  }

  /** One process: stream its events into the thread. */
  async #once(run, t, { task, sessionId, resume }) {
    const capped = Number.isFinite(this.budget.maxUsd) && !run.overCapOnce; // "run this task anyway once" spends past the cap
    run.handle = this.#lane(run.agent).runTask({
      cwd: run.cwd, sessionId, resume, model: null, prompt: run.prompt ?? task,
      approve: { url: this.approveUrl, token: run.token }, // the Claude lane's bridge
      ask: (tool, input, toolUseId) => this.approve(run.key, { tool_name: tool, input, tool_use_id: toolUseId }), // lanes the hub runs tools for
      budget: { canSpend: () => !capped || !this.#overCap(t, run.agent), capped },
      history: historyFrom(t.events.slice(0, run.startAt), run.agent, { current: run.taskAt }), // everything before this run but its own task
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
      else if (e.type === 'auth:refused') { out.error = String(e.reason).slice(0, REASON_CAP); out.authRefused = true; }
      else if (e.type === 'exit') out.exit = e;
    }
    return out;
  }

  #finish(run, t, out, next = null) {
    this.approvals.denyAll(run.key, run.stopReason === 'app' ? APP_CLOSED : RUN_ENDED);
    this.#runs.delete(run.key); // the run's bridge token dies with it
    const end = out.end;
    t.append(run.agent, '', { type: 'agent:end', costUsd: end?.costUsd ?? 0, ...(end?.costUnknown ? { costUnknown: true } : {}), billed: end?.billed ?? run.billed ?? null, numTurns: end?.numTurns ?? 0, isError: Boolean(end?.isError), started: Boolean(out.started) });
    const { status, reason } = this.#outcome(run, out);
    const resend = status === 'paused' ? { task: run.task } : {}; // "Run anyway once" sends it again
    t.append(run.agent, '', { type: 'agent:status', status, ...(reason ? { reason } : {}), ...resend });
    if (next && status === 'idle' && !run.stopReason) this.#handOff(run, t, next);
    this.#emitStatus(run.projectId, run.threadId);
    this.#pump(); // the agent, or outside git the folder, is free for what waits
  }

  #emitStatus(projectId, threadId) {
    const agents = Object.fromEntries(this.#members(projectId, threadId).map((a) => [a, this.agentStatus(projectId, threadId, a)]));
    this.emit('status', { project: projectId, thread: threadId, status: this.status(projectId, threadId), agents });
  }
}
