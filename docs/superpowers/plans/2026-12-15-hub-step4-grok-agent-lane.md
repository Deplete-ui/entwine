# Hub step 4: the Grok agent lane — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Grok works in a project folder like Claude does: it lists, reads and searches the folder by
itself, asks the hub before every write and every command, shows each step in its thread and in
Activity, stops on Stop, respects the spending cap, and picks up a thread again after a restart.

**Architecture:** A second lane behind the manager's existing `runTask` contract, run in-process: a
loop over the xAI chat completions API with function calling, where the hub defines the tools and
runs them itself. Paths are confined to the project folder before anything runs. Writes and
commands go through the manager's `approve()` (so the approvals queue, "Always" rules and Activity
work unchanged). A lane registry replaces the single `runTask`, and the user picks the agent when
starting a work thread.

**Tech Stack:** Node 20+ ESM, `node:test`, no runtime deps; plain DOM UI under the strict CSP.

**Spec:** `duet/docs/superpowers/specs/2026-12-14-agent-hub-design.md`, sections 5.2, 5.4, 9a.
**Input:** Claude and Grok discussed this step in duet (`--collab 2`, 2026-12-15); its agreed points
are folded in below, and its open points are settled under "Decided in planning".

## Decided in planning

1. **Tool names: Claude Code's.** Grok gets `Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep`, `LS`
   with Claude Code's input fields (`file_path`, `content`, `old_string`/`new_string`/`replace_all`,
   `command`, `pattern`/`path`), not the spec's `read_file`/`write_file`/`run_command`. The hub writes
   this schema either way, and every step-3 piece (approval cards, "Always" rules, file-change rows,
   Activity steps) already keys on these names. A future lane that brings different fixed names gets
   a mapping then. The two models each conceded the other's view here, so this was open.
2. **Resume rebuilds history from the thread's events every time**, deterministically, instead of
   storing the transcript that was sent. Same events give the same messages, which is what "persist
   what was sent" was for, without a second copy of the thread.
3. **Unknown price with a cap set pauses before the call** (fail closed: the cap is real money).
   With no cap, the run goes on and the cost shows as unknown.
4. **The 40-call cap is per task** (one `send`), like Claude's `--max-turns`.
5. **Command output:** the thread keeps the first and last 16 KB; the process is killed at 2 MB of
   output or after 120 s. Killing at 32 KB (the discussion's number) would kill an ordinary
   verbose `npm test`.

## Global Constraints

- No runtime npm dependencies; Node 20 floor (so no `fs.glob`: a small glob matcher is written).
- Keys only in the OS keychain or `XAI_API_KEY`. Never in a thread, log, error message, or a command's env.
- Anti-goal: an agent changes files or runs a command without the user seeing it in the hub. Every
  write and command asks first (or matches a visible "Always" rule); every call is a thread event.
- Anti-goal: one model's text becomes an instruction to another. Grok's history holds only the
  user's tasks and Grok's own events.
- Anti-goal: anything hard-coded to exactly two models. New code dispatches by lane id.
- Every path is resolved and must stay inside the project folder; `..`, links out, UNC and device
  paths are refused before anything touches the disk.

## Review Focus

1. A Windows junction or symlink inside the project pointing outside it, including one created by an approved command mid-run: the next call through it is refused.
2. A run stopped while a command is running: the command's whole process tree dies, and no further tool runs.
3. xAI stream oddities: tool-call arguments split across chunks, invalid JSON arguments, an HTTP 4xx/5xx mid-run, a dropped connection. Each becomes an error result or a clean `exit`, never a hub crash or a dangling `tool_call_id`.
4. Very large files and folders: `Read` of a 50 MB file, `Grep` over `node_modules`, `LS` of 10,000 entries all stay bounded.
5. A thread resumed after the app quit mid-run (a `tool:call` with no `tool:result`): history still forms a valid message chain.

---

### Task 1: Path confinement and the in-process file tools

**Files:**
- Create: `src/agents/confine.mjs`, `src/agents/grok-tools.mjs`
- Test: `test/grok-tools.test.mjs`

**Interfaces:**
- Produces: `resolveInside(root: string, p: string): string` (the real absolute path; throws
  `ConfineError` with a plain message when outside or invalid). `TOOL_DEFS` (the OpenAI-style
  `tools` array, 7 entries). `READ_ONLY = new Set(['Read','Glob','Grep','LS'])`.
  `runFileTool(root, name, input): Promise<{ text: string, isError: boolean }>` for all but `Bash`.

- [ ] **Step 1: Write the failing tests** in `test/grok-tools.test.mjs`:
  - `confine: refuses .., sibling prefixes, absolute paths outside, UNC and device paths`: with root `R`,
    `resolveInside(R,'../x')`, `(R, R + '-2/x')`, `(R,'C:/Windows/x')` (on win32), `(R,'\\\\srv\\share\\x')`,
    `(R,'\\\\?\\C:\\x')` all throw `ConfineError`; `(R,'a/b.txt')` returns `path.join(realR,'a','b.txt')`.
  - `confine: a new file under a new folder resolves through its deepest existing ancestor`: `(R,'new/dir/f.txt')` returns inside R.
  - `confine: a link out of the folder is refused, a link inside is followed`: make a junction (win32, `fs.symlinkSync(target, p, 'junction')`) or symlink from `R/out` to a temp dir outside; `(R,'out/x')` throws; a link `R/in` to `R/sub` resolves.
  - `confine: case and short names fold on Windows` (win32 only): `(R, upper-cased relative path)` resolves inside.
  - `tools: Read returns numbered lines, honours offset/limit, caps at 2000 lines and 256 KB`.
  - `tools: Write creates folders and files; Edit needs old_string exactly once unless replace_all`.
  - `tools: Glob and Grep skip .git and node_modules and cap results at 200`; `LS caps at 500 entries`.
  - `tools: a refused path is an error result and touches nothing` (no file created outside R).
- [ ] **Step 2: Run** `node --test test/grok-tools.test.mjs`. Expected: FAIL, modules missing.
- [ ] **Step 3: Implement.** `resolveInside`: reject `\\`, `//`, `\\?\`, `\\.\` prefixes unless the
  root itself is UNC; resolve against `fs.realpathSync.native(root)`; walk up to the deepest existing
  ancestor, `realpathSync.native` it, join the rest lexically; accept only when `path.relative` is
  `''` or neither absolute nor `..`-prefixed, compared case-folded on win32. Re-checked on every call;
  the root is never cached. Glob: `globToRegExp` for `**`, `*`, `?`, `{a,b}`, walking with
  `readdirSync({ withFileTypes: true })`, no following of links that leave the root.
  Grep: JS `RegExp` over text files under 1 MB, output like `path:line:text`.
- [ ] **Step 4: Run** the file, then `node --test`. Expected: PASS, suite green.
- [ ] **Step 5: Commit** `feat(agents): confined file tools for API-driven agents`.

### Task 2: Running a command (`Bash`)

**Files:**
- Create: `src/agents/command.mjs`; Modify: `src/agents/claude-agent.mjs` (use the shared `killTree`)
- Test: `test/grok-tools.test.mjs`

**Interfaces:**
- Produces: `killTree(child, { spawnFn, platform }): void` (taskkill `/T /F` on win32, else SIGTERM to the
  group). `commandEnv(env = process.env): object`. `runCommand({ cwd, command, signal, timeoutMs = 120_000,
  hardCapBytes = 2 * 1024 * 1024 }): Promise<{ text, isError, exitCode, killed: 'timeout'|'output'|'stop'|null }>`.

- [ ] **Step 1: Write the failing tests:**
  - `command: runs in the project folder with a pinned shell`: `cd` / `pwd` output equals the folder;
    on win32 the program is `%SystemRoot%\System32\cmd.exe` with `/d /s /c` even when `COMSPEC` points elsewhere.
  - `command: the env carries no keys`: `commandEnv({ XAI_API_KEY:'k', ANTHROPIC_API_KEY:'a', DUET_X:'d', PATH:'p' })` keeps only `PATH`.
  - `command: output keeps the first and last 16 KB`; `a runaway past the hard cap is killed (killed:'output')`.
  - `command: a timeout kills the tree` (a child that spawns a grandchild sleeping; both gone after).
  - `command: abort via signal kills the tree (killed:'stop')`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Spawn `cmd.exe` with `['/d','/s','/c', `"${command}"`]` and
  `windowsVerbatimArguments: true` on win32, `/bin/sh -c` elsewhere (`detached: true` for a process
  group); `commandEnv` strips `XAI_*`, `DUET_*`, `*GROK*`, `ANTHROPIC_*`, `CLAUDE_CODE_OAUTH*`.
  Move the taskkill logic out of `claude-agent.mjs` into `killTree` and call it there.
- [ ] **Step 4: Run** the file, then `node --test`. Expected: PASS (the Claude lane's stop tests still pass).
- [ ] **Step 5: Commit** `feat(agents): run approved commands with a pinned shell, caps and tree kill`.

### Task 3: The Grok task loop against a fake xAI server

**Files:**
- Create: `src/agents/grok-agent.mjs`, `test/fixtures/fake-xai.mjs`
- Test: `test/grok-agent.test.mjs`

**Interfaces:**
- Consumes: Task 1 and 2 exports; `XaiProvider.cost(usage, priceRow)` and its `/models` price lookup.
- Produces: `runGrokTask({ cwd, prompt, history = [], ask, budget, apiKey, model, baseUrl, fetchFn }): { events, stop }`
  with the manager's event shapes plus two new ones: `{ type:'cost', costUsd: number|null, billed:true }`
  per API call, and `{ type:'paused', reason }`. `ask(tool, input, toolUseId): Promise<{ behavior, message? }>`.
  `budget = { canSpend(): boolean, capped: boolean }`. `MAX_TOOL_CALLS = 40`.
  `fakeXai(script): Promise<{ url, requests, close }>`, a loopback SSE server answering each
  `/chat/completions` request with the next scripted reply, and `/models` with a price row.

- [ ] **Step 1: Write the failing tests:**
  - `grok: a scripted three-round task yields init, tool:call, tool:result, text, cost, turn:end, exit in order`.
  - `grok: tool-call arguments split across chunks are joined; invalid JSON becomes an error result`.
  - `grok: reads run without asking; Write, Edit and Bash ask first, and a denial is an error result the model sees`
    (the next request's messages contain a `tool` message for every `tool_call_id`).
  - `grok: the 41st tool call never runs` (error result "step cap reached", run ends).
  - `grok: stop during a fetch ends the run; stop during a command kills it; no further tool runs`.
  - `grok: canSpend false before a call pauses the run`; `an unknown price with a cap pauses before the first call`.
  - `grok: an HTTP 500 or a dropped stream becomes exit with an error, never a throw`; the error text never contains the key.
- [ ] **Step 2: Run** `node --test test/grok-agent.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the loop: system prompt (the folder, the shell, "ask by calling tools;
  writes and commands wait for the user"), then model → tool calls run one at a time in order →
  results back, until no tool calls, Stop (`AbortController` on the fetch and the running command),
  or the cap. Tool results are capped with the Claude lane's `TOOL_RESULT_CAP`. Model defaults to the
  chat lane's (`DUET_GROK_MODEL` or the provider default).
- [ ] **Step 4: Run** the file, then `node --test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agents): Grok task loop with hub-run tools`.

### Task 4: History from the thread's events

**Files:**
- Modify: `src/agents/grok-agent.mjs`
- Test: `test/grok-agent.test.mjs`

**Interfaces:**
- Produces: `historyFrom(events, agent, { maxChars = 200_000 }): Message[]` (OpenAI chat messages, no system message).

- [ ] **Step 1: Write the failing tests:**
  - `history: tasks, the agent's text, calls and results become user/assistant/tool messages`.
  - `history: a call with no result (the app quit mid-run) gets a "[no result: the run ended]" tool message`.
  - `history: another agent's text and calls never appear in any message`.
  - `history: over budget, the oldest tool results are dropped first, then the oldest tasks; the latest task is kept whole`.
  - `history: the same events always give the same messages`.
  - `grok: a resumed run against the fake server sends that history before the new task`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `historyFrom`, and pass its result as `history` in `runGrokTask`.
- [ ] **Step 4: Run** the file, then `node --test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agents): Grok resumes a thread from its own events`.

### Task 5: Lane registry and manager dispatch

**Files:**
- Create: `src/agents/lanes.mjs`; Modify: `src/agents/manager.mjs`, `src/engine.mjs`, `src/server.mjs`, `src/workspace.mjs`
- Test: `test/manager.test.mjs`, `test/desktop.test.mjs`

**Interfaces:**
- Produces: `agentLanes({ keyFor, providers }): Map<id, { id, label, available(): string|null, runTask }>`
  (`available()` returns null when usable, else why not: Grok needs an xAI key). The manager takes
  `lanes` (tests may still pass a single `runTask`, which becomes every lane's). Engine:
  `newWorkThread(projectId, { agent })` (400 unknown agent, 409 unavailable with the reason);
  `state().agents: [{ id, label, available: boolean, why: string|null }]`. Server: `POST /api/thread/new-work` also takes `agent` (default `claude`).

- [ ] **Step 1: Write the failing tests:**
  - `manager: a thread's agent picks its lane; each run gets ask, budget and history`.
  - `manager: cost events are recorded as they come, and a paused run ends as paused with its reason`.
  - `manager: Grok's Write, Edit and Bash go through approve(), so an "always" command rule auto-allows the repeat`.
  - `engine: a work thread for an unknown agent is 400; for Grok without a key it is 409 and says why`.
  - `engine: state lists the agents from the registry, with no two-model branch` (a third fake lane shows up).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** In `#once`, pick `this.lanes.get(run.agent).runTask`, pass
  `ask: (tool, input, id) => this.approve(run.key, { tool_name: tool, input, tool_use_id: id })`,
  `budget: { canSpend: () => !this.#overCap(t, run.agent), capped: Number.isFinite(this.budget.maxUsd) }`
  and `history: historyFrom(t.events, run.agent)` (Claude's lane ignores both). Record `cost`
  events in the budget; Grok's `turn:end` carries `recorded: true` so it isn't counted twice.
  Status `paused` with the lane's reason.
- [ ] **Step 4: Run** `node --test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agents): lane registry; work threads run Claude or Grok`.

### Task 6: Picking the agent in the UI, and a live check

**Files:**
- Modify: `ui/app.js`, `ui/cards.js`, `ui/style.css`
- Test: `test/cards.test.mjs` (pure helpers only); manual check

- [ ] **Step 1: Write the failing test** `ui: the work menu lists every agent and disables an unavailable one with its reason` (a pure `workMenuHtml(agents, project)` in `ui/cards.js`, escaped).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** "+ Work" opens a small menu of agents from `state().agents` with their
  avatars; an unavailable one is disabled with its reason as the title. A work thread's header shows
  its own agent only (this also fixes the deferred "Grok chip in a work thread's header").
- [ ] **Step 4: Run** `node --test`. Expected: PASS.
- [ ] **Step 5: Manual check** in a scratch hub with the user's xAI key (from the user's own keychain;
  nothing typed by the agent): + Work → Grok; a task that lists the folder, reads a file, writes
  `grok.txt` (approve it in Activity), runs `node -e "console.log(6*7)"` twice with "Always" on the
  first; Stop during `node -e "setTimeout(()=>{},60000)"`; the row shows the cost as billed.
- [ ] **Step 6: Commit** `feat(ui): choose Claude or Grok when starting work`.
