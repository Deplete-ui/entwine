# Agent hub: duet grows into a Slack-style workspace for models (design)

Date: 2026-12-14. Status: approved by the user 2026-12-14. Working name stays `duet` until the rename
(section 9).

## 1. Intent

The user wants one desktop app that works like Slack, except the members are AI models. Models
chat with the user and with each other, and models also run as agents that do real work in the
user's projects (edit files, run commands). The user oversees every agent from one place: who is
working, on what, what they changed, and what is waiting for approval.

Why: the user runs several models and wants them in one spot instead of separate tools, and wants
the app to be future-proof, meaning it isn't built around exactly two models.

Prior art the user named: T3 Code, a desktop GUI that hosts coding agents working on projects.

## 2. Goals, non-goals, anti-goals

**Goals**
- Projects, each tied to a folder on this PC, holding threads (like Slack channels and threads).
- Two kinds of thread:
  - **Chat:** today's duet teamwork (ask, collaborate, judge, merge), unchanged and tool-less.
  - **Work:** agents act inside the project folder, either one agent solo or several in tandem.
- One **Activity** view across all projects: every running agent's status, its current step, the
  files it changed, its cost, and a single queue of approvals waiting on the user.
- The user can stop any agent at any time, and approves risky actions from the hub.
- Adding a third provider later means writing one lane class, not reworking the app.

**Non-goals (for this design)**
- Watching agents started outside the hub (the user decided: only agents the hub starts).
- Phone or LAN access, cloud sync, or multi-user workspaces.
- A third provider now (the interface is ready for one; none ships here).
- The sandboxed MCP tool broker in `docs/MCP-DESIGN.md` (section 7 explains how this design
  relates to it).

**Anti-goals (a failure even if it technically works)**
- An agent changes files or runs a command without the user being able to see it in the hub.
- One model's text becomes an instruction to another model (peer text stays data).
- A key ends up in a file, a log, or a chat.
- A design that only works with two models (hard-coded `claude`/`grok` pairs in new code).

## 3. Constraints

- Windows 11 first; it must also keep working on Linux and macOS, where it was built.
- Claude runs through the user's installed Claude Code, authenticated by an Anthropic Console API
  key entwine passes it (step 7: Anthropic's terms keep subscription logins out of third-party
  products, so entwine never runs on one). Claude Code is the
  only agent CLI installed on this PC (no Codex, Gemini, or Grok CLI).
- Grok runs through the xAI API, with the key in the OS keychain.
- Keep what exists: the engine/view split, the loopback-only server (per-launch token, Host and
  Origin checks, strict CSP), the keychain, the budget, and the 82 tests plus the live contract tests.
- No runtime npm dependencies in the engine and server (Electron stays a desktop-only dev dependency).

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Grow duet into the hub | Keeps the tested engine, server, keychain, and desktop shell; the new work is the Slack layer and two agent lanes. The UI needs the most effort, since duet's UI is basic. |
| B | Fork T3 Code | A polished agent UI for free, but a different codebase, no Grok, and duet's teammate engine would have to be ported or dropped. |
| C | Start fresh (React plus a database) | Most conventional surface, but rebuilds everything duet already does and has tested. |

The user picked A.

## 5. Design

### 5.1 Data model

```
Workspace (~/.duet/)
â””â”€ Project       name, folder path, default members
   â””â”€ Thread     kind: chat | work, title, members, created
      â””â”€ events  append-only JSONL (today's Transcript format, extended)
```

- A thread's file lives in `~/.duet/projects/<project-id>/threads/<thread-id>.jsonl`.
- Existing sessions in `~/.duet/sessions/` show up under a built-in project named "Chats" with no folder.
- New event types for work threads: `agent:status`, `tool:call`, `tool:result`, `approval:request`,
  `approval:answer`, `file:change`, `agent:end`. Chat events keep their current shapes.

### 5.2 Lanes (members)

Every member is a lane with one interface, so a third provider slots in later:

```
lane = { id, provider, kind: 'chat' | 'agent',
         check(), stream(events)            // chat lanes: today's providers
         start(thread, task), send(text),   // agent lanes
         answer(approvalId, decision), stop() }
```

Today's `ClaudeCodeProvider` and `XaiProvider` stay as the chat lanes, unchanged.

### 5.3 Claude agent lane

- Runs the user's `claude` CLI in the project folder (or its worktree, see 5.5):
  `claude -p --input-format stream-json --output-format stream-json --verbose --session-id <uuid>`,
  with tools left on, and session persistence on so a thread can resume after a restart (`--resume`).
- **Approvals go through the hub.** The hub runs a tiny local MCP server whose only tool is
  `approve`. Claude Code is pointed at it with `--permission-prompt-tool`, so every permission
  prompt Claude Code would normally show in a terminal becomes an `approval:request` in the hub.
  The MCP call returns when the user answers. If that flag doesn't behave on the installed
  version, the fallback is `--permission-mode default` plus a per-thread `--allowedTools` list the
  user edits in the hub (less granular, but still visible).
- Tool calls and results from the stream-json output become `tool:call` / `tool:result` events.
- Env is scrubbed of other providers' keys (`childEnv()` today).
- The chat lane's tool-less contract test stays and keeps applying to chat threads only.

### 5.4 Grok agent lane

- The xAI chat completions API with function calling. The hub defines the tools and runs them
  itself:
  - `list_dir`, `read_file`, `search` (read: auto-allowed inside the project folder);
  - `write_file`, `edit_file` (write: needs approval);
  - `run_command` (exec: needs approval; runs in the project folder with a timeout and output cap).
- Every path is resolved and must stay inside the project folder (or its worktree); `..` and
  symlinks out are refused before anything runs.
- The loop: model â†’ tool calls â†’ hub runs approved ones â†’ results back â†’ model, until the model
  stops, the user stops it, or a per-task step cap (my call: 40 tool calls) is hit.

### 5.5 Tandem work

- Agents in one work thread see each other's messages as peer data, the same guard as today.
- The user addresses agents the Slack way: `@claude fix the failing test`, `@grok review that`.
  A message with no mention goes to the thread's default members.
- **My call:** when the project folder is a git repo, each agent in a tandem thread works in its
  own git worktree on its own branch (`hub/<project>/<thread>/<agent>`), so they never overwrite each
  other. The hub shows each agent's diff, and the user merges. A solo agent works in the folder
  directly. In a folder that isn't a git repo, only one agent at a time may write (a write lock);
  the other waits.

### 5.6 Activity view (oversight)

One screen across all projects:

```
â”Œ Activity â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
â”‚ â— claude   gainscape / "fix login"     running: npm test    $0.42 â”‚
â”‚ â— grok     gainscape / "fix login"     waiting: approve edit       â”‚
â”‚ â—‹ claude   voiceflow / "docs pass"     idle, 3 files changed       â”‚
â”œ Approvals (2) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¤
â”‚ grok wants to edit src/auth.ts   [view diff] [allow] [deny]        â”‚
â”‚ claude wants to run: npm install  [allow] [always in thread] [deny]â”‚
â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
```

- Status per agent: running, waiting for approval, idle, stopped, error.
- Each row opens its thread; each agent has a Stop button.
- "Always in this thread" is offered for read tools and for specific commands, never for all writes.
- The total cost across agents uses today's budget and spending cap.

### 5.7 Layout

```
â”Œ sidebar â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¬ thread â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¬ panel â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
â”‚ Activity      (2)â”‚ #fix-login (work) claude, grok  â”‚ Approvals / Diff   â”‚
â”‚ â–¾ gainscape      â”‚ you: @claude fix the login test â”‚                    â”‚
â”‚   # fix-login  â— â”‚ claude: running npm test â€¦      â”‚                    â”‚
â”‚   # ideas (chat) â”‚ grok: reviewing claude's change â”‚                    â”‚
â”‚ â–¾ voiceflow      â”‚                                 â”‚                    â”‚
â”‚ + New project    â”‚ [ message, @mention â€¦ ]         â”‚                    â”‚
â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”´â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”´â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
```

## 6. Build order

1. Projects and threads in the engine, server, and UI, with today's chat behavior inside threads.
2. The Claude agent lane with hub approvals (solo work threads).
3. The Activity view and approvals queue.
4. The Grok agent lane and its tools.
5. Tandem work threads: mentions, worktrees, write lock.
6. The rename (section 9).

Each step ships with its tests and leaves the existing suites green.

## 7. Relation to MCP-DESIGN.md

`MCP-DESIGN.md` plans tools for **chat** threads, run by a sandboxed broker. This design leaves
that plan alone and adds **work** threads, whose safety model is the one Claude Code itself uses:
confinement to the project folder plus the user's approval for writes and commands, with no OS
sandbox. That is weaker than the broker's mandatory sandbox, and it is the trade the user is asking
for (T3 Code-style agents on their own PC). Section 10 of MCP-DESIGN stays open and isn't needed
for this work.

## 8. Left to the builder

The exact event schemas, the MCP approval server's wiring, UI styling, test names, the worktree
cleanup policy, and where the step cap and output caps live in config.

## 9a. Settled after the builder review

- **Claude agent uses the user's own Claude Code setup** (the user asked for "tools of Claude
  imported from my own pc"): their settings, plugins, MCP servers, hooks, and CLAUDE.md all load, so
  no `--setting-sources ''`. Consequence: actions their own allow rules already permit skip the
  approval queue; they still appear in the thread and in Activity as `tool:call` events. Equal
  tool sets between Claude and Grok are no longer a rule for work threads; the chat lane stays
  tool-less and isolated.
- **My call, lifetime:** agents run only while the app is open. On quit, running agents are
  stopped and pending approvals are denied; a thread can be resumed later (Claude via `--resume`,
  Grok from the thread's events).
- **My call, views:** projects, work threads, and approvals are GUI only (desktop app and
  `duet serve`). The terminal REPL keeps today's chat behavior.
- **My call, cost:** one cap covers all agents and survives restarts per calendar day. Hitting it
  pauses the agent and asks the user, rather than killing it. Claude agents also get the step cap,
  via `--max-turns`, since a Claude plan has no per-call charge to cap.
- **My call, worktrees:** when an agent finishes a task, the hub commits its worktree on its own
  branch. To review a teammate's work, an agent receives that diff as peer data; it gets no access
  to the other worktree. "Merge" in the hub merges into the folder's checked-out branch and refuses
  while that folder has uncommitted changes; merge conflicts are left to the user's own git tool.

### Hand-offs between agents (the user decided: agents can hand off)

- **How:** an agent hands off by ending its own message with a line `@<member>: <request>`. Only the
  last such line in the agent's **own** turn counts; mentions inside peer text, tool output, or
  diffs are never parsed (the same rule as MCP-DESIGN's `duet-tool` fence). A thread can also set
  an automatic rule, for example "when claude finishes, grok reviews".
- **What it grants:** the receiving agent sees the request labeled as coming from its teammate, not
  from the user. A hand-off starts a turn and nothing more: it can't approve anything, widen
  tools, or change settings. Approvals always come from the user.
- **My call, limits:** at most 6 hand-offs in a row without a user message in that thread; then
  the thread pauses and asks the user. Two hand-off rounds between the same pair with no file
  change also pause it (ping-pong guard). Hand-off turns count toward the cost cap and step caps,
  and the user can stop the chain at any point.
- **My call, ordering:** one agent runs per worktree at a time; hand-offs queue in order.

### Member avatars (added at approval)

The user wants small animated "bot" avatars for every model that's on, in one consistent theme.

- **My call:** one avatar family drawn in code (inline SVG + CSS, no dependency, no license to
  track). Every member shares the same eyes, glow, and motion; only its shape and color differ
  (chosen by the user: Claude is an orange crab, Grok a glowing blue "void jellyfish" with an orbit ring; a new provider gets its own creature in the same style). Changed 2026-12-15 at the user's request: Claude's avatar now takes after the Claude Code mascot (a blocky body, stub arms, short legs, no pincers), and the jellyfish is drawn in the same blocky style (squared dome, stepped pixel tentacles, square orbs).
  A new model therefore never looks out of place.
- **The motion is the status:** idle (breathe, blink, glance), thinking (slow orbit ring),
  working (fast ring, bob), waiting for the user (hop plus an amber dot), off (dimmed, asleep).
  The same states drive the Activity view. Motion stops under the OS "reduce motion" setting.
- Shown in the sidebar member list, beside each message, and on each Activity row.
- **Eyes (chosen by the user): pills.** Solid capsules that change shape with the state: tall when idle, uneven and looking up when thinking, squinting and scanning when working, wide when waiting, closed when off. They blink at random, and idle eyes follow the mouse cursor. Arm and tentacle motion stays gentle (the user asked for relaxed crab arms).
- **Reference:** `2026-12-14-avatars-reference.html` beside this file is the approved look and motion; open it in a browser.
- **Optional skins later**, one skin applied to all members at once so the theme stays uniform:
  DiceBear "Bottts" (by Pablo Stanley; DiceBear lists it as free for personal and commercial use),
  or a CC BY robot from the Rive community (needs credit to its creator and the Rive runtime as a
  dependency). Licenses are rechecked before any third-party art ships.

## 9. Name

"duet" fixes the count at two, and "Quartet" would fix it at four. The new name should not imply
a number. Decided separately: brainstorm it in the app itself with Claude and Grok once the xAI
key is stored, then rename the package, binary, data folder (`~/.duet` â†’ new name, migrating), and
the app title as the last build step.

Decided 2026-12-15: **entwine** (a play on intertwine). Claude and Grok shortlisted chorus, hearth, braid
and roost in a collab run; the user picked entwine. The repo folder stays `duet/` for now.
