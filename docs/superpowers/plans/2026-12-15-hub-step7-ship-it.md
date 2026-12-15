# Step 7: Ship It (from personal tool to installable app) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the gaps that keep entwine from being something other people can install and use (terms-compliant Claude access, a debuggable and releasable app, every-OS testing, installers and updates), then make first use easy.

**Architecture:** Phase 0 settles the decisions that are permanent once shipped. Phase A fills the known gaps. Phase B builds easy usability on top. The core (`src/`, `ui/`, `bin/`) stays zero-dependency; only the desktop shell gains electron-builder (dev) and electron-updater (runtime).

**Tech Stack:** Node 22/24 ESM, `node:test`, Electron 45, electron-builder + electron-updater, GitHub Actions, GitHub Releases.

**Spec:** `docs/superpowers/specs/2026-12-14-agent-hub-design.md` plus the decisions below (the step 7 spec). Task 1 amends the spec's Claude-lane wording. Revised after a fresh architect review (2026-12-15): every Critical and Important finding is folded in.

## Why the Claude lane changes (read first)

Anthropic's Claude Code legal page: subscription (OAuth) logins are for Claude Code and Anthropic's own apps; products built on Claude must use API keys; using Free/Pro/Max OAuth tokens in any other product or tool is not permitted (clarified Feb 2026, enforced from Apr 2026). entwine drives `claude` on the user's login today. A distributed entwine authenticates Claude with an Anthropic Console API key instead. Sources: code.claude.com/docs/en/legal-and-compliance, code.claude.com/docs/en/agent-sdk/overview.

## Phase 0: decisions (blocking: nothing below starts until D1, D3, D5, D6 are answered)

- **D1 Claude auth:** Console API key only (`sk-ant-api…`), in the OS keychain; no subscription login, no `setup-token` OAuth token. *Recommended; required to distribute.*
- **D2 License holder:** MIT; the copyright line needs a name or handle.
- **D3 Repo, and is it public:** its own repo (history extracted with `git filter-repo --subdirectory-filter duet`) or stay in `Deplete-ui/Dep` (which also holds your personal tooling). Installed copies bake in owner/repo for updates, and a private repo can't serve updates without a token inside the app. *Recommended: its own public repo.*
- **D4 Signing, per OS:** Windows: Azure Artifact Signing (monthly fee; individual eligibility limits) or ship unsigned (SmartScreen warning, updates still work). macOS: Apple Developer Program (yearly fee) for the Developer ID certificate **and** notarization; unsigned means no auto-update and an "Open Anyway" trip through System Settings on macOS 15. Until accounts exist, builds are unsigned.
- **D5 Name and app id:** trademark/domain check for "entwine" first. The app id (`app.entwine.desktop` proposed), product name, keychain service and data folder are permanent once installed elsewhere (the duet→entwine migration shows the cost).
- **D6 First-beta platforms:** *Recommended: Windows first; macOS once signed (choose arm64-only or universal); Linux best-effort as a `.deb`.*
- **D7 Default spending cap:** Claude now bills per call (agent tasks up to 40 turns). *Recommended: setup asks for one, default $5 per launch.*
- **D8 Grok-only users:** allow finishing setup with only an xAI key? *Recommended: yes; whichever agent has a key is enough.*
- **Ruling (not a question):** cloud routes (Bedrock, Vertex, Foundry, `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`) are stripped from the Claude child; Console keys only in this step.

## Global Constraints

- Core keeps zero runtime dependencies; `desktop/` may add electron-builder (dev) and electron-updater (runtime).
- Keys only in the OS keychain or explicit `ANTHROPIC_API_KEY`/`XAI_API_KEY` env; never in files, logs, diagnostics or argv. The UI token never goes into a child's env, argv or MCP config.
- Loopback-only server with per-launch token and strict CSP; sandboxed renderer, no Node; never `--no-sandbox`.
- No telemetry: logs stay local and leave only when the user copies diagnostics.
- Tests first (RED→GREEN), whole suite green, commit per task. CI results are read, never assumed.
- UI links are https only.

## Review Focus

1. A subscription-only user, or one pasting a `sk-ant-oat…` token: told exactly what key to get and where; the CLI never falls back to their login or to `~/.claude/settings.json` auth.
2. The packaged app: code loaded by path from inside the package (the approval MCP bridge spawned with `ELECTRON_RUN_AS_NODE`, Grok's grep worker), and the step 6 migration on first packaged start.
3. A Dock/launcher start with the minimal PATH: `claude`, `node`, `git` still found by the app and by the agents' tools.
4. Updates: unsigned mac, offline, mid-run (never restarts while an agent runs or waits for approval).
5. Logs and diagnostics: no key, token, cookie, file content or transcript text.

---

## Phase A: fill the known gaps

Parallel: Task 1 alongside Tasks 2–4 (only README overlaps). Task 9 any time after Task 2.

### Task 1: Claude through a Console API key

**Files:** `src/keychain.mjs` (KEYS `anthropic: 'ANTHROPIC_API_KEY'`; `findPlaintextKeys` also looks for `ANTHROPIC_API_KEY`), `src/providers/claude-code.mjs` (`childEnv()` strips `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK/VERTEX/FOUNDRY`, `ANTHROPIC_BASE_URL` and passes the key; `check()` refuses with no key), `src/agents/claude-agent.mjs` (same env; agent lane must not let `~/.claude/settings.json` `env`/`apiKeyHelper` replace the key; `runAgentTask` emits `auth:refused` and calls `stop()` on any `apiKeySource` other than the pinned one), `src/agents/lanes.mjs`, `src/engine.mjs` (keys read live, cached like Grok's, so saving one needs no restart), `src/server.mjs`, `ui/app.js`, `ui/index.html`, `bin/entwine.mjs` (`key set anthropic`), `src/doctor.mjs`, root `package.json` description, spec section on the Claude lane. Tests: `test/agents.test.mjs`, `test/p2.test.mjs`, `test/desktop.test.mjs`, `test/manager.test.mjs`; fixtures in `test/fixtures/claude-agent/`.

- [ ] **Step 0: Pin the facts live** (one paid call each): record a fixture of `claude -p --output-format stream-json` with `ANTHROPIC_API_KEY` set; read its `apiKeySource` (expected `"ANTHROPIC_API_KEY"`). Check whether the installed CLI supports a subprocess env scrub (e.g. `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`); if not, the README states that approved commands Claude runs can read the key (accepted risk).
- [ ] **Step 1: Failing tests**
  - `keys: the Claude child gets the key and none of the auth overrides or other secrets`.
  - `claude: only the pinned apiKeySource runs; "none" (a login) and anything else is refused and the process stopped`, for the agent lane and the chat provider (keep one `"none"` fixture for this; re-record or rewrite the replay fixtures to the pinned source).
  - `claude lane: no key → unavailable, "add an Anthropic API key in Settings"; check() refuses before spawning`.
  - `settings: keys are trimmed; Anthropic needs sk-ant-api…; sk-ant-oat… is refused as "a subscription token: entwine needs a Console API key"; sk-ant-admin… refused; an Anthropic key in the xAI field (and the reverse) is named and refused`.
  - `settings: a saved Anthropic key is checked with a free GET /v1/models; invalid key and "credit balance is too low" become plain messages` (fetch injected).
  - `server: POST /api/key {provider:"anthropic"} stores it; state shows "stored", never the value`.
- [ ] **Step 2: Run, watch them fail.**
- [ ] **Step 3: Implement.** Update copy: "on your plan (not billed)" becomes billed Claude spend; doctor no longer says "sign in".
- [ ] **Step 4: Suite green; one live Claude agent run with a key.** `live/agent.live.mjs` now needs a key (README says so).
- [ ] **Step 5: Commit** `feat: Claude uses a Console API key, never a subscription login`.

### Task 2: A log you can debug from

**Files:** Create `src/log.mjs` (append-only `<home>/logs/entwine.log`, rotate at 1 MB × 3, every line through a redactor), Modify `src/engine.mjs` (errors, lifecycle), `desktop/main.cjs` (`uncaughtException`/`unhandledRejection` and boot failures logged before the error box). Test `test/log.test.mjs`.

- [ ] **Step 1: Failing tests**: `log: sk-ant-…, xai-…, the UI token, cookies and Bearer headers never reach the file`; `log: rotates at 1 MB keeping 3`; `log: a write failure never throws into the caller`.
- [ ] **Step 2–5:** Implement, suite, commit `feat: local log with secrets redacted`.

### Task 3: A releasable repo

Depends on D2, D3.

**Files:** per D3: a new repo extracted with history (workflows at its root), or `git mv duet entwine` in this one (close the app and any session inside `duet/` first: Windows locks the folder). Create `LICENSE`, `.github/workflows/ci.yml`; `.gitignore` adds `dist/`; `engines` → `>=22`; README (install, keys, costs, the auth change).

- [ ] **Step 1: Failing test** `repo: LICENSE matches package.json "license"; README names both keys and links Claude Console and console.x.ai` (`test/release.test.mjs`).
- [ ] **Step 2: Run, watch it fail.**
- [ ] **Step 3:** CI on push/PR: `ubuntu-latest`, `macos-latest`, `windows-latest` × Node 22, 24; git identity set for worktree tests; if staying in Dep, `paths: [entwine/**, .github/workflows/**]` and `working-directory: entwine`. No secrets.
- [ ] **Step 4:** Push; read every job's result.
- [ ] **Step 5: Commit** `chore: license, CI on every OS`.

### Task 4: Every OS passes

**Files:** whatever CI shows failing on macOS/Linux. Create `live/keychain.live.mjs` (real round-trip with a throwaway account, CI on `macos-latest` only, gated by `ENTWINE_LIVE_KEYCHAIN=1`).

- [ ] **Step 1:** For each failure, a test that reproduces it (on Windows too where possible).
- [ ] **Step 2–4:** Fix until the matrix and the macOS keychain job are green.
- [ ] **Step 5:** Commit per fix. Time-box one day per platform; past that, a ledgered ruling and the platform waits (D6).

### Task 5a: The packaged app runs

**Files:** `desktop/package.json` (devDependency `electron-builder`; one `package.json` ships: desktop's, with `main`), Create `desktop/electron-builder.config.cjs` (`appId` from D5; `src/` and `ui/` shipped as `extraResources` (or `asarUnpack`) so child processes can load them by path; targets per D6), `desktop/main.cjs` (`ROOT = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..')`; `--smoke` skips the single-instance lock, boots engine + server on a scratch home, spawns the approval bridge exactly as the Claude lane does and gets an MCP `initialize` reply, runs one grep-worker call, prints `entwine ready <version>`, exits 0). Test `test/package.test.mjs`. CI job: `--dir` build + `--smoke` on the D6 platforms (xvfb on Linux).

- [ ] **Step 1: Failing tests**: `package: ships src/, ui/, main.cjs and desktop/package.json only (no test, live, docs, reviews, dist)`; `package: ROOT resolves to the resources folder when packaged`; `package: the RunAsNode fuse stays enabled` (the bridge needs `ELECTRON_RUN_AS_NODE`).
- [ ] **Step 2: Run, watch them fail.**
- [ ] **Step 3: Implement**; local `--dir` build on Windows; `entwine.exe --smoke`.
- [ ] **Step 4:** Expected `entwine ready 0.1.0`, exit 0, locally and in CI. Install the built installer here; open it; the step 6 migration runs; Settings works.
- [ ] **Step 5: Commit** `feat(desktop): packaged app with a full smoke test`.

### Task 5b: Found from the Dock

**Files:** Create `src/gui-path.mjs` (on darwin/linux, read only `PATH` from `$SHELL -ilc` with a 3 s timeout and merge it into `process.env.PATH`; never import other variables, so a shell `ANTHROPIC_API_KEY` can't override the keychain), call it first in `desktop/main.cjs`. Test `test/gui-path.test.mjs`.

- [ ] **Step 1: Failing tests**: `gui-path: with launchd's minimal PATH, node and git resolve after the merge`; `gui-path: only PATH changes`; `gui-path: a slow or broken shell leaves PATH as it was`. (`claude-bin` already searches `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`.)
- [ ] **Step 2–5:** Implement, suite, commit `fix(desktop): tools found when started from the Dock`.

### Task 6a: Releases

**Files:** Create `.github/workflows/release.yml`: on tag `v*`, fail unless the tag equals the one version (desktop `package.json`, the single source; root reads it); one job creates the release, the OS jobs build and upload to it (no publish races); signing comes from `electron-builder.config.cjs` adding Azure Artifact Signing or mac signing (`CSC_LINK`, `CSC_KEY_PASSWORD`) + notarization (`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`) only when that env exists; unsigned mac sets `CSC_IDENTITY_AUTO_DISCOVERY=false`; mac targets `dmg` + `zip`; Linux `deb` per D6 (verify on Ubuntu 24.04).

- [ ] **Step 1: Failing tests** (config as data): `release config: no signing options without their env; Azure/mac options with it`; `release config: mac builds dmg and zip`.
- [ ] **Step 2–4:** Implement; tag `v0.2.0-beta.1`; read the run; a human publishes it as a **pre-release** (electron-updater ignores drafts).
- [ ] **Step 5: Commit** `ci: release workflow`.

### Task 6b: In-app updates

**Files:** `desktop/package.json` (dependency `electron-updater`, `publish: github` from D3), `desktop/main.cjs` (update check; works with the `before-quit` handler: install via a path that doesn't re-enter it), `ui/app.js` (banner), `src/server.mjs` (update state + "restart now", desktop-only hook).

- [ ] **Step 1: Failing tests** (updater faked): `update: found → downloaded in the background → "Restart to update"`; `update: never restarts while an agent runs or waits for approval: waits until idle`; `update: offline or 404 → logged once, no banner, next check in 6 h`; `update: unsigned mac doesn't auto-update: shows "New version: download" linking the release page`; `update: a build run from source doesn't check`.
- [ ] **Step 2–4:** Implement; live: install beta.1, publish beta.2 as pre-release, update in place (watch the quit path).
- [ ] **Step 5: Commit** `feat(desktop): in-app updates`.

## Phase B: easy usability

### Task 7: First-run setup

**Files:** Create `ui/setup.js` (pure HTML builders), Modify `ui/app.js`, `src/engine.mjs` (`setupState()`), `src/server.mjs` (`GET /api/setup`; `POST /api/pick-folder` only with the desktop folder-picker hook), `desktop/main.cjs`. Tests `test/setup.test.mjs`, `test/desktop.test.mjs`.

**Interfaces:** `setupState()` → `{ git: { ok, version, fix }, claudeCli: { ok, version, minVersion, fix }, anthropicKey: { ok, fix }, xaiKey: { ok, fix }, cap: { ok, maxUsd }, project: { ok, isGitRepo }, ready }`; `ready` = git + (Claude CLI ≥ min and Anthropic key) or xAI key (per D8) + a cap (D7) + one project.

- [ ] **Step 1: Failing tests**: each check's fix text and https link (Git, Claude Code install, Claude Console keys, console.x.ai); the min Claude CLI version (the one that has `--tools ''` and `--setting-sources ''`); the `ready` rule including Grok-only; a folder that isn't a git repo with a commit is explained (agents take turns there); setup shows on first launch only, later breakage is a banner; the folder picker exists only with the desktop hook.
- [ ] **Step 2–4:** Implement; live: empty scratch home, walk setup in the browser pane, screenshot each state.
- [ ] **Step 5: Commit** `feat(ui): first-run setup`.

### Task 8: Either agent alone works fully

**Files:** `ui/app.js`, `ui/cards.js`, `src/engine.mjs`.

- [ ] **Step 1: Failing tests**: with one agent available, Ask defaults to it; Both and Collaborate are disabled with the reason and a link to add the other key; the work menu shows unavailable agents greyed with their reason; a tandem thread with an unavailable member says why before the click (the server's 409 stays).
- [ ] **Step 2–5:** Implement, suite, commit `feat(ui): works with one agent`.

### Task 9: Copy diagnostics

**Files:** `src/server.mjs` (`GET /api/diagnostics`), `ui/app.js` (Settings → "Copy diagnostics"). Test in `test/log.test.mjs`.

- [ ] **Step 1: Failing test**: `diagnostics: versions, OS, doctor results, setup state, last 50 log lines; no transcript text, file contents, keys or token`.
- [ ] **Step 2–5:** Implement, suite, commit `feat: copy diagnostics`.

## After the tasks

- Final whole-branch review by a fresh reviewer on the most capable model; one fix pass.
- Live check with the **installed** Windows build: setup from an empty home, a Claude-only chat, a Claude+Grok tandem thread, the beta.1 → beta.2 update.
- Beta notes to watch: antivirus/EDR flagging the unsigned keychain helper (PowerShell `Add-Type` for Credential Manager), and Constrained Language Mode blocking it.
- Hand the beta to one technical friend; their first-run notes start step 8.
