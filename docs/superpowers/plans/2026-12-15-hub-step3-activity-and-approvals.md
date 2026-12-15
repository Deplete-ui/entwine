# Hub step 3: Activity view and approvals queue — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One Activity screen across all projects: every work thread's agent with its status, current
step, files changed and cost, a Stop button per agent, and one queue of every approval waiting on the
user, answerable right there, including "Always in this thread" for read tools and exact commands.

**Architecture:** The AgentManager already owns every work thread's file and the live runs. It gains
two read models, `activity()` (rows) and `pendingApprovals()` (queue items with their thread), and
per-thread allow rules stored as thread events, so they survive restarts and stay visible. The engine
and server expose them; the UI adds an Activity view drawn by a pure module (`ui/activity.js`)
that Node tests can import, like `ui/cards.js`.

**Tech Stack:** Node 20+ ESM, `node:test`, no runtime deps; plain DOM UI under the strict CSP.

**Spec:** `duet/docs/superpowers/specs/2026-12-14-agent-hub-design.md`, section 5.6 (and 5.7, 9a).

## Global Constraints

- No runtime npm dependencies; no inline `style=` or inline script (CSP `style-src 'self'`, `script-src 'self'`).
- Everything model- or user-written is escaped before markup is built.
- Anti-goal: an agent changes files or runs a command without the user being able to see it in the hub.
  An auto-allowed call (an "always" rule) is still written to its thread as an event.
- "Always in this thread" is offered for read tools and for specific commands, never for all writes (spec 5.6).
- Status per agent: running, waiting (for approval), idle, stopped, error, plus paused (the cap, step 2).
- The total cost uses today's budget and spending cap.
- No hard-coded claude/grok pairs in new code: rows carry the thread's `agent` id.

## Review Focus

1. Many work threads (dozens per project): Activity must stay fast; it lists at most 50 threads, live ones first, then newest.
2. An approval answered in the thread view while the Activity view is open (or the reverse): both update, and a second click on a stale card shows the 404 message, not a crash.
3. "Always" for `Bash`: only the exact same command string is auto-allowed later; `npm test && rm -rf x` never rides on a rule for `npm test`.
4. Stop from Activity on a run that just ended: `{stopped:false}`, no error.
5. A project whose folder vanished, or a thread file with torn lines, still lists (status from events) and doesn't break the view.

---

### Task 1: Activity rows and the approvals queue in the manager

**Files:**
- Modify: `duet/src/agents/manager.mjs`
- Test: `duet/test/manager.test.mjs`

**Interfaces:**
- Produces:
  - `AgentManager#activity({ limit = 50 } = {}) → Row[]`, where
    `Row = { project, projectName, thread, title, agent, status, reason?, step, files: string[], costUsd, pending, mtime }`.
    - `step`: running → `"<Name> <summary>"` of the last `tool:call` since the latest `task` (summary = first string among command/file_path/pattern/path, one line, 140 chars), or `"thinking"`; waiting → `"approve <tool>"` of the oldest pending; else `""`.
    - `files`: unique `file:change` paths since the latest `task` event, in order.
    - `costUsd`: sum of `agent:end.costUsd` in the thread.
    - Order: waiting, then running, then by `mtime` descending. Threads of every project from `workspace.listProjects()`, via `workspace.listThreads(id)` filtered to `kind === 'work'`.
  - `AgentManager#pendingApprovals() → Item[]`, `Item = { id, project, thread, agent, tool, input, cwd, ts, always: boolean }` (oldest first; `always` = `ruleFor(tool, input) !== null`, see Task 2; Task 1 ships it as `false`).

- [ ] **Step 1: Write the failing tests** in `test/manager.test.mjs`:
  - `'agents: activity lists work threads across projects, waiting first, with step, files and cost'` — two projects, three work threads: one held waiting on an approval (step `'approve Write'`, `pending: 1`), one running whose last `tool:call` is Bash `npm test` (step `'Bash npm test'`), one idle with two `file:change` events for the same path plus one other (`files.length === 2`) and `agent:end` costs 0.25 + 0.5 (`costUsd === 0.75`). Assert order `[waiting, running, idle]`, `projectName`, `title`.
  - `'agents: activity caps the list and still shows live runs'` — 55 idle threads + 1 running: `activity().length === 50` and the running one is first.
  - `'agents: pendingApprovals carries each request with its thread and folder'` — one held request: the item has `project`, `thread`, `agent`, `tool`, `input`, and `cwd` equal to the project folder.
- [ ] **Step 2: Run** `node --test test/manager.test.mjs` — Expected: the 3 new tests FAIL (`activity is not a function`).
- [ ] **Step 3: Implement** both methods. Read events through `this.transcript()` (cached); a thread that throws (missing, torn header) is skipped. Map pending items via `this.#runs.get(item.agentKey)`.
- [ ] **Step 4: Run** `node --test test/manager.test.mjs` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(agents): activity rows and an approvals queue across projects`.

### Task 2: "Always in this thread" rules

**Files:**
- Modify: `duet/src/agents/manager.mjs`, `duet/src/agents/approvals.mjs`
- Test: `duet/test/manager.test.mjs`, `duet/test/agents.test.mjs`

**Interfaces:**
- Produces:
  - `export const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead'])` in `manager.mjs`.
  - `export function ruleFor(tool, input) → { tool, command? } | null` — `READ_TOOLS` → `{ tool }`; `Bash` with a non-empty string `command` → `{ tool: 'Bash', command }`; anything else → `null`.
  - `Approvals#item(id) → item | null` (the pending item).
  - `AgentManager#answer(id, decision) → boolean`, decision `'allow' | 'deny' | 'always'`. `'always'` appends `{ type: 'approval:rule', tool, command? }` to the thread, then allows. Returns false when the id is not pending **or** `'always'` is asked for a request whose `ruleFor` is null (the request stays pending).
  - In `approve()`: before queueing, if a rule since the thread's latest `approval:rules-cleared` matches (same tool; for Bash the identical `command` string), append `{ type: 'approval:auto', tool, input, rule }` and return `{ behavior: 'allow', updatedInput: input }` with no pending item.
  - `AgentManager#clearRules(projectId, threadId)` appends `{ type: 'approval:rules-cleared' }`.
  - Rules are read from the thread's events each time, so a new manager over the same home sees them.

- [ ] **Step 1: Write the failing tests:**
  - `'agents: always allows the exact same command later in that thread, and records it'` — answer a Bash `npm test` with `'always'`; a second `npm test` request resolves allow with no pending item and an `approval:auto` event; `npm test && rm -rf x` is queued.
  - `'agents: always is refused for writes and unknown tools'` — `answer(id, 'always')` on a Write request returns false and the request stays pending.
  - `'agents: rules survive a restart and clearRules forgets them'` — a fresh `AgentManager` on the same workspace auto-allows; after `clearRules` the same command is queued.
  - In `agents.test.mjs`: `'ruleFor: read tools by name, Bash by exact command, nothing else'`.
- [ ] **Step 2: Run** `node --test test/manager.test.mjs test/agents.test.mjs` — Expected: the new tests FAIL.
- [ ] **Step 3: Implement**, and set `Item.always` in `pendingApprovals()`.
- [ ] **Step 4: Run** the same command — Expected: PASS.
- [ ] **Step 5: Commit** `feat(agents): always-allow rules per thread for read tools and exact commands`.

### Task 3: Engine and server

**Files:**
- Modify: `duet/src/engine.mjs`, `duet/src/server.mjs`
- Test: `duet/test/desktop.test.mjs`

**Interfaces:**
- Consumes: Task 1 and 2 methods.
- Produces:
  - `Engine#activity() → { rows: Row[], approvals: Item[], budget }` (budget = the `state().budget` object). `GET /api/activity` returns it.
  - `Engine#stopAgent({ project, thread } = {})`: stops that thread when both are given (404 if it is no work thread), else the open one, as today. `POST /api/agent/stop` passes the body.
  - `Engine#answerApproval(id, decision)` accepts `'always'`: 400 when always isn't offered for that request, 404 when not pending; delegates to `agents.answer`.
  - `POST /api/approval/rules/clear` `{ project, thread }` → `{ cleared: true }`.
  - `state().pendingTotal` (number) for the sidebar badge; `state().agent.pending` items gain `always`.
- [ ] **Step 1: Write the failing tests:**
  - `'server: /api/activity lists rows and the approvals queue'` (with `holdingRuns`: one held approval → one `waiting` row, one approval item).
  - `'server: Stop from Activity stops another thread than the open one'`.
  - `'server: an approval can be answered with always, and always on a Write is a 400'`.
- [ ] **Step 2: Run** `node --test test/desktop.test.mjs` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(hub): activity and approvals routes; stop any thread; always-allow answers`.

### Task 4: The Activity view

**Files:**
- Create: `duet/ui/activity.js`
- Modify: `duet/ui/app.js`, `duet/ui/index.html`, `duet/ui/style.css`, `duet/src/server.mjs` (STATIC `/activity.js`)
- Test: `duet/test/cards.test.mjs` (pure render), `duet/test/desktop.test.mjs` (served, wired)

**Interfaces:**
- Consumes: `/api/activity`, `/api/approval`, `/api/agent/stop`, `/api/thread/open`; `approvalBody`, `esc` from `/cards.js`; `createAvatar` from `/avatars.js`.
- Produces: `ui/activity.js` exports
  - `activityHtml({ rows, approvals, budget }, { folders = {} } = {}) → string`: an "Agents" list (one `<li class="arow" data-open="project/thread">` per row with an `.avslot data-m=<agent> data-state=<avatar state>`, `project / title`, status and step, `N files changed`, `$cost`, and a `data-stop` button when running or waiting), then "Approvals (N)" with one card per item (`approvalBody`) and Allow / Always in this thread (only when `item.always`) / Deny buttons (`data-approval`, `data-decision`) plus an "Open thread" link; then the spend line from `budget.summary`. Empty states say "No agents yet: start one with + Work in a project" and "Nothing waiting on you".
  - `avatarState(status)`: running → `working`, waiting → `waiting`, paused → `waiting`, idle → `idle`, stopped/error → `asleep`.
- UI: a sidebar "Activity" button above the projects with the `pendingTotal` badge; it swaps the thread view for `#activity` (the composer hides). While open, the view refetches `/api/activity` on `agent-status` and `approval` events (debounced 150 ms). Clicking a row opens that thread. Work-thread approval cards also get "Always in this thread" when the item's `always` is true.
- [ ] **Step 1: Write the failing tests:**
  - `'activity: rows, stop buttons and approval cards render escaped'` — a title `<img src=x onerror=1>` appears escaped; a waiting row has `data-stop`, an idle row doesn't; an approval with `always:false` has no always button, with `always:true` has `data-decision="always"`.
  - `'activity: avatar states follow agent status'`.
  - `'ui: the Activity view module is served and the sidebar has an Activity button'`.
- [ ] **Step 2: Run** `node --test test/cards.test.mjs test/desktop.test.mjs` — Expected: FAIL.
- [ ] **Step 3: Implement** the module, wiring and styles (theme tokens, both themes).
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Manual check** with the real CLI on a scratch home: a held Write shows in Activity; Allow from Activity writes the file and the thread updates; an "always" Bash runs the second time without a card and shows as auto-allowed in the thread; Stop from Activity ends a run in another thread.
- [ ] **Step 6: Commit** `feat(ui): Activity view with agents, approvals queue and stop`.
