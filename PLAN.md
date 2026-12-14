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
| Grok auth | xAI API (`api.x.ai/v1/chat/completions`, OpenAI-compatible, SSE) | A SuperGrok / X Premium plan **does not include API access**. API credits are billed separately at console.x.ai. Scraping grok.com breaks its terms of service and stops working with every UI change, so we don't do it. |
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

| Mode | Syntax | Semantics |
|---|---|---|
| Direct | `@claude …` / `@grok …` | Single lane |
| Fan-out | `@both …` (default) | Independent parallel answers to the same snapshot. Neither model sees the other's answer this turn. |
| Critique | `/critique grok` | Grok reviews Claude's latest answer and gives an improved version |
| Debate | `/debate 3 <topic>` | Alternating rounds; each model sees the other's last turn. Ends in a synthesis by a judge. |
| Synthesis | `/synth [judge]` | Merges into points of agreement, remaining disagreements with each side's strongest argument, and a plan |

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

### P1
1. **Renderer:** one live lane, plus a `\r` status line for the other (`grok ▸ 412 tok…`) when output is a terminal. Sequential headers when piped. Tab (swallowed while a turn runs) or `/lane` swaps the live lane. **No scroll regions.**
2. **Judging:** `/debate` ends in a **dual synthesis**, where both models synthesize and duet prints only the differences. It falls back to one judge if the budget can't cover both. `/synth judge` is a fresh call with the answers relabeled A/B, and the mapping is logged *before* the call. The header states that writing style can still reveal authorship.
3. **Aborted partials:** committed with `aborted: true`, left out of the projection, and visible in the renderer.
4. **`/blind` opening.** Labels for "independently reached" vs "adopted" are **derived from the log** (blind round vs later rounds) and passed to the synthesis as data, not judged by a model.
5. **`--max-usd`:** checked *before* each round using projected cost. Real dollars for xAI and plan usage for Claude are tracked separately.
6. **`summary` event and chunked drop**, shipped together.
7. **Live contract test:** a 200 KB prompt through `claude -p` on stdin.

**P1 exit criterion:** a live 3-round debate for under $0.50, with zero tag leaks (caught by the guard test, not by reading the output) and zero `tool_use` events in the log.

**Cut:** Obsidian export, Ink TUI (breaks zero-deps), MCP tools until there's a sandbox. **Deferred:** side-by-side panes, more providers.
