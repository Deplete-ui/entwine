# Hub step 2: Claude agent lane (solo work threads) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A project can hold **work** threads where the user's own Claude Code acts inside the project folder, and every permission prompt it would show in a terminal becomes an Allow / Deny card in the hub.

**Architecture:**
- Each task the user gives runs one `claude -p` process in the project folder, with stream-json output. The first task uses `--session-id <uuid>`; later tasks use `--resume <uuid>`. A process ends when its task ends.
- Claude Code's `--permission-prompt-tool` points at a tiny stdio MCP bridge (`approve-mcp.mjs`). The bridge forwards each request over loopback HTTP to the hub, authenticated with a per-run agent token, and waits for the user's answer.
- An `AgentManager` owns the work threads' transcripts and runs. It runs agents independently of whichever thread the UI has open, and turns each run's output into thread events.

**Tech Stack:** Node 20+ ESM, zero runtime deps, `node:test`, the existing loopback server and SSE, Electron shell unchanged.

**Spec:** `docs/superpowers/specs/2026-12-14-agent-hub-design.md` (§5.1, §5.2, §5.3, §9a; build order §6 step 2). Step 1 plan: `docs/superpowers/plans/2026-12-14-hub-step1-projects-threads.md`.

**Reviewed by:** Grok (grok-4.7) through duet itself on 2026-12-14; its transcript is `~/.duet/sessions/2026-12-14T21-45-45.jsonl`. Claude (Opus 5.5) also reviewed it in the build session; that is the plan's author reviewing, so it is less independent. Changes from Claude's review:
- a failed resume starts a fresh session, with a visible note;
- one running task per project folder until step 5's write lock;
- the user's hooks are shown as rows;
- a run that ends any way denies its pending approvals;
- approval cards show exactly what is approved. Changes made from Grok's review:
- one process per task instead of a long-lived stdin, so `--max-turns` means "per task";
- `node:http` in the bridge, because `fetch` gives up waiting for headers after 300 s;
- Windows process-tree kill;
- billed cost recorded, and the cap pausing the agent rather than refusing silently;
- a live round trip captured as fixtures *before* the parser is written;
- tests for focus items 1 and 5.

## Global Constraints

- Windows 11 first; keep working on Linux and macOS.
- Claude runs through the user's installed Claude Code and its existing login. Their settings, plugins, MCP servers, hooks and CLAUDE.md all load (no `--setting-sources ''`, no `--strict-mcp-config`).
- No runtime npm dependencies in the engine and server.
- Keep the loopback-only server: per-launch token, Host and Origin checks, strict CSP (`style-src 'self'`, no inline script; CSS vars go through `el.style.setProperty`).
- Env passed to Claude is scrubbed of other providers' keys (`childEnv()`); a key never lands in a file, a log, or a chat.
- The chat lane's tool-less contract (`ClaudeCodeProvider`, `--tools ""`, the refusal on tool use) is unchanged and applies to chat threads only.
- Anti-goal: an agent changes files or runs a command without the user being able to see it in the hub. Every tool call appears in the thread, whether it needed approval or not.
- Agents run only while the app is open. On quit, running processes are killed (the whole tree) and pending approvals are denied. A thread resumes later with `--resume <session id>`.
- Step cap: `--max-turns 40`, per task (per process).
- One spending cap covers everything (today's `Budget`). Every run's `total_cost_usd` is recorded (notional on a Claude plan, billed with an API key). When a billed agent reaches the cap, its thread is **paused**: the running turn finishes, and the next task waits until the user raises the cap or presses "Run anyway once".
- One running task per project folder, until step 5's write lock. A second task in the same folder, from any thread, gets 409 "another task is running in this folder". Agents in different projects run at the same time.
- The hub never changes what is approved: an allow returns the exact input Claude asked about.
- Step 2 is solo: one agent (Claude) per work thread. No mentions, worktrees, write lock, Activity view or "always allow" (steps 3 and 5).
- Nothing on the bridge's stdout but JSON-RPC; diagnostics go to stderr.

## Review Focus

1. **Project folder with spaces or `é`, Claude installed as a Windows `.cmd` shim, and Node under `C:\Program Files`:** the agent starts in that folder, the bridge starts, and a file the agent writes lands there. A live case in Task 2 covers this.
2. **The user quits while an approval is pending:** the whole process tree is gone (no orphan `claude` or `node`), the approval is recorded as denied, and the next task resumes the same Claude session.
3. **An approval waits longer than 5 minutes:** the agent is still waiting when the user answers. This needs `MCP_TOOL_TIMEOUT` on the child, `node:http` with no timeouts in the bridge, and no server-side socket timeout on `/agent/approve`.
4. **`/agent/approve` is called with a wrong token, a finished run's token, the UI token, or from a browser page:** it is refused, and the UI token never reaches the child's env, argv or MCP config file.
5. **The user's own hooks deny a tool, or their allow rules let one through without asking:** the thread shows it as a tool call with its (error) result. It is neither a hub failure nor an approval card.

---

### Task 1: Approval registry and the MCP bridge

**Files:**
- Create: `src/agents/approvals.mjs`, `src/agents/approve-mcp.mjs`
- Test: `test/agents.test.mjs`

**Interfaces:**
- Produces:
  - `class Approvals extends EventEmitter`:
    - `request({ agentKey, tool, input, toolUseId }) → { id, decision: Promise<{ behavior: 'allow', updatedInput } | { behavior: 'deny', message }> }`
    - `answer(id, 'allow' | 'deny') → boolean` (false if unknown or already answered)
    - `pending(agentKey?) → Array<{ id, agentKey, tool, input, ts }>`
    - `denyAll(agentKey, message)`
    - events `'request'` (the pending item) and `'answer'` (`{ id, agentKey, decision }`)
  - `approve-mcp.mjs`:
    - Run as `node approve-mcp.mjs` with env `HUB_APPROVE_URL` and `HUB_APPROVE_TOKEN`.
    - A stdio MCP server whose one tool is `approve`, with input `{ tool_name, input, tool_use_id }`.
    - It POSTs that body as JSON with `authorization: Bearer <token>`, using **`node:http`** with no timeouts. Not `fetch`: undici's 300 s headers timeout would turn a slow answer into a deny.
    - It returns `{ content: [{ type: 'text', text: JSON.stringify(decision) }] }`.
    - Anything but a 200 with a valid decision becomes a deny whose message says why.
    - **The exact input and result shapes are confirmed against the live fixtures from Task 2.** If they differ, Task 2 rules, and this task's tests are updated in the same commit.

- [ ] **Step 1: Write the failing tests**
  - `approvals: a request stays pending until answered, then resolves with allow and the original input`.
  - `approvals: a second answer and an unknown id return false`.
  - `approvals: denyAll settles only that agent's requests, with the message`.
  - `approve-mcp: speaks MCP over stdio, echoes request ids, and forwards approve calls to the hub`:
    - Spawn the bridge against a throwaway `http.createServer`, and record the request.
    - `initialize` with id 7 gets a reply with id 7 and `serverInfo.name === 'hub'`.
    - `tools/list` gets exactly one tool, `approve`.
    - `tools/call` returns the hub's decision as JSON text.
    - The recorded request had the Bearer token and the body.
    - Every stdout line parses as JSON-RPC 2.0.
  - `approve-mcp: an unreachable hub, a 401 and a non-JSON body each become a deny, never an allow`.
  - `approve-mcp: a hub that answers after 2 s is waited for` (proves no short client timeout).

- [ ] **Step 2: Run them to verify they fail.** Run: `node --test test/agents.test.mjs`. Expected: FAIL (module not found).

- [ ] **Step 3: Implement both modules.**
  - The protocol is line-delimited JSON-RPC.
  - `initialize` echoes the client's `protocolVersion` and returns `capabilities: { tools: {} }`.
  - Notifications get no reply.
  - Any other request id gets `{ result: {} }`.

- [ ] **Step 4: Run the tests to verify they pass.**

- [ ] **Step 5: Commit** with the message `feat(agents): approval registry and MCP approval bridge`.

### Task 2: Live round trip, captured as the contract

**Needs the user's Claude login.** If `claude auth status` reports `loggedIn: false`, stop and ask the user to run `claude auth login`. Never sign in for them.

**Files:**
- Create: `live/agent.live.mjs`, and `test/fixtures/claude-agent/*.jsonl` (raw stream-json lines and the bridge's raw `tools/call` arguments, with session ids, paths and usernames replaced by placeholders)
- Modify: `package.json` (`test:live` runs both live files)

**Interfaces:**
- Consumes: Task 1's bridge and `Approvals`, a throwaway loopback HTTP server standing in for the hub, and the real `claude` CLI.
- Produces: fixtures that Task 3's parser is tested against, and a ledger ruling for any shape that differs from Task 1's assumptions.

- [ ] **Step 1: Write the live tests.** Each run is one `claude -p` process, in a temp folder named `live hub é` (spaces and non-ASCII). It uses the Task 3 arguments, and its MCP config uses `process.execPath`.
  - `live agent: init lists the hub server as connected and mcp__hub__approve among the tools`.
  - `live agent: a write asks the hub; deny leaves no file and the run ends with exit 0`:
    - Prompt: `Create the file made.txt containing hub-ok. Use the Write tool.`
    - If no approval request arrives because the user's own rules allow Write, record that as a ruling and skip only the deny assertion.
  - `live agent: allow writes the file, and the tool call and its result both appear in the stream`.
  - `live agent: a second process with --resume <same id> remembers the first`: ask `What file did you create? One word.` and expect `made.txt`.
  - `live agent: a run killed mid-approval can still be resumed`.
  - `live agent: --resume with an unknown session id fails in a recognizable way` (saved as the fixture for `resume:failed`).
  - Each test saves its raw lines to the fixtures folder after sanitising them.

- [ ] **Step 2: Run them.** Run: `npm run test:live`. Expected: PASS. If `--permission-prompt-tool` is not honored at all, stop and bring it to the user. The spec's fallback (`--allowedTools` per thread, plus resend) changes Tasks 3–6, so it is their call, not a quiet ruling.

- [ ] **Step 3: Commit** with the message `test(agents): live round trip and stream-json fixtures`.

### Task 3: The Claude agent run

**Files:**
- Create: `src/agents/claude-agent.mjs`
- Test: `test/agents.test.mjs`

**Interfaces:**
- Consumes: `resolveClaude()` and `childEnv()`, and the Task 2 fixtures.
- Produces:
  - `export function runAgentTask({ cwd, sessionId, resume, model = null, prompt, approve: { url, token }, spawnFn = spawn, launch = resolveClaude() }) → { events: AsyncIterable<event>, stop(): Promise<void> }`. The events are:
    - `{ type: 'init', sessionId, model, tools, mcpServers, billed }`
    - `{ type: 'text', text }`
    - `{ type: 'tool:call', toolUseId, name, input }`
    - `{ type: 'tool:result', toolUseId, isError, text }`
    - `{ type: 'turn:end', costUsd, billed, numTurns, isError, result }`
    - `{ type: 'hook', name, event, outcome }` (from `system:hook_*` lines)
    - `{ type: 'resume:failed', stderr }`
    - `{ type: 'exit', code, stderr }`
  - `export function agentArgs({ sessionId, resume, model, mcpConfigFile }) → string[]`.
  - `export function parseAgentLine(json, state) → event[]`.
  - `export const MAX_TURNS = 40`, `export const TOOL_RESULT_CAP = 4000`.

- [ ] **Step 1: Write the failing tests**
  - `agent run: args are headless stream-json with the hub approval tool, the step cap and the session`. `agentArgs` includes:
    - `-p --output-format stream-json --verbose`
    - `--session-id <id>` (or, when resuming, `--resume <id>` and no `--session-id`)
    - `--mcp-config F`
    - `--permission-prompt-tool mcp__hub__approve`
    - `--permission-mode default`
    - `--max-turns 40`
    - `--model` only when given
    It never includes `--tools`, `--strict-mcp-config` or `--setting-sources`. The prompt goes over stdin, never argv.
  - `agent run: the fixtures parse into init, text, tool:call, tool:result and turn:end, in stream order`. Also:
    - `tool_result` content given as a block array is joined to text;
    - results over `TOOL_RESULT_CAP` end with `…[truncated]`;
    - `is_error` is kept;
    - non-JSON lines and unknown shapes are skipped without throwing;
    - `apiKeySource: 'none'` means `billed: false`.
  - `agent run: the child gets a scrubbed env with MCP_TOOL_TIMEOUT, runs in cwd, and the MCP config file carries only the approve URL and agent token`. Use a fake `spawnFn`. Set `XAI_API_KEY` in the parent env, and use a cwd containing spaces and `é`. After the run, the config file is gone.
  - `agent run: stop() kills the tree`. With a fake `spawnFn` on `win32`, assert `taskkill /pid <pid> /T /F` was run. Elsewhere, assert `SIGTERM` to the child.
  - `agent run: a non-zero exit with no turn:end ends with an error event carrying stderr`.
  - `agent run: system:hook lines become hook events` (fixture from the spike's SessionStart hooks).
  - `agent run: a --resume that fails before init emits resume:failed`. Recognize it by stderr or the `result` error text in the Task 2 fixture for a missing session.

- [ ] **Step 2: Run them to verify they fail.**

- [ ] **Step 3: Implement.**
  - **MCP config:** in a fresh `fs.mkdtempSync` directory, mode `0o600`, deleted on exit. Contents: `{ mcpServers: { hub: { command: process.execPath, args: [<abs path of approve-mcp.mjs>], env: { HUB_APPROVE_URL, HUB_APPROVE_TOKEN } } } }`.
  - **Env:** `{ ...childEnv(), ...launch.env, MCP_TOOL_TIMEOUT: '86400000' }`.
  - **Prompt:** written to stdin as plain text; stdin is then closed.

- [ ] **Step 4: Run the tests to verify they pass.**

- [ ] **Step 5: Commit** with the message `feat(agents): one Claude agent run per task`.

### Task 4: Work threads and the agent manager

**Files:**
- Create: `src/agents/manager.mjs`
- Modify: `src/workspace.mjs`
- Test: `test/agents.test.mjs`, `test/workspace.test.mjs`

**Interfaces:**
- Consumes: `Workspace`, `Transcript`, `Approvals`, `runAgentTask` (injectable as `runTask`), and `Budget.record(lane, { costUsd, billed })`.
- Produces:
  - `Workspace#newWorkThread(projectId, { agent = 'claude' }) → { threadId, file, sessionId }`:
    - `sessionId` is `crypto.randomUUID()`.
    - It writes the header event `{ author: 'thread', text: '', meta: { kind: 'work', agent, sessionId } }`.
    - A project whose folder is missing gets `WorkspaceError(409, "this project's folder is missing")`. Chats gets 400.
  - `summarizeThread` reads `kind` from that header (default `'chat'`). For work threads, `turns` counts `agent:text` events.
  - `class AgentManager extends EventEmitter`, constructed with `{ workspace, budget, approvals = new Approvals(), runTask = runAgentTask, approveUrl }`:
    - `send(projectId, threadId, text, { overCapOnce = false } = {})`. It returns 409 while a task is running in that thread. It uses `--resume` once the thread has any `agent:end`.
    - `stop(projectId, threadId)`.
    - `stopAll() → Promise` (resolves when every process tree is gone).
    - `status(projectId, threadId) → 'idle' | 'running' | 'waiting' | 'paused' | 'stopped' | 'error'`.
    - `transcript(projectId, threadId) → Transcript` (the single writer for that file).
    - `authorize(token) → agentKey | null` (constant-time over the running runs' tokens).
    - `approve(agentKey, body) → Promise<decision>`.
    - Emits `'thread-event'` (`{ project, thread, event }`), `'status'` (`{ project, thread, status }`) and `'approval'` (pending or answered).
  - Thread event `meta.type` values. `author` is the agent's id, except user tasks (`author: 'user'`).
    - `agent:text`
    - `tool:call` (`{ toolUseId, name, input }`)
    - `tool:result` (`{ toolUseId, isError }`, text = capped output)
    - `approval:request` (`{ approvalId, tool, input }`)
    - `approval:answer` (`{ approvalId, behavior }`)
    - `file:change` (`{ path, tool }`, after a non-error result of `Write`, `Edit`, `MultiEdit` or `NotebookEdit`)
    - `agent:status` (`{ status, reason? }`)
    - `hook` (`{ name, event, outcome }`)
    - `session:new` (`{ sessionId, reason }`), written when a resume failed and a fresh session started. The header's session id is superseded by the latest `session:new`.
    - `agent:end` (`{ costUsd, billed, numTurns, isError }`)

- [ ] **Step 1: Write the failing tests** (with a fake `runTask` that replays fixtures):
  - `workspace: a work thread starts with a header and a fresh UUID session id, and lists as kind work; a missing folder or Chats refuses one`.
  - `agents: a task's tool calls and results land in the thread file in order, and a Write becomes a file change`.
  - `agents: an auto-allowed tool (no approval request) and a hook-denied tool (error result) both show as tool calls, never as cards` (focus item 5).
  - `agents: an approval request appears in the thread and as pending; answering allow resolves it and records the answer`.
  - `agents: two threads run at once without mixing events; a second task in a running thread is 409`.
  - `agents: stopAll resolves after every run's stop, denies pending approvals with "the app closed", and the next send resumes the same session id`.
  - `agents: every run's cost is recorded; a billed agent at the cap is paused before its next task, and overCapOnce runs it`.
  - `agents: authorize accepts a running run's token only; a finished run's token is null`.
  - `agents: a second task in the same project folder, from another thread, is 409 while the first runs; another project's thread runs`.
  - `agents: a resume:failed run starts a fresh session once, writes session:new with the reason, and the next send resumes the new id`.
  - `agents: a run that exits, crashes, or whose bridge request disconnects denies its pending approvals with "the run ended"; a later answer to that id returns false`.
  - `agents: an allow returns the exact input from the request, whatever the answer body carries`.

- [ ] **Step 2: Run them to verify they fail.**

- [ ] **Step 3: Implement.** Each run gets a fresh `crypto.randomBytes(32).toString('base64url')` token, dropped when the run ends.

- [ ] **Step 4: Run the tests to verify they pass.** Run: `node --test test/agents.test.mjs test/workspace.test.mjs`.

- [ ] **Step 5: Commit** with the message `feat(agents): work threads and the agent manager`.

### Task 5: Engine, server routes, and shutdown

**Files:**
- Modify: `src/engine.mjs`, `src/server.mjs`
- Test: `test/desktop.test.mjs`

**Interfaces:**
- Consumes: `AgentManager` from Task 4.
- Produces:
  - **Engine:**
    - `this.agents`, with `setApproveUrl(url)` called by `startServer` once it is listening.
    - `newWorkThread(projectId) → state` opens the new thread.
    - `work(text, { overCapOnce })` and `stopAgent()` act on the open work thread; `work` is 409 on a chat thread.
    - `answerApproval(id, decision)` is 404 when the id is unknown.
    - `shutdown() → Promise` calls `agents.stopAll()`.
    - `state()` adds `thread.kind` and, for work threads, `agent: { status, pending }`.
    - SSE: `thread-event` only for the open thread; `agent-status` and `approval` always.
  - **Routes with the UI token:** POST `/api/thread/new-work { project }`, `/api/work { text, overCapOnce }`, `/api/agent/stop`, `/api/approval { id, decision }`.
  - **Route with the agent token:** POST `/agent/approve`.
    - It is checked **before** the UI-token check and never accepts the UI token.
    - The request must have no `Origin` header and a JSON body.
    - The response is held until the user answers. Disable the socket and request timeouts for that request (`req.setTimeout(0)`, `res.setTimeout(0)`).
  - `startServer().close()` awaits `engine.shutdown?.()`. `desktop/main.cjs` (`before-quit` already awaits `close()`) and `duet serve`'s SIGINT therefore stop agents before exiting.

- [ ] **Step 1: Write the failing tests:**
  - `server: /agent/approve refuses no token, the UI token, a wrong token, and any request with an Origin; a running agent's token waits for the user's answer`. That last case uses a fake run, answers via `/api/approval`, and expects the held response to resolve with allow.
  - `server: work routes need the UI token; /api/work on a chat thread is 409; a work thread on a folder-missing project is 409`.
  - `server: close() waits for agents to stop and denies pending approvals`.

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run the full suite.** Run: `npm test`. Expected: all pass, the chat-lane contract tests unchanged.

- [ ] **Step 5: Commit** with the message `feat(agents): engine and server wiring for work threads`.

### Task 6: Work thread UI

**Files:**
- Modify: `ui/index.html`, `ui/app.js`, `ui/style.css`
- Test: `test/desktop.test.mjs` (static asset checks)

**Interfaces:**
- Consumes: the Task 5 routes and SSE events, and `createAvatar` with `setState`.
- Produces:
  - **Sidebar:**
    - "+ Work" is enabled for projects with a folder and calls `/api/thread/new-work`.
    - Work threads show a `work` tag and a status dot.
    - A thread with a pending approval shows a count badge, even when it isn't open.
  - **Work thread view:**
    - The composer is a single input ("Give Claude a task…"); the chat options are hidden.
    - `agent:text` renders as Claude messages.
    - `tool:call` renders as one-line rows (tool plus a short input summary), expandable to the full input and result.
    - `file:change` renders as a "changed `path`" chip.
    - `approval:request` renders as a card showing exactly what is approved, with **Allow** and **Deny**. The card then shows the answer, or "run ended".
      - Bash: the command and the folder it runs in.
      - Edit and MultiEdit: the path and each old → new text.
      - Write: the path and a content preview.
      - Anything else: the input as JSON.
    - `hook` renders as a dim row ("hook <name>: <outcome>").
    - `session:new` renders as a notice.
    - `agent:status` `paused` shows "Paused at the spending cap", with **Raise cap** (opens Settings) and **Run anyway once**.
  - **Header avatar state:** running → working; waiting → waiting; idle → idle; paused, stopped and error → asleep.
  - **Stop:** shown while running or waiting.
  - All model and tool text is escaped (`esc`).

- [ ] **Step 1: Write the failing test.** `ui: + Work is live and the work view has approval and pause controls`. Assert:
  - no `disabled` on the work button;
  - `app.js` calls `/api/thread/new-work`, `/api/work` and `/api/approval`;
  - no inline `style=` and no inline script.

- [ ] **Step 2: Run to verify it fails.**

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run `npm test`, then a manual run.** Use the real CLI on a scratch git folder whose path has a space. Check:
  - a write task shows a card;
  - Deny leaves no file, and Allow writes it;
  - the tool rows and file chip show;
  - an approval in a thread that isn't open shows its badge;
  - Stop, then a new task, resumes the same session;
  - quitting while a card is pending leaves no `claude` or bridge `node` process (`Get-Process claude,node`).

- [ ] **Step 5: Commit** with the message `feat(hub): work thread view with approvals`.
