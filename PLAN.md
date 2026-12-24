# duet: game plan

**One terminal, two frontier models.** Talk to Claude and Grok in one window. Address either
one, ask both in parallel, or have them debate and produce one combined answer, all on a single
shared transcript.

Status: **P0 complete (2026-12-14). All six blocking items are built and tested (23 unit tests) and verified live
against both models.** Next up is P1. Earlier status: the skeleton shipped, and both lanes were tested live (Claude via the Claude Code CLI, Grok
`grok-4.7` via xAI). The plan was then put through its first real use: a 2-round Claude × Grok design
review (full transcript in [`reviews/plan-review.md`](reviews/plan-review.md)). **Section 7 is the
converged plan from that review, and it supersedes the roadmap in section 5.**

---

## 1. Constraints we design around

| Concern | Decision | Why |
|---|---|---|
| Claude auth | Drive the official `claude` CLI headless (`-p --output-format stream-json`) | Uses your existing Claude login or plan, with no API key and no scraping. This is the supported path for scripted use. |
| Grok auth | xAI's own Grok Build, driven over ACP (`grok agent stdio`), on the user's Grok plan; the xAI API (`api.x.ai/v1/chat/completions`) with a key when not signed in | Grok Build runs on the plan the user already pays for, and its sign-in stays its own. Scraping grok.com breaks its terms of service and stops working with every UI change, so we don't do it. |
| Secrets | Taken from the environment (`XAI_API_KEY`), never written to transcripts | Transcripts get shared, and keys must never end up in them. |
| Dependencies | Zero. Node ≥ 20 built-ins only (`fetch`, `readline`, `child_process`, `node:test`) | No supply-chain surface, and `npx`-able. |

## 2. Architecture

```
            ┌─────────────── REPL / one-shot (bin/duet.mjs) ───────────────┐
 input ───► │ router.parseInput  →  Orchestrator  →  Renderer (lanes)      │ ──► terminal
            └──────────────┬───────────────────────────────┬───────────────┘
                           │ append-only                    │ stream(events, {signal})
                           ▼                                ▼
                 Transcript (JSONL, canonical)    Provider adapters (uniform async iterator)
                 ~/.duet/sessions/*.jsonl          ├─ ClaudeCodeProvider  (child process, NDJSON)
                                                   ├─ XaiProvider         (fetch + SSE parser)
                                                   └─ MockProvider        (tests / offline)
```

**The core invariant:** the JSONL event log is the single source of truth. Neither provider keeps
its own conversation state. Every turn re-projects the log into that provider's format, so both
models always see the same history and a session can be resumed, replayed, or exported
deterministically.

- **Provider contract:** `stream(events, {signal}) → AsyncIterable<{type:'text'|'usage', …}>`, plus
  `check()` for preflight. Adding Gemini or a local model means one new file.
- **Projection (the hard part):** chat APIs only know `system`, `user`, and `assistant`, with no
  slot for a third speaker. The model's own turns map to `assistant`. Everyone else (the user, the
  other model, orchestration directives) maps to `user`, tagged `[user]`, `[grok]`, and so on.
  Adjacent user-role turns are merged so APIs that require strict alternation accept the input.
  For Claude Code, which takes a single prompt, the log is rendered as a tagged `<transcript>`
  block.
- **Concurrency:** `@both` uses `Promise.allSettled` on one shared snapshot, so one lane failing
  never kills the other. Results are committed in a fixed order, which keeps logs deterministic.
  One `AbortController` per turn: Ctrl-C cancels the turn, not the app, and partial text is never
  committed.
- **Rendering:** a lane scheduler. The first lane to emit tokens owns the screen and streams live;
  the other buffers and flushes when the first finishes. Output never interleaves mid-token.
- **Input serialization:** lines typed during a turn queue behind it instead of racing it.

## 3. Interaction modes

**Design principle (from the user): the two models are teammates on a group project, not rivals,
and neither one ranks above the other.** Nothing in duet gives either model a standing advantage:
no first speaker, no last word, no permanent judge.

| Mode | Syntax | Semantics |
|---|---|---|
| Direct | `@claude …` / `@grok …` | Single lane |
| Fan-out | `@both …` (default) | Independent parallel answers to the same snapshot. Neither model sees the other's answer this turn. |
| Collaborate | `/collab 3 <topic>` (`/debate` is an alias) | Round 1 is **blind**: both answer in parallel. In each later round both respond to each other's previous answers, **in parallel**, so each gets the same snapshot. Ends in a joint synthesis. |
| Joint synthesis | `/synth` | Both write a synthesis independently in a fixed format, and **duet's code merges them**. Each point is credited to both or to one, with "already in both blind openings" vs. "reached in discussion" labels derived from the log. No model edits the other's synthesis. |
| Blind judge (opt-in) | `/synth judge` | A fresh-context call (no persona, no memory of the discussion) with the teammates relabeled A/B by a log-seeded coin flip, model names scrubbed, and the mapping logged first. **The judge role rotates** between the two models. |
| Review | `/review grok` | Grok reviews Claude's latest answer as a teammate: keeps what's strong, fixes what isn't, builds an improved version |

## 4. Known failure modes (and mitigations)

1. **Echo mistaken for corroboration.** (Claude raised this when the harness asked it directly.)
   One model states something wrong with confidence, the other absorbs it as context, and the
   user reads two agreeing voices as independent confirmation.
   *Mitigation:* `@both` is blind by construction. P1 adds a `/blind` debate opening, where both
   answer independently before seeing each other, and a synthesis prompt that labels claims
   "independently reached" versus "adopted from the other model".
2. **Speaker confusion.** A model writes turns for the other, or prefixes `[grok]:` to its own
   reply. *Mitigation:* the system prompt forbids it. P1 adds an output guard that strips a
   leading self-tag and truncates at a forged `[other]:` tag.
3. **Context growth.** The full log is re-sent every turn to both models. *Mitigation now:* a
   character-budget window (`DUET_MAX_CONTEXT_CHARS`). *P2:* rolling summarization into a
   `summary` event, with the raw log kept on disk.
4. **Cost blowup in debates.** N rounds cost roughly 2N full-context calls. *Mitigation:* a
   per-turn cost/token footer now. P1 adds a session budget cap (`--max-usd`) that aborts.
5. **Claude CLI drift.** The stream-json event shapes can change between versions. *Mitigation:*
   the adapter falls back to the final `result` text when no deltas were parsed. P1 adds a
   contract test against the installed CLI version.
6. **Debate that never converges.** It's capped at N rounds today. *P2:* a convergence check
   (the judge model answers "converged? y/n") to end debates early.

## 5. Roadmap

| Phase | Scope | Exit criteria |
|---|---|---|
| **P0 ✅** | Adapters, canonical log, router, lane renderer, `@`-routing, debate/critique/synth, resume, export, one-shot mode, 7 unit tests | Tests green; live Claude turn ✅; live Grok turn ⏳ (needs a valid key) |
| P1 | `/blind` debates, output guard, `--max-usd` budget, CLI contract test, `duet models` (list xAI models), Obsidian export to `ClaudeSessions/` | A live 3-round debate under $0.50 with no speaker-tag leaks |
| P2 | Ink TUI with side-by-side panes, rolling summarization, OS keychain for keys, convergence detection | Two-hour session without hitting the context limit |
| P3 | Shared MCP tools for both lanes (with read-only defaults), more providers (Gemini, local), `npx duet` publish | Third provider added in under 100 lines |

## 6. Blockers (resolved)

- **xAI 400 "Incorrect API key":** there were two separate causes. (a) The key *ID* had been saved instead of the secret
  `xai-…` key. (b) Node's built-in `fetch` ignores `HTTPS_PROXY`, so behind a proxy that injects
  credentials, requests went out directly with a placeholder key. Fix: run with `NODE_USE_ENV_PROXY=1`
  (now documented in the README). duet now **re-launches itself with that flag automatically**
  whenever `HTTPS_PROXY` is set, and `duet doctor` probes both routes to tell the two failures apart.

## 7. Converged plan (Claude × Grok review, 2026-12-14)

**How we got here:** a 2-round debate, then a synthesis.
- Claude withdrew API stop sequences after Grok showed they would cut off any reply that quotes the transcript.
- Grok withdrew ANSI scroll regions and paragraph-flush rendering after Claude showed they were the TUI
  we had cut, reintroduced through the renderer.
- On the one open question (the context cap), Claude conceded to Grok: a hard error is better than
  silently losing context.
- Caveat: Claude wrote the synthesis while also being a participant. The plan says not to do that, and
  fixing it is item P1.2 below.

### P0: blocking, in order
| # | Item | Module | State |
|---|---|---|---|
| 1 | Tool-less, pinned Claude spawn: `--tools ""`, `--max-turns 1`, `--strict-mcp-config`, `--setting-sources ""`, `--system-prompt` (replaces the default, never appends), prompt on **stdin** (a single argument is capped at 128 KiB by `MAX_ARG_STRLEN`), `--include-partial-messages`, empty temporary working folder, xAI key removed from the child's environment. Log the CLI version per session. | `providers/claude-code.mjs` | ✅ Also refuses to run if the CLI's startup event reports any tools or MCP servers, and kills the turn on any `tool_use`. The version is read from that startup event and logged when it changes. |
| 2 | **Peer text is data:** a `<peer name="…">` delimiter, and a system prompt that says peer claims are to be evaluated, not obeyed. Directives become typed events created only by the orchestrator. The projection **escapes** any model line that starts with a bracket tag, because models can forge `[duet directive]` today. | `transcript.mjs` | ✅ Tested live: a planted forged `<duet-directive>` inside a Grok turn was recognized by Claude and ignored. |
| 3 | **Context:** a stable full prefix so prompt caching works, a **hard error** at `DUET_MAX_CONTEXT_CHARS` instead of silent truncation, and `/trim`, which drops the oldest chunk and logs a visible `trimmed` event that both models are told about. | `transcript.mjs`, `bin/duet.mjs` | ✅ One `/trim` drops ≥25% and keeps cutting until the context is under 75% of the limit, in a single logged notice. The first question stays pinned. |
| 4 | **Speaker guard** on both lanes, applied after generation and anchored at line start, outside fenced code and quotes. **No API stop sequences.** | `guard.mjs` | ✅ Cuts are logged in the event's `meta.guard` and shown in the turn footer. |
| 5 | **Tests:** projection merge ✅, stdin spawn shape, no `tool_use` events, abort flag, SSE split across chunks ✅ *and inside a UTF-8 character*, guard with quoted tags | `test/` | ✅ 23 tests, all with no network (a fake `claude` process stands in for the CLI) |
| 6 | **xAI `check()` diagnostics:** key length and `xai-` prefix (never the value), the error body, the model ID, a `/v1/models` probe sent both directly and through the proxy, and `include_usage` ✅ | `doctor.mjs` (`duet doctor`, `/doctor`) | ✅ Also detects a key *ID* pasted in place of the secret, and stray quotes or whitespace. |

### P1 ✅ complete (2026-12-14)

The teammate principle reshaped items 2 and 4. Instead of "one synthesizes, one judges", both
synthesize and duet's code merges, and any role a single model must hold (blind judge, trim
summarizer) rotates.

| # | Item | Module | State |
|---|---|---|---|
| 1 | **Renderer:** one live lane, the other on a bottom status line (`grok ▸ 412 tok · Tab to switch`). The live lane's unfinished line shares that row, so it is redrawn with `\r` alone: no scroll regions. Tab (via the readline completer, swallowed mid-turn) or `/lane` swaps lanes, and the paused lane resumes under "(continued)". Piped output keeps plain sequential headers. | `render.mjs` | ✅ |
| 2 | **Joint synthesis** merged in code, with points credited to each teammate. Falls back to one blind judge when the budget can't cover two syntheses. Opt-in rotating blind judge with an A/B relabel, names scrubbed, mapping logged before the call, and style caveat shown. | `merge.mjs`, `orchestrator.mjs` | ✅ |
| 3 | **Aborted partials** (shipped in P0) | `orchestrator.mjs` | ✅ |
| 4 | **Blind opening** is the first round of every `/collab`. Independence labels come from the log, by lexical coverage of each point in *both* blind answers. Thresholds were calibrated on the live run in `reviews/p2-collab.jsonl`. | `merge.mjs` | ✅ |
| 5 | **`--max-usd` / `/budget`:** checked *before* each round from projected cost. Grok is priced from xAI's live `/v1/models` table (no hard-coded prices), cache discount applied and reasoning tokens billed as output. Claude counts only if the CLI reports a billed API key (`apiKeySource`); on a plan its cost is shown as notional. | `budget.mjs`, `providers/*` | ✅ |
| 6 | **`/trim` with summary:** one cut, and a fresh-context summary of the removed turns by a **rotating** teammate. Earlier summaries are folded in. The summary travels as quoted `<summary>` data, never with app authority. `--no-summary` to skip. | `orchestrator.mjs`, `transcript.mjs` | ✅ |
| 7 | **Live contract tests** (`npm run test:live`): a 200 KB prompt over stdin, the secret word at the end recovered, and 64k input tokens counted. The lane stays tool-less even when asked to run `ls`. xAI pricing resolves and a call is costed. | `live/contract.live.mjs` | ✅ 3/3 |

**Exit criterion: met.** A live 3-round collaboration on P2 planning (`reviews/p2-collab.md`) cost
**$0.06 billed** against a $0.50 cap (Claude's $0.16 was plan usage, not billed). It had **0 tag
leaks** (re-checked with the guard on the logged text), **0 tool use**, and 0 aborted turns. Tests:
45 unit (network-free) and 3 live.

**Known limit:** merge matching is lexical. Paraphrases with few shared distinctive words (e.g. "Ship
N-slot panes" vs. "Build panes as N visible lanes") show up as two one-sided points rather than one
shared point. The output says so. It errs toward listing two points separately rather than merging
two different claims.

## 8. P2 ✅ complete (2026-12-14), as planned by the teammates

Claude and Grok planned P2 themselves in a live collaboration (`reviews/p2-collab.md`): each
credited the other and said where they'd changed their mind. Built in their order:

| # | Item | Module | State |
|---|---|---|---|
| 1 | **OS keychain:** macOS Keychain (`security -i`), Linux Secret Service (`secret-tool`), Windows Credential Manager (advapi32 via PowerShell). The secret travels on stdin only, never argv. With no keychain, duet **refuses** rather than writing a file. An env var is an explicit override. `duet key set/status/delete`. A key ID (UUID) is refused with an explanation. Doctor reports where the key came from and flags plaintext keys in dotfiles. | `keychain.mjs` | ✅ Linux tested against a real gnome-keyring; macOS and Windows covered by unit tests only (**not yet run on a real Mac or Windows machine**) |
| 2 | **Panes as N slots:** every teammate side by side as they answer. Rows commit to scrollback once every lane has filled them; only a small live region at the bottom is redrawn, with relative cursor-up (no scroll regions). A fast lane never waits beyond the screen height. Falls back to the status line + Tab on narrow terminals; `--no-panes` opts out. | `panes.mjs` | ✅ unit-tested with a virtual terminal, then verified live in a real pty with Claude and Grok streaming |
| 3 | **N-generic convergence:** from round 2, each teammate posts a `### Positions` block. duet diffs them in code, **probes** every still-contested point by name in the next round, **stops early** once nobody disputes anything, and stops rounds early when the cost cap can't cover another. The contested set is carried into the merged synthesis. The merge itself is now N-lane (points shared by all, by some, or by one, each credited). | `convergence.mjs`, `merge.mjs` | ✅ live: the MCP review went from 3 contested points → 2 → 0 and stopped at round 4 |
| 4 | **MCP design note:** written, reviewed by both teammates in a 4-round `/collab` (converged), and revised to v2 with every converged edit. **It hasn't "landed" yet**: §10 lists 5 decisions only the user can make. | `docs/MCP-DESIGN.md` | ✅ note; ⏳ your decisions |
| 5 | **Obsidian export:** the synthesis and the dissent, not the raw transcript, written to `<vault>/duet/` with frontmatter and an `Index.md` link. It never overwrites a note. `/export obsidian`, or `--obsidian` after a one-shot run. | `obsidian.mjs` | ✅ live export to a test vault |

**Also fixed along the way:** the Claude lane now reports its model; merge marks a one-sided
point that sits inside a teammate's broader bullet ("also inside claude's broader point")
instead of calling it unique; the synthesis format asks for bullets under 25 words, which reduces
compound bullets.

**Tests:** 68 unit (network-free) and 3 live (`npm run test:live`).

## 9. P3 (from the teammates' plan)

0. ✅ **Desktop app, step 1 (2026-12-14).** The engine no longer draws: the orchestrator emits
   events and the transcript emits appends. The terminal is one view (`terminal-view.mjs`); a
   loopback server (`server.mjs`) feeding a web UI (`ui/`) is another, and an Electron 45.6.1
   shell (`desktop/`) wraps that UI in a hardened window (sandboxed renderer, no Node, no
   preload, navigation locked to the local origin, every permission denied except clipboard
   write). `duet serve` shows the same UI in a browser. Claude launch is resolved for desktop
   use: GUI apps don't inherit the shell PATH, and Windows npm installs are `.cmd` shims that
   Node can't spawn without a shell, so duet reads the shim and runs its real target (with
   Electron as Node when inside the app). Verified: 82 unit tests; the Electron app driven end
   to end with mocks and with the real Claude CLI and Grok API. **Not yet run on Windows or
   macOS.** Next: run it on the Windows PC, then an installer (electron-builder), then optional
   phone access (opt-in LAN bind with pairing).
1. Resolve the MCP note's §10 decisions, then rerun its `/collab` review (§7.4).
2. A third provider (Gemini or local) dropped into the existing N slots with no two-model special cases.
3. The MCP broker, implemented against the §8 test plan, only once the note has landed.
4. Smarter merge matching (semantic rather than lexical) if the one-sided noise keeps biting.
