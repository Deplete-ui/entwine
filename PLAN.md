# duet: game plan

**One terminal, two frontier models.** Talk to Claude and Grok in one window. Address either
one, ask both in parallel, or have them debate and produce one combined answer, all on a single
shared transcript.

Status: **P0 shipped** (this commit). The Claude lane was tested live. The Grok lane is code-complete
and unit-tested, but it hasn't made a live call yet because the xAI key we have is rejected (see Blockers).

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

## 6. Blockers

- **xAI key rejected.** A secret for `api.x.ai` is saved on this cloud environment and is sent in
  the `Authorization` header, but xAI answers `400 Incorrect API key provided`. Check the key at
  console.x.ai (it must be an API key with credits, not your SuperGrok login), then update it in
  the environment's network-secret settings. Locally, just `export XAI_API_KEY=xai-…`.
- **Grok's review of this plan is pending.** Once the key works, the harness runs that review
  itself:
  ```
  duet --debate 2 "Review duet/PLAN.md: what would you cut, change, or add? Where does it break in practice?"
  ```
  Paste in the plan text, or run `/debate` inside the REPL after `@both` shares it.
