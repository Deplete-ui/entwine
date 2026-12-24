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
import { WorkspaceError, membersOf, isDir, isWholeDrive } from '../workspace.mjs';
import { matchingRule, ruleFor, ruleLabel, WEBSITE } from './always-rules.mjs';
import { editedFile, isEdit, reachesOut, reviewCall } from './autopilot.mjs';
import { blockedNote, OUTSIDE_ENV } from './command.mjs';
import { isInside } from './confine.mjs';
import { Pace, CONTINUE } from './pace.mjs';
import { KEEP_RUNS, UndoStore } from './undo.mjs';
import { mentionsIn, peerBlock, workPrompt, memberLabel, handoffIn, handoffGuard } from './tandem.mjs';
import * as worktrees from './worktrees.mjs';
import { commandIn } from '../sandbox/claude-shell.mjs';
import { needsSignIn, startsRepo } from '../sandbox/policy.mjs';

const COMMANDS = new Set(['Bash', 'PowerShell']);
const SANDBOXED = new Set(['Bash', 'Monitor', 'PowerShell']); // the Claude Code tools that run a shell command
const SIGN_IN = 'it needs your sign-in, which commands in the sandbox can\'t use';
const NEW_REPO = 'it makes this folder a git repository, whose settings commands in the sandbox can\'t write';
const NEW_WEBSITE = 'a command wants to reach a website that isn\'t one of the usual package sites';
const WENT_AROUND = 'a command ran without entwine\'s sandbox, which is on for this project, so entwine stopped the run. Update entwine, or turn the sandbox off for this project';
const UNREAD = 'entwine could not tell which command this is, so it can not run it outside the sandbox. Nothing was run. Ask the user to run it';
/** A yes to a command outside covers what the card showed: the command, started in the project's folder. */
const awayText = (at, folder) => `This command runs outside the sandbox, so it has to start in the project folder, and this shell is in ${at}. Nothing was run. Run cd "${folder}" first; then this again, with the folder it needs in it (cd sub && …).`;
const RUNS_KEPT_MS = 7 * 86_400_000; // a crash leaves a run's folder behind
const TRIP_MS = 5000; // how long after a command's result its sandbox may still report in (one sent to the background answers at once)
const MIN_BUDGET = 0.01; // the least a lane is given when the cap is nearly reached
const wholeDriveText = (folder) => `This project is the whole drive ${folder}, so agents can read it but not edit files in it. Tell the user to click the pencil beside the project's name and pick a folder inside it.`;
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

const keyOf = (projectId, threadId) => `${projectId}/${threadId}`; // neither id can contain '/'
const runKey = (projectId, threadId, agent) => `${keyOf(projectId, threadId)}/${agent}`; // one run per member of a thread
/** Whether event `e` gives `agent` a task: a user task for it (or for everyone), or a teammate's hand-off to it. */
const taskFor = (e, agent) => (e.meta?.type === 'task' && (!Array.isArray(e.meta.to) || e.meta.to.includes(agent)))
  || (e.meta?.type === 'handoff' && e.meta.to === agent);
const oneLine = (s, n) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const subdirs = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)) : []);
/** Whether any agent has a worktree under <home>/worktrees/<project>/<thread>/<agent>. */
const hasWorktrees = (dir) => subdirs(dir).flatMap(subdirs).some((wt) => fs.existsSync(path.join(wt, '.git')));
const sameFolder = (a, b) => isInside(a, b) && isInside(b, a);
const samePlace = (a, b) => { try { return fs.realpathSync.native(a) === fs.realpathSync.native(b); } catch { return false; } };
/** Whether `command` names `host` itself, not a longer name that has it inside. */
const names = (command, host) => (command.match(/[a-z0-9.-]+/gi) ?? []).some((w) => w.toLowerCase() === host.toLowerCase());
/** A failed call whose command did run: Claude Code says so with its exit code. */
const ranAnyway = (text) => /^\s*Exit code \d+/.test(String(text));

/** The members a task in a thread of several is for. */
function targetsOf(task, to, members) {
  const mentioned = mentionsIn(task, members);
  const targets = to ?? (mentioned.length ? mentioned : members);
  if (Array.isArray(targets) && targets.length && targets.every((a) => members.includes(a)) && new Set(targets).size === targets.length) return targets;
  throw new WorkspaceError(400, `send a task to members of this thread: ${members.join(', ')}`);
}

export class AgentManager extends EventEmitter {
  #runs = new Map(); // runKey (project/thread/agent) -> run
  #queue = []; // tasks waiting for their agent (one run per member at a time) or, outside git, for the folder
  #cleaning = new Map(); // runKey -> a worktree removal in progress: that agent's next run waits for it
  #closing = false; // set by stopAll: the app is quitting, so no new run may start
  #transcripts = new Map(); // threadKey -> Transcript (this manager is the only writer)
  #billed = new Map(); // agent -> whether its latest run was billed (an API key) or on a plan

  /** `lanes`: the agent registry (lanes.mjs). Without one, `runTask` runs every thread's agent. */
  constructor({ workspace, budget, approvals = new Approvals(), runTask = runAgentTask, lanes = null, approveUrl, home = workspace?.home, git = worktrees, sandbox = null }) {
    super();
    Object.assign(this, { workspace, budget, approvals, runTask, lanes, approveUrl, home, git, sandbox });
    for (const d of subdirs(path.join(home ?? '', 'runs'))) { // never one another entwine may be using
      try { if (Date.now() - fs.statSync(d).mtimeMs > RUNS_KEPT_MS) fs.rmSync(d, { recursive: true, force: true }); } catch { /* gone, or in use */ }
    }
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
   * Give the thread a task: for its one agent, or for the members it names (`to`, else its
   * @mentions, else everyone). It starts at once, or waits behind that agent's own run and, where
   * agents share the project folder, behind whoever works there. A billed agent over the spending
   * cap is paused instead, unless `overCapOnce`.
   */
  async send(projectId, threadId, text, { overCapOnce = false, to } = {}) {
    const task = String(text ?? '').trim();
    if (!task) throw new WorkspaceError(400, 'a task needs some text');
    if (this.#closing) throw new WorkspaceError(503, 'the app is closing: send the task again after it restarts');
    const t = this.transcript(projectId, threadId);
    const members = membersOf(t.events[0]);
    const solo = members.length === 1;
    const targets = solo ? members : targetsOf(task, to, members);
    const project = this.workspace.project(projectId);
    if (!isDir(project.folder)) throw new WorkspaceError(409, `this project's folder is missing (${project.folder})`);
    for (const a of targets) this.#lane(a);
    const capped = new Set(overCapOnce ? [] : targets.filter((a) => this.#overCap(t, a)));
    const paused = (agent) => t.append(agent, '', { type: 'agent:status', status: 'paused', reason: `the $${this.budget.maxUsd.toFixed(2)} spending cap is reached: raise the cap, or run this task anyway once`, task, ...(solo ? {} : { to: [agent] }) });
    if (solo && capped.size) { // not in the thread yet: it stays in the message box for "Run anyway once"
      paused(targets[0]);
      this.#emitStatus(projectId, threadId);
      return { status: 'paused' };
    }
    t.append('user', task, { type: 'task', ...(solo ? {} : { to: targets }) });
    const taskAt = t.events.length - 1;
    for (const agent of targets) {
      if (capped.has(agent)) paused(agent);
      else this.#queue.push({ key: runKey(projectId, threadId, agent), projectId, threadId, agent, task, taskAt, overCapOnce, solo });
    }
    await Promise.all(this.#pump()); // so the answer says what is running, not what is still being set up
    this.#emitStatus(projectId, threadId);
    return { status: this.status(projectId, threadId), ...(solo ? {} : { to: targets }) };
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

  /** Where a queued task runs (a lone agent in the folder; in a git repo each of several in its own worktree; the folder once it is free), then run it. */
  async #start(item) {
    const { projectId, threadId, agent } = item;
    await this.#cleaning.get(item.key); // never reuse a worktree that is being removed
    const project = this.workspace.project(projectId);
    let cwd = project.folder; let branch = null;
    if (item.solo) { /* works in the folder itself, on the branch the user has open */ } else if (await this.git.gitRoot(project.folder)) ({ cwd, branch } = await this.git.ensureWorktree({ folder: project.folder, home: this.home, projectId, threadId, agent }));
    else await this.#noticeNoBranch(projectId, threadId, project.folder);
    item.starting = false;
    if (!this.#queue.includes(item) || this.#closing) return; // stopped while its folder was being made
    if (!branch && [...this.#runs.values()].some((r) => sameFolder(r.cwd, cwd))) return; // waits for the folder: a run ending pumps again
    this.#queue.splice(this.#queue.indexOf(item), 1);
    const t = this.transcript(projectId, threadId);
    const next = { key: item.key, projectId, threadId, agent, cwd, branch, overCapOnce: item.overCapOnce, task: item.task, taskAt: item.taskAt };
    if (item.solo) { this.#begin(t, { ...next, prompt: item.task }); return; }
    const since = t.events.slice(0, item.taskAt).findLastIndex((e) => taskFor(e, agent)) + 1;
    const prompt = workPrompt({ task: item.task, from: item.from, diff: item.diff, peer: peerBlock(t.events, agent, { from: since }), folder: branch ? cwd : '' });
    this.#begin(t, { ...next, prompt });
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
    const run = { ...fields, id: crypto.randomUUID(), pace: new Pace(), moved: false, ranCommand: false, box: null, outside: [], allowed: [], started: [], token: crypto.randomBytes(32).toString('base64url'), stopReason: null, handle: null, startAt: t.events.length };
    run.stopped = new Promise((r) => { run.endWait = r; }); // Stop while its sandbox is still being made ready
    this.#runs.set(run.key, run);
    // a task that waited has other events after it: mark where this run starts and which task it answers (Grok's history reads it)
    if (membersOf(t.events[0]).length > 1 || run.taskAt !== t.events.length - 1) t.append(run.agent, '', { type: 'agent:start', taskAt: run.taskAt });
    const undone = this.#undoneNote(t, run.agent);
    if (undone) run.prompt = `${undone}\n\n${run.prompt ?? run.task}`;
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
    for (const run of runs) { run.stopReason ??= 'user'; run.endWait(); this.approvals.denyAll(run.key, RUN_ENDED); }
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

  /** Whether any agent run is going or queued (an approval waits inside a run). */
  get live() { return this.#runs.size > 0 || this.#queue.length > 0; }

  /** Stop every run (the app is closing). Resolves once every process tree is gone. */
  async stopAll() {
    this.#closing = true; // before the snapshot, so a task sent while these stop can't slip past it
    for (const q of new Map(this.#queue.map((q) => [q.key, q])).values()) {
      if (!this.#runs.has(q.key)) this.transcript(q.projectId, q.threadId).append(q.agent, '', { type: 'agent:status', status: 'stopped', reason: APP_CLOSED });
    }
    this.#queue = [];
    const runs = [...this.#runs.values()];
    for (const run of runs) {
      run.stopReason = 'app';
      run.endWait();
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
      return [{ id: i.id, project: run.projectId, thread: run.threadId, agent: run.agent, tool: i.tool, input: i.input, ...(i.why ? { why: i.why } : {}), ...(i.outside ? { outside: true } : {}), cwd: run.cwd, ts: i.ts, always: alwaysLabel !== null, alwaysLabel }];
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
    const rule = run && !item.outside ? ruleFor(item.tool, item.input, run.cwd) : null;
    if (!rule) return false;
    this.transcript(run.projectId, run.threadId).append(run.agent, '', { type: 'approval:rule', ...rule });
    return this.approvals.answer(id, 'allow');
  }

  /**
   * Point a project at another folder. Refused while an agent works there, or while a worktree holds
   * work that belongs to the old folder's repo. "Always" answers were about the old folder, so they are forgotten.
   */
  setFolder(projectId, folder) {
    if ([...this.#runs.values(), ...this.#queue].some((r) => r.projectId === projectId)) throw new WorkspaceError(409, 'an agent is working in this project: stop it or wait, then change the folder');
    this.workspace.project(projectId); // a bad or unknown id stops here, before it is used in a path
    if (hasWorktrees(path.join(this.workspace.home, 'worktrees', projectId))) {
      throw new WorkspaceError(409, 'agents have branches in the current folder, so this project has to stay there. Merge their work first, or add a new project for the other folder.');
    }
    const project = this.workspace.setFolder(projectId, folder);
    for (const { id, kind } of this.workspace.listThreads(projectId, { limit: Infinity })) {
      if (kind === 'work' && this.transcript(projectId, id).events.some((e) => e.meta?.type === 'approval:rule')) this.clearRules(projectId, id);
    }
    return project;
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
    const { folder, ask: asksAlways } = this.workspace.project(run.projectId);
    const drive = isWholeDrive(folder);
    if (drive && isEdit(tool)) {
      t.append(run.agent, '', { type: 'approval:blocked', tool, path: editedFile(tool, input) ?? null, why: wholeDriveText(folder) });
      return { behavior: 'deny', message: wholeDriveText(folder) };
    }
    const out = this.#whyOutside(run, tool, input); const outside = out !== null;
    const rule = outside ? undefined : matchingRule(t.events, tool, input, run.cwd); // what a script does can change: outside, every run asks
    if (rule) {
      t.append(run.agent, '', { type: 'approval:auto', tool, input, rule }); // allowed by a rule, still in the thread
      return { behavior: 'allow', updatedInput: input };
    }
    const toolUseId = body?.tool_use_id ?? null;
    const why = asksAlways ? null : this.#whyAsk(run, tool, input, drive) ?? (outside ? out || 'it runs outside the sandbox' : null);
    if (why === null && !asksAlways) {
      if (isEdit(tool)) this.#theirs(run, tool, input);
      t.append(run.agent, '', { type: 'approval:auto', auto: true, tool, toolUseId }); // the call itself is already in the thread
      return { behavior: 'allow', updatedInput: input };
    }
    const { id, decision } = this.approvals.request({ agentKey, tool, input, toolUseId, outside, ...(why ? { why } : {}) });
    const where = { project: run.projectId, thread: run.threadId, agent: run.agent };
    t.append(run.agent, '', { type: 'approval:request', approvalId: id, tool, input, ...(why ? { why } : {}), ...(outside ? { outside } : {}) });
    const alwaysLabel = outside ? null : ruleLabel(ruleFor(tool, input, run.cwd));
    this.emit('approval', { state: 'pending', id, ...where, tool, input, ...(why ? { why } : {}), ...(outside ? { outside } : {}), cwd: run.cwd, always: alwaysLabel !== null, alwaysLabel });
    this.#emitStatus(run.projectId, run.threadId);
    const onAbort = () => this.approvals.cancel(id, RUN_ENDED);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const d = await decision;
    signal?.removeEventListener('abort', onAbort);
    if (d.behavior === 'allow' && isEdit(tool)) this.#theirs(run, tool, input);
    if (d.behavior === 'allow') { try { this.#keepCopy(run, tool, input); } catch { /* the user allowed it: it just can't be undone */ } }
    if (d.behavior === 'allow' && typeof input.command === 'string' && tool !== WEBSITE) {
      run.allowed.push(input.command);
      if (outside) run.outside.push(input.command);
    }
    t.append(run.agent, '', { type: 'approval:answer', approvalId: id, behavior: d.behavior, ...(d.behavior === 'deny' && d.message !== 'The user denied this in the hub.' ? { message: d.message } : {}) });
    this.emit('approval', { state: 'answered', id, ...where, behavior: d.behavior });
    this.#emitStatus(run.projectId, run.threadId);
    return d;
  }

  /** Auto: null when this call may run by itself, else why it has to ask. An edit only goes by itself once its old contents are safe. */
  #whyAsk(run, tool, input, drive) {
    if (tool === WEBSITE) return NEW_WEBSITE;
    if (drive && COMMANDS.has(tool)) return 'this project is a whole drive, so every command asks';
    const why = reviewCall({ tool, input, cwd: run.cwd, shell: run.shell, moved: run.moved });
    if (why) return why;
    try { this.#keepCopy(run, tool, input); return null; } catch (err) { return `it can't be undone: ${err.message}`; }
  }

  // --- the sandbox (src/sandbox/): Grok's commands are started here, Claude Code's by its wrapper, which asks over HTTP

  /** Why this command can't do its work in the sandbox, so it asks and runs outside ('' where the review of the command says why), or null when it can. */
  #whyOutside(run, tool, input) {
    if (!run.box || !SANDBOXED.has(tool) || typeof input.command !== 'string') return null;
    const shell = tool === 'PowerShell' ? 'powershell' : run.shell;
    if (needsSignIn(input.command, shell)) return SIGN_IN;
    if (startsRepo(input.command, shell) && !fs.existsSync(path.join(run.cwd, '.git'))) return NEW_REPO;
    return reachesOut({ command: input.command, cwd: run.cwd, shell, moved: run.moved }) ? '' : null;
  }

  /** What a lane needs to run its commands in the project's sandbox; null where that is off. Throws when it is on and can't run. */
  async #sandboxFor(run) {
    const project = this.workspace.project(run.projectId);
    if (!project.sandbox) return null;
    if (!this.sandbox) throw new Error('This project\'s sandbox is on, but it comes with the desktop app. Nothing was run.');
    run.box = await this.sandbox.forRun({ cwd: run.cwd, folder: project.folder, at: project.sandboxAt, project: run.projectId, agent: run.agent, onFound: (blocked) => this.#noteBlocked(run, blocked) });
    return {
      claude: (opts) => run.box.claude(opts),
      /** For one command: `{ start }`, or null when the user allowed it outside. */
      next: async (command) => {
        if (this.#takeOutside(run, command)) return null;
        const box = await run.box.next();
        return { start: (how) => {
          const s = box.start({ ...how, ask: async (host) => (await this.#askWebsite(run, how.command, host)).behavior === 'allow' });
          s.result.then((r) => this.#noteBlocked(run, r.blocked));
          return s;
        } };
      },
    };
  }

  /** One allowed run of `command` outside the sandbox, used up. */
  #takeOutside(run, command) {
    const i = run.outside.indexOf(command);
    if (i >= 0) run.outside.splice(i, 1);
    return i >= 0;
  }

  #askWebsite(run, command, host, opts) {
    if (run.allowed.some((c) => c === command && names(c, host))) return { behavior: 'allow' }; // the user read this command, address and all
    return this.approve(run.key, { tool_name: WEBSITE, input: { host, command } }, opts);
  }

  #noteBlocked(run, blocked) {
    if (blocked?.length) this.transcript(run.projectId, run.threadId).append(run.agent, '', { type: 'sandbox:blocked', blocked });
  }

  /** Claude Code is about to run a command, in the process `pid`, from the folder `at`: in the sandbox (`{ policy, env }`), outside it (the user allowed that), or not at all (`{ deny }`). */
  async sandboxStart(agentKey, { script, pid, cwd: at } = {}, opts) {
    const run = this.#runs.get(agentKey);
    if (!run?.box) return { deny: RUN_ENDED };
    const command = commandIn(String(script ?? ''));
    run.started.push(command);
    if (command === null && run.outside.length) return { deny: UNREAD }; // what the user allowed outside must not quietly run inside
    const allowed = command !== null && this.#takeOutside(run, command);
    if (!allowed && (command === null || this.#whyOutside(run, 'Bash', { command }) === null)) return this.#inside(run, pid);
    if (typeof at === 'string' && !samePlace(at, run.cwd)) return { deny: awayText(at, run.cwd) };
    if (allowed) return { outside: true, env: OUTSIDE_ENV };
    const d = await this.approve(agentKey, { tool_name: 'Bash', input: { command } }, opts); // the user's own Claude settings allow it, so it hasn't asked yet
    return d.behavior === 'allow' && this.#takeOutside(run, command) ? { outside: true, env: OUTSIDE_ENV } : { deny: d.message ?? RUN_ENDED };
  }

  async #inside(run, pid) {
    try {
      const { policy, env } = await run.box.next();
      if (Number.isInteger(pid)) run.box.watch.during(pid, policy);
      return { policy, env };
    } catch (err) { return { deny: `entwine: the sandbox could not start, so this command did not run (${err.message})` }; }
  }

  async sandboxHost(agentKey, { script, host } = {}, opts) {
    const run = this.#runs.get(agentKey);
    if (!run?.box || typeof host !== 'string') return { behavior: 'deny' };
    const { behavior } = await this.#askWebsite(run, commandIn(String(script ?? '')) ?? '', host, opts);
    return { behavior };
  }

  sandboxDone(agentKey, { pid } = {}) {
    const run = this.#runs.get(agentKey);
    const list = run?.box?.watch.release(pid) ?? [];
    if (!run?.box || !list.length) return {};
    this.#noteBlocked(run, list);
    return { note: blockedNote(list) };
  }

  /** Claude Code said a command ran: its wrapper must have reported in, or the sandbox was gone around and the run stops. */
  async #checkBoxed(run, command, out) {
    const reported = () => { // its own report, or one entwine couldn't read the command of
      const i = [command, null].map((c) => run.started.indexOf(c)).find((n) => n >= 0) ?? -1;
      if (i >= 0) run.started.splice(i, 1);
      return i >= 0;
    };
    const until = Date.now() + TRIP_MS;
    let ok = reported();
    while (!ok && Date.now() < until) { await new Promise((r) => { setTimeout(r, 100); }); ok = reported(); }
    if (ok || out.error) return;
    out.error = WENT_AROUND;
    this.approvals.denyAll(run.key, RUN_ENDED);
    run.handle.stop()?.catch?.(() => {});
  }

  /** An edit the user allowed, or that needs no asking: the file isn't one a command made. */
  #theirs(run, tool, input) {
    const file = editedFile(tool, input);
    if (typeof file === 'string') run.box?.watch.forget(path.resolve(run.cwd, file));
  }

  #undoStore(projectId, threadId) {
    return new UndoStore({ dir: path.join(this.home, 'undo', projectId, threadId) });
  }

  /** Keep the old contents of a file about to be edited. In a worktree git already does. */
  #keepCopy(run, tool, input) {
    const file = editedFile(tool, input);
    if (run.branch || typeof file !== 'string' || !file.trim()) return;
    this.#undoStore(run.projectId, run.threadId).save(run.id, path.resolve(run.cwd, file));
  }

  /**
   * The Claude lane's hook: an edit is about to happen, maybe one the user's own Claude settings allow.
   * Deny it on a whole drive, send it to approve() when entwine would ask about it, else keep a copy.
   */
  beforeEdit(agentKey, body) {
    const run = this.#runs.get(agentKey);
    if (!run) return { behavior: 'deny', message: RUN_ENDED };
    const { folder, ask: asksAlways } = this.workspace.project(run.projectId);
    if (isWholeDrive(folder)) return { behavior: 'deny', message: wholeDriveText(folder) };
    const file = [body?.input?.file_path, body?.input?.notebook_path].find((f) => typeof f === 'string' && path.isAbsolute(f));
    const why = asksAlways ? 'every edit asks in this project' : this.#whyAsk(run, 'Write', { file_path: file }, false);
    if (why) return { behavior: 'ask', message: why };
    this.#theirs(run, 'Write', { file_path: file });
    return { behavior: 'allow' };
  }

  /** Put back the files a finished run changed in the project folder. */
  undo(projectId, threadId, runId) {
    const t = this.transcript(projectId, threadId);
    const ready = t.events.find((e) => e.meta?.type === 'undo:ready' && e.meta.run === runId);
    if (!ready) throw new WorkspaceError(404, 'there is nothing to undo for that run');
    if (t.events.some((e) => e.meta?.type === 'undo:done' && e.meta.run === runId)) throw new WorkspaceError(409, 'that run was already undone');
    const { folder } = this.workspace.project(projectId);
    if ([...this.#runs.values()].some((r) => sameFolder(r.cwd, folder))) throw new WorkspaceError(409, 'an agent is working in this folder: stop it or wait, then undo');
    const store = this.#undoStore(projectId, threadId);
    if (!store.files(runId).length) throw new WorkspaceError(410, `entwine no longer has its copies of that run's files (it keeps the last ${KEEP_RUNS} runs of a thread)`);
    const result = store.undo(runId);
    t.append('user', '', { type: 'undo:done', run: runId, agent: ready.author, ...result });
    return result;
  }

  /** Told to the agent with its next task: what the user undid since it last ran. Its own memory says those edits are there. */
  #undoneNote(t, agent) {
    const since = t.events.findLastIndex((e) => e.author === agent && e.meta?.type === 'agent:end');
    const files = t.events.slice(since + 1).filter((e) => e.meta?.type === 'undo:done' && e.meta.agent === agent).flatMap((e) => [...e.meta.restored, ...e.meta.removed]);
    return files.length ? `Note from entwine: the user undid your earlier changes to ${[...new Set(files)].join(', ')}. Those files are back as they were before.` : '';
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
    const { reason, kind } = (live ? null : ev.findLast((e) => e.meta?.type === 'agent:status')?.meta) ?? {};
    return {
      project: project.id, projectName: project.name, thread: th.id, title: th.title, agent,
      status, ...(reason ? { reason } : {}), ...(kind ? { kind } : {}), step,
      files: [...new Set(since.filter((e) => e.meta?.type === 'file:change').map((e) => e.meta.path))],
      costUsd: ev.reduce((sum, e) => sum + (e.meta?.type === 'agent:end' ? Number(e.meta.costUsd) || 0 : 0), 0),
      costUnknown: ev.some((e) => e.meta?.type === 'agent:end' && e.meta.costUnknown === true), // xAI gave no price or no usage for a call
      billed: ev.findLast((e) => e.meta?.type === 'agent:end' && typeof e.meta.billed === 'boolean')?.meta.billed ?? null, // false: a plan, not money
      pending: pending.length, mtime: th.mtime,
    };
  }

  /** The session `agent` continues here: its latest session:new, else the header's; resumed once a run of it got started. One on a plan holds nothing of the runs on a key after it: a new one is told them. */
  #session(t, agent) {
    const header = t.events[0].meta;
    let sessionId = header.sessions?.[agent] ?? header.sessionId; let from = 0;
    t.events.forEach((e, i) => { if (e.author === agent && e.meta?.type === 'session:new') { sessionId = e.meta.sessionId; from = i; } });
    const last = t.events.slice(from).findLast((e) => e.author === agent && e.meta?.type === 'agent:end' && e.meta.started);
    const resume = Boolean(last) && !(this.lanes?.get(agent)?.billed === false && last.meta.billed !== false);
    return { sessionId, resume };
  }

  /** At the cap, an agent is paused unless it is known to run on a plan: its lane says so, else its latest run anywhere, else this thread's, else assume billed. */
  #overCap(t, agent, now = this.lanes?.get(agent)?.billed) {
    if (!Number.isFinite(this.budget.maxUsd) || this.budget.spent < this.budget.maxUsd) return false;
    const known = now ?? this.#billed.get(agent) ?? t.events.findLast((e) => e.author === agent && e.meta?.type === 'agent:end' && typeof e.meta.billed === 'boolean')?.meta.billed;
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
      this.#noteBlocked(run, run.box?.watch.close()); // before what it left is committed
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

  /**
   * Queue a hand-off, unless the limits (or the teammate's lane, or the cap) say the user must decide first.
   * `skipGuard`: the user let the chain go on; `overCapOnce`: the user answered a pause at the cap, so this one runs past it.
   */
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
    const undo = this.#undoStore(run.projectId, run.threadId);
    const sandbox = await Promise.race([this.#sandboxFor(run), run.stopped]);
    if (run.stopReason) return { started: false, end: null, exit: null };
    const lane = this.#lane(run.agent);
    run.shell = lane.shell; // as it starts: a sign-in meanwhile may give the next run another
    const { billed } = lane;
    const checks = []; // Claude Code runs its own commands: each must have gone through the sandbox
    run.handle = lane.runTask({
      cwd: run.cwd, runs: path.join(this.home, 'runs'), ...(sandbox ? { sandbox } : {}), sessionId, resume, model: null, prompt: run.prompt ?? task,
      approve: { url: this.approveUrl, token: run.token }, // the Claude lane's bridge
      ask: (tool, input, toolUseId) => this.approve(run.key, { tool_name: tool, input, tool_use_id: toolUseId }), // lanes the hub runs tools for
      budget: { canSpend: () => !capped || !this.#overCap(t, run.agent, run.billed ?? billed), capped, maxUsd: capped && this.#billed.get(run.agent) !== false ? this.#share(run) : null },
      history: historyFrom(t.events.slice(0, run.startAt), run.agent, { current: run.taskAt }), // everything before this run but its own task
    });
    if (run.stopReason) run.handle.stop();
    const out = { started: false, resumeFailed: false, reason: '', end: null, exit: null };
    const calls = new Map();
    for await (const e of run.handle.events) {
      if (e.type === 'init') { out.started = true; run.billed = e.billed; this.#billed.set(run.agent, e.billed); }
      else if (e.type === 'session') t.append(run.agent, '', { type: 'session:new', sessionId: e.sessionId, ...(e.lost ? { reason: e.lost } : { first: true }) }); // the agent names its sessions itself
      else if (e.type === 'text') t.append(run.agent, e.text, { type: 'agent:text' });
      else if (e.type === 'tool:call') {
        calls.set(e.toolUseId, e);
        t.append(run.agent, '', { type: 'tool:call', toolUseId: e.toolUseId, name: e.name, input: e.input });
      } else if (e.type === 'tool:result') {
        t.append(run.agent, e.text, { type: 'tool:result', toolUseId: e.toolUseId, isError: e.isError });
        const call = calls.get(e.toolUseId);
        const file = call?.input?.file_path ?? call?.input?.notebook_path;
        const changed = Boolean(!e.isError && isEdit(call?.name) && file);
        if (changed) {
          t.append(run.agent, '', { type: 'file:change', path: file, tool: call.name });
          undo.seal(run.id, path.resolve(run.cwd, file));
        }
        if (COMMANDS.has(call?.name)) run.ranCommand = true;
        if (sandbox && lane.keepsFolder && SANDBOXED.has(call?.name) && (!e.isError || ranAnyway(e.text))) checks.push(this.#checkBoxed(run, call.input?.command, out));
        if (COMMANDS.has(call?.name) && this.lanes?.get(run.agent)?.keepsFolder && /\b(cd|chdir|pushd|popd|Set-Location|sl)\b/i.test(String(call.input?.command))) run.moved = true;
        const circling = run.pace.step({ name: call?.name ?? '', input: call?.input, text: e.text, changed });
        if (circling && !out.paused && !run.stopReason) {
          out.paused = circling; out.pauseKind = 'check';
          this.approvals.denyAll(run.key, RUN_ENDED);
          run.handle.stop()?.catch?.(() => {}); // not awaited: its last events are still to be read here
        }
      } else if (e.type === 'hook') t.append(run.agent, '', { type: 'hook', name: e.name, event: e.event, outcome: e.outcome });
      else if (e.type === 'cost') this.budget.record(run.agent, { costUsd: e.costUsd, billed: e.billed }); // as it is spent, so the cap sees it mid-run
      else if (e.type === 'paused') { out.paused ??= String(e.reason ?? 'paused').slice(0, REASON_CAP); out.pauseKind ??= e.kind; }
      else if (e.type === 'turn:end') {
        out.end = e;
        if (!e.recorded) this.budget.record(run.agent, { costUsd: e.costUsd, billed: e.billed });
      } else if (e.type === 'resume:failed') { out.resumeFailed = true; out.reason = e.stderr; }
      else if (e.type === 'auth:refused') { out.error = String(e.reason).slice(0, REASON_CAP); out.authRefused = true; }
      else if (e.type === 'exit') out.exit = e;
    }
    await Promise.all(checks);
    return out;
  }

  /** The run is over: the files it changed in the project folder that can be put back. */
  #changedFiles(run) {
    try {
      const store = this.#undoStore(run.projectId, run.threadId);
      // what changed after an edit landed was the run's own command (a formatter, a build) if it ran any, else the user
      store.sealAll(run.id, { onlyOpen: !run.ranCommand });
      return store.files(run.id);
    } catch { return []; }
  }

  /** What is left of the cap, for a lane that takes its limit when it starts; shared equally with the others like it now running. */
  #share(run) {
    const others = [...this.#runs.values()].filter((r) => r !== run && this.lanes?.get(r.agent)?.capsAtStart).length;
    return Math.max(MIN_BUDGET, Math.round(((this.budget.maxUsd - this.budget.spent) / (others + 1)) * 100) / 100);
  }

  #finish(run, t, out, next = null) {
    this.approvals.denyAll(run.key, run.stopReason === 'app' ? APP_CLOSED : RUN_ENDED);
    this.#runs.delete(run.key); // the run's bridge token dies with it
    const end = out.end;
    const files = this.#changedFiles(run);
    if (files.length) t.append(run.agent, '', { type: 'undo:ready', run: run.id, files });
    t.append(run.agent, '', { type: 'agent:end', costUsd: end?.costUsd ?? 0, ...(end?.costUnknown ? { costUnknown: true } : {}), billed: end?.billed ?? run.billed ?? null, numTurns: end?.numTurns ?? 0, isError: Boolean(end?.isError), started: Boolean(out.started) });
    const { status, reason } = this.#outcome(run, out);
    const tandem = membersOf(t.events[0]).length > 1 ? { to: [run.agent] } : {};
    // at the cap "Run anyway once" sends the task again; a run stopped for going in circles is told to go on
    const resend = status !== 'paused' ? {} : out.pauseKind === 'check' ? { task: CONTINUE, kind: 'check', ...tandem } : { task: run.task, ...tandem };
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
