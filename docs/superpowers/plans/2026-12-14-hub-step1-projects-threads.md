# Hub step 1: projects, threads and member avatars Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn duet's single-session app into a workspace of projects and threads (chat threads only, behaving exactly like today), with the animated crab/jellyfish avatars in the sidebar and beside messages.

**Architecture:** A new `Workspace` module owns projects and thread files on disk; `Engine` opens threads through it instead of bare session files; the server exposes project/thread routes; the UI gains a Slack-style sidebar and an avatar module. Work threads, agent lanes and Activity are later plans (design §6 steps 2–5).

**Tech Stack:** Node 20+ ESM, `node:test`, zero runtime dependencies; plain JS/CSS UI served under a strict CSP; Electron 45 shell unchanged.

**Spec:** `duet/docs/superpowers/specs/2026-12-14-agent-hub-design.md` (sections 5.1, 5.7, "Member avatars", 9a). Avatar look and motion: `duet/docs/superpowers/specs/2026-12-14-avatars-reference.html` (pill-eye rows only).

## Global Constraints

- No runtime npm dependencies in `src/` or `ui/`.
- Keys only in the OS keychain or `XAI_API_KEY`; never in `~/.duet` files.
- Server stays loopback-only with token, Host and Origin checks and the existing CSP (`style-src 'self'`, no inline script). **Inline `style="…"` attributes are blocked by this CSP**: set CSS variables from JS with `el.style.setProperty('--c', …)`.
- Existing tests (`npm test`, 82 today) stay green; run from `duet/`.
- Data lives under `~/.duet/`: `projects.json` and `projects/<project-id>/threads/<thread-id>.jsonl`. Legacy `~/.duet/sessions/*.jsonl` stay where they are and appear as the built-in project `chats`.
- Ids: `/^[a-z0-9][a-z0-9-]{0,39}$/` for projects; thread ids are the timestamp names `Transcript.defaultFile` produces (without `.jsonl`) or that pattern.
- Avatars: Claude = orange `#d97757` crab, Grok = blue `#7aa2f7` void jellyfish; pill eyes; states `idle | thinking | working | waiting | asleep`; idle eyes follow the cursor; motion off under `prefers-reduced-motion`.

## Review Focus

1. A project folder path with spaces or non-ASCII characters on Windows (`C:\Users\x\My Projects\café`) is accepted and round-trips through `projects.json`.
2. A project whose folder was deleted after creation still lists, opens its chat threads, and reports `folderMissing: true` instead of throwing.
3. A torn last line in a thread file (app killed mid-write) is skipped, not fatal, when listing or opening.
4. Thread/project ids from the API containing `..`, `/`, `\` or uppercase are refused with 400 before any path is built.
5. An existing `~/.duet/sessions/` history shows under "Chats" unchanged.

---

### Task 1: Workspace module (projects and thread files)

**Files:**
- Create: `duet/src/workspace.mjs`
- Test: `duet/test/workspace.test.mjs`

**Interfaces:**
- Produces:
  - `class Workspace { constructor({ home: string }) }`
  - `listProjects(): Array<{ id, name, folder: string|null, builtin: boolean, folderMissing: boolean }>` (`chats` first, then by name)
  - `createProject({ name: string, folder: string }): Project` — `folder` must be absolute and an existing directory; id is the slugified name, de-duplicated with `-2`, `-3`.
  - `removeProject(id): void` (refuses `chats`; removes only the registry entry, never thread files)
  - `listThreads(projectId): Array<{ id, title, kind: 'chat'|'work', turns, mtime }>` newest first
  - `threadFile(projectId, threadId): string` (validates both ids; `chats` maps to `~/.duet/sessions/<id>.jsonl`)
  - `newThreadFile(projectId): { threadId, file }`
  - `export function summarizeThread(file): { title, turns, mtime }` (moved out of `Engine.sessions()`)
  - `class WorkspaceError extends Error { status: number }`

- [ ] **Step 1: Write the failing tests** in `test/workspace.test.mjs` with a temp `home`:
  - empty home: `listProjects()` deep-equals `[{ id: 'chats', name: 'Chats', folder: null, builtin: true, folderMissing: false }]`.
  - `createProject({ name: 'My App', folder: <tmp dir named "my proj é"> })` → id `my-app`; same name again → `my-app-2`; both present in a fresh `Workspace` on the same home, folder strings byte-identical.
  - relative folder, or a folder that doesn't exist → `WorkspaceError`, `status === 400`.
  - folder deleted after creation → that project's `folderMissing === true`.
  - `threadFile('my-app', '../x')`, `threadFile('../x', 'a')`, `threadFile('My-App', 'a')` → status 400.
  - legacy `sessions/2026-01-01T00-00-00.jsonl` with one user + one claude event → listed in `listThreads('chats')` with `turns === 1`.
  - thread file whose last line is `{"author":"user","te` → listed, earlier turns counted.

- [ ] **Step 2: Run** `node --test test/workspace.test.mjs` — expected FAIL (module not found).

- [ ] **Step 3: Implement `duet/src/workspace.mjs`.** Registry writes go to `projects.json.tmp` then `fs.renameSync` (atomic), mode `0o600`.

- [ ] **Step 4: Run** `node --test test/workspace.test.mjs` — PASS; then `npm test` — all green.

- [ ] **Step 5: Commit** `feat(hub): workspace module for projects and threads`

### Task 2: Engine opens threads through the workspace

**Files:**
- Modify: `duet/src/engine.mjs` (constructor, `open`, `sessions`, `state`)
- Test: `duet/test/desktop.test.mjs`

**Interfaces:**
- Consumes: Task 1 `Workspace`, `summarizeThread`.
- Produces on `Engine`:
  - `this.workspace: Workspace`
  - `openThread(projectId: string, threadId: string|null): State` (null = new chat thread)
  - `projects()`, `createProject(body)`, `threads(projectId)` passthroughs; `createProject` emits a `'projects'` event with `listProjects()`.
  - `state()` gains `project: string` and `thread: string|null`; `session` stays (thread file basename) for the existing UI.
  - `open(name)` keeps working as `openThread('chats', name ? name.replace(/\.jsonl$/, '') : null)`; `sessions()` = `threads('chats')` mapped to the old shape.

- [ ] **Step 1: Write failing tests:** `openThread('my-app', null)` then `ask` writes to `home/projects/my-app/threads/<id>.jsonl`; `state().project === 'my-app'`; `open(null)` still writes under `sessions/`; `openThread` while busy throws status 409.
- [ ] **Step 2: Run** `node --test test/desktop.test.mjs` — new tests FAIL.
- [ ] **Step 3: Implement** the methods; `#run` and busy logic unchanged.
- [ ] **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit** `feat(hub): engine opens project threads`

### Task 3: Server routes for projects and threads

**Files:**
- Modify: `duet/src/server.mjs` (routes, `STATIC`)
- Test: `duet/test/desktop.test.mjs`

**Interfaces:**
- Consumes: Task 2 engine methods.
- Produces routes (same auth, Origin and JSON rules as today):
  - `GET /api/projects` → `listProjects()`
  - `GET /api/threads?project=<id>` → `listThreads(id)`
  - `POST /api/projects` `{ name, folder }` → the created project
  - `POST /api/thread/open` `{ project, thread: string|null }` → state
  - `GET /avatars.js` in `STATIC` as `text/javascript; charset=utf-8`
  - `WorkspaceError.status` flows through the existing `e.status` handler.

- [ ] **Step 1: Write failing tests** via `startServer({ engine })`: authed `POST /api/projects` with a temp folder → 200 and the project; `GET /api/threads?project=..%2Fx` → 400; unauthenticated `GET /api/projects` → 401; `GET /avatars.js` → 200 with the `content-security-policy` header.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit** `feat(hub): project and thread routes`

### Task 4: Avatar module (crab and jellyfish, pill eyes)

**Files:**
- Create: `duet/ui/avatars.js`
- Modify: `duet/ui/style.css` (bodies and keyframes from the reference, with its relaxed crab timings, plus the reduced-motion rule)
- Test: `duet/test/avatars.test.mjs` (pure functions)

**Interfaces:**
- Produces (ES module, loaded by `index.html` before `app.js`):
  - `export const MEMBERS = { claude: { kind: 'crab', color: '#d97757', eye: '#2a130c' }, grok: { kind: 'jelly', color: '#7aa2f7', eye: '#d9ecff' } }`; an unknown member falls back to `{ kind: 'blob', color: '#9ece6a', eye: '#10210a' }`.
  - `export function createAvatar(member: string, { size = 32, state = 'idle' } = {}): { el: SVGSVGElement, setState(state: string): void, destroy(): void }`
  - `export function eyeShape(state: string, blinking: boolean, eyeIndex: 0|1): [w: number, h: number]` — idle `[6,12]`, thinking `[6,8]` (eye 1 height ×0.72), working `[9,4]`, waiting `[7,13]`, asleep `[9,1.6]`; blinking sets h to `1.2` except when asleep.
  - `export function gaze(state: string, t: number, pointer: {x,y}|null, rect: {left,top,width,height}): [dx, dy]` — idle follows the pointer with a 240px falloff, max `[3.2, 2.6]`; thinking looks up and drifts; working alternates sign with `sin(t/220)`; waiting `[0, 1.56]`; asleep `[0, 0]`.
  - One shared `requestAnimationFrame` loop for all live avatars; `destroy()` removes the avatar from it.
- SVG built with `document.createElementNS`; no `innerHTML` with model text; no inline `style` attributes (CSP).

- [ ] **Step 1: Write failing tests:** `eyeShape` for every state, blink, asleep ignoring blink, eye 1 in thinking; `gaze` with the pointer 500px right of center → `dx === 3.2`, `dy === 0`; `working` gives opposite signs at `t = 345` and `t = 1036`; `asleep` → `[0, 0]`.
- [ ] **Step 2: Run** `node --test test/avatars.test.mjs` — FAIL.
- [ ] **Step 3: Implement** `ui/avatars.js` and its CSS, porting the crab and jellyfish SVG and the pill-eye behavior from the reference file.
- [ ] **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit** `feat(hub): animated member avatars`

### Task 5: Slack-style sidebar and thread view

**Files:**
- Modify: `duet/ui/index.html`, `duet/ui/app.js`, `duet/ui/style.css`
- Test: `duet/test/desktop.test.mjs` (static asset check) plus a manual run

**Interfaces:**
- Consumes: Task 3 routes, Task 4 `createAvatar`.
- Behavior:
  - Sidebar: Chats first, then projects; each expands to its threads (title, kind chip); "+ New thread" per project; "+ New project" opens a small form (name, folder path) that posts to `/api/projects` and shows the server's 400 message inline.
  - A project with `folderMissing` shows a warning chip; its chat threads still open.
  - Thread header shows one avatar per lane: `thinking` between that lane's `lanes:start` and `lane:end`, `asleep` when `state.lanes[x].problem` is set, else `idle`.
  - Each model message gets a 24px avatar; the user's messages get none.
  - The "Work" thread option shows disabled with the tooltip "Coming in the next update".

- [ ] **Step 1: Write a failing test:** `GET /` HTML references `/avatars.js` and `/app.js` and contains no `style=` attribute and no inline `<script>` body.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** the UI.
- [ ] **Step 4: Run** `npm test` — PASS. Then `npm --prefix desktop start` and check by hand: create a project on a folder with a space in its path, start a thread, ask both models, watch the avatars go idle → thinking → idle, reopen a legacy chat under Chats, and confirm idle eyes follow the cursor.
- [ ] **Step 5: Commit** `feat(hub): project sidebar, threads and avatars in the app`
