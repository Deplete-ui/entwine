# Handoff: duet, from the cloud session to a local one (2026-12-14)

Read this first in a new local session. `PLAN.md` has the full design history; `README.md` has usage.

## What duet is

A tool where Claude and Grok work as **teammates** (not boss and worker) on one shared conversation.
Claude runs through the user's own Claude Code login (headless `claude -p`, no tools); Grok through the
xAI API. Zero runtime dependencies, Node 20+. Three ways to use it: the terminal CLI, `duet serve`
(browser), and the Electron 45 desktop app.

## What was built, in order

1. **P0:** the shared transcript (JSONL log, one projection per model), prompt-injection guards (peer
   text is data, never instructions), streaming, hard context limit with `/trim`, `duet doctor`.
2. **P1, "teammates not a hierarchy":** answers in parallel with a blind first round, a joint answer
   merged by code (no model has the final say), opt-in blind judge and trim summarizer that rotate
   between the models, a spending cap from xAI's live prices.
3. **P2:** OS keychain for the xAI key (never plaintext files), side-by-side panes in the terminal,
   convergence detection (each round ends with AGREE/DISAGREE positions; disputed points are raised by
   name next round; rounds stop early once nothing is disputed), Obsidian export of the joint answer and
   the remaining disagreements, and `docs/MCP-DESIGN.md` (a plan for tool use, reviewed by both models).
4. **Desktop, step 1:** the engine no longer draws anything; it emits events. The terminal is one view;
   a loopback-only server (`src/server.mjs`: random per-launch token, Host/Origin checks, strict CSP)
   feeding a web UI (`ui/`) is another; `desktop/` wraps that UI in a hardened Electron 45.6.1 window.
   duet also finds `claude` when launched from the Start menu and handles Windows npm `.cmd` shims.

Verified in the cloud (Linux): 82 unit tests (`npm test`), 3 live tests (`npm run test:live`), the
Electron app driven end to end with mocks and with real Claude and Grok answering side by side.

## Not yet verified (do these first, on the Windows PC)

- `node duet\bin\duet.mjs doctor`: does it find Claude Code, and where?
- `node duet\bin\duet.mjs key set xai`: the Windows Credential Manager path has only been unit-tested.
- `cd duet\desktop`, `npm install`, `npm start`: the app has never run on Windows or macOS.
- Set `OBSIDIAN_VAULT_PATH` to the "Claude brain" vault (or set it in the app's Settings), then try
  "Save to Obsidian" after a Collaborate run.

## Decisions waiting on the user

`docs/MCP-DESIGN.md` §10 lists five: which sandbox per platform, how network access is enforced, the
limits (calls per round, session cap), conflict keys for non-file resources, and whether one-shot mode
gets tools at all. No tool-use code ships until these are made.

## Next steps

1. Fix whatever the Windows run turns up.
2. Package an installer (electron-builder), so the app is a double-click instead of `npm start`.
3. Optional phone access: an opt-in LAN mode with pairing (the server is loopback-only today).
4. Later (P3): a third provider in the existing lanes, the MCP broker once §10 is decided, smarter
   (semantic) merge matching.

## Conventions

- Work branch: `claude/wizardly-fermi-fpjed2` in `deplete-ui/dep`.
- Keys only in the OS keychain or an explicit `XAI_API_KEY` env var; never in files or chat.
- End each session with a note in the vault's `ClaudeSessions/` via `scripts/log-session.mjs`
  (see the repo's `CLAUDE.md`).
- Remove `System32` from the Claude desktop app's Remote Control folder list: it gives remote sessions
  a route into a core Windows folder.
