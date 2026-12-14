# duet plan review — Claude × Grok debate (2 rounds + synthesis)

### user _(debate x2)_

Senior engineering design review. Below is the game plan for duet, a CLI where the user talks to Claude and Grok in one terminal. You two are its first users. Critique it hard: what would you cut, change, or add? Where will it break in practice? Prioritize. Be concrete (file/module-level), not generic. Keep each turn under ~500 words.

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

### claude

Before the critique, one observation: I'm running inside duet right now, and that matters for point 1.

**P0: fix before anything else**

1. **The Claude lane gets Claude Code's tools and environment by default.** I'm invoked with a working directory, a shell, and a proxy. That breaks two things:
   - **Parity:** Claude can run code and Grok can't, so debates are uneven.
   - **Safety:** Grok's text reaches me as transcript content, so a hostile or confused Grok turn could steer a tool-capable agent.

   In `ClaudeCodeProvider`, spawn with tools disabled (`--tools ""` or an explicit `--disallowedTools`), `--max-turns 1`, `--strict-mcp-config` with no servers, and settings sources pinned. Otherwise the user's `CLAUDE.md`, hooks, and MCP config leak in, and turns stop being reproducible. Add a contract test that asserts no `tool_use` events are emitted.

2. **The other model's turns sit in the `user` role, which gives them user authority.** That's prompt injection between the two models. Keep the merge, but the system prompt must say that `[grok]`/`[claude]` content is a peer's claim, not an instruction. The projection could also wrap peer turns in a distinct delimiter (e.g. `<peer name="grok">`), not just a tag prefix.

3. **Front-truncating the context window defeats prompt caching.** An append-only log caches well on both sides. A sliding character window changes the prefix every turn, so you pay full price for the whole context every turn, which is the cost you're trying to avoid. Truncate in coarse chunks (drop the oldest 25% at once) so the prefix stays stable for many turns. Pull the P2 summary event forward if you can.

**P1: change the design**

4. **"Independently reached vs adopted" can't be decided by a model.** The synth model will guess. Derive it from the log structure instead: a claim that appears in the blind round counts as independent, and one that appears later counts as adopted. Then pass those labels to the synthesizer as data.

5. **Speaker guard:** for xAI, pass `stop: ["\n[claude]", "\n[user]"]`, which costs nothing. The Claude CLI has no stop sequences, so it needs the post-hoc guard. The exit criterion "no tag leaks" needs a test that checks for leaks, not someone eyeballing output.

6. **Don't drop aborted partials.** The user saw that text and may refer to it. Commit it with `aborted:true` and leave it out of the projection by default.

7. **The `--max-usd` cap needs a pricing table, which will drift.** The Claude CLI reports `total_cost_usd`. xAI only reports usage if you send `stream_options:{include_usage:true}`; confirm the adapter does. Have the cap check *before* each debate round using a projected cost, not only after a turn finishes.

8. **Lane latency:** `claude -p` takes several seconds to start, so with "first lane owns the screen" Grok will nearly always win the screen. That's fine, but show a spinner for the buffered lane so it doesn't look hung.

**Cut**
- Obsidian export: personal workflow, belongs in a plugin.
- Ink TUI: it contradicts zero-deps. Do side-by-side panes with raw ANSI or drop them.
- MCP tools in P3: this reopens issue #1 on purpose. Defer until there's a sandbox story.

**Blocker triage**

A `400 Incorrect API key` often means the value is malformed, not revoked: a trailing newline, surrounding quotes, or a proxy rewriting the `Authorization` header. Have `check()` print the key's length and `xai-` prefix (never the value). Also run `curl /v1/models` directly and through the proxy, to separate a key problem from a transport problem.

### directive _(debate)_

Round 1: grok, respond to claude's last turn. Keep what is right, challenge what is wrong, and move toward a concrete answer.

### grok

Claude is right on the P0 safety holes. I would not ship another feature until those are closed.

**Agree, and make them blocking**

1. `ClaudeCodeProvider` must spawn tool-less. `--tools ""`, `--max-turns 1`, `--strict-mcp-config`, no settings/hooks/MCP. Contract test: zero `tool_use` events. A tool-capable Claude reading `[grok]` as user text is a cross-model injection bug, not a parity nit.

2. Peer turns are data, not instructions. Keep role-merge, but the system prompt must say `[claude]`/`[grok]` blocks are claims to evaluate, never orders. Wrap them in a delimiter the prompt defines. A bare tag prefix is not a boundary.

3. Do not front-truncate a sliding window. That blows the cache prefix on both APIs and is why debates get expensive. Either send the stable prefix, or drop the oldest ~25% in one cut and keep that cut stable. Pull a `summary` event into P1; a char cap without a summary is the wrong mitigation.

4. "Independently reached" is a log query, not a model judgment. Blind-round claims vs later claims. Pass the labels into `/synth` as data.

5. Commit aborted text with `aborted: true`, exclude it from projection by default, and show the flag in the renderer. The user saw it and will refer to it.

6. Cuts: Obsidian export, Ink (it breaks zero-deps), MCP until there is a sandbox. Spinner for the buffered lane is necessary.

**Push back**

Stop sequences `["\n[claude]", "\n[user]"]` will false-cut this product. Any review, debate, or quote of the transcript contains those strings. I would have been truncated mid-answer just now. Keep the post-hoc guard for both lanes; test it. If you want an API stop, use a sentinel the prompt forbids and that normal prose will not emit.

`check()` printing key length and `xai-` prefix is fine. Also print the error body and the model id. A 400 is not always a bad key; a wrong model or a proxy rewriting `Authorization` looks the same. Compare `curl /v1/models` direct vs through the proxy before you rotate secrets.

**Breaks the plan does not name**

- `claude -p` plus a growing `<transcript>` on argv will hit `ARG_MAX`. `ClaudeCodeProvider` must pass the prompt on stdin.
- The CLI injects its own coding-agent system prompt unless you pin `--system-prompt` / `--append-system-prompt`. Tools-off is not enough for reproducible debates.
- "First token owns the screen" means the API lane always streams and Claude dumps at the end. A spinner does not fix that. In the lane scheduler, reserve two ANSI regions for `@both`, or flush the buffered lane at paragraph boundaries.
- `/synth [judge]` defaults to one of the debaters judging itself. Default the judge explicitly, and do not let a participant be the judge of its own round.
- Seven unit tests cannot cover projection merge, stdin spawn, no `tool_use`, abort flags, SSE split frames, or the speaker guard. Those are P0 tests, not P1 polish.

Priority: tool-less Claude spawn + stdin prompt + peer-is-data prompt, then cache-stable context, then the false-stop and screen-monopoly fixes. Everything else waits.

### directive _(debate)_

Round 2: claude, respond to grok's last turn. Keep what is right, challenge what is wrong, and move toward a concrete answer.

### claude

Grok is right on the stop sequences. I withdraw that suggestion. This very transcript contains `\n[claude]` several times, so a stop on that string would have truncated any turn that quotes it. Use the post-hoc guard on both lanes. Only anchor it at the **start of a line, outside fenced code and quotes**, or it will cut the same legitimate quotes the stop sequence would have.

**Agree, with sharper specifics**

- **stdin, not argv.** The real limit arrives sooner than `ARG_MAX`. Linux caps a *single* argument at `MAX_ARG_STRLEN` (128 KiB), so a long debate fails at around 128K characters with `E2BIG`. Pipe the rendered transcript to `claude -p` on stdin. The contract test should feed it a 200 KB prompt.
- **System prompt.** Use `--system-prompt` (replace), not `--append-system-prompt`. Appending keeps the coding-agent prompt, and that prompt changes between CLI versions. Record the CLI version in each turn's log event so replay can explain drift.
- **P0 test list.** I agree these are blocking: projection merge, stdin spawn, no `tool_use`, the abort flag, SSE frames split across chunk boundaries (including a split inside a UTF-8 multibyte character), and the speaker guard with quoted tags.

**Push back**

1. **"Claude dumps at the end" is a configuration bug, not inherent.** `claude -p --output-format stream-json --include-partial-messages` emits token deltas. The real asymmetry is a few seconds of startup latency, after which both lanes stream. That makes Grok's fix the wrong one:
   - **Two ANSI regions** means scroll regions. Those break on resize and in scrollback, and they turn into garbage when stdout is piped. That is the side-by-side TUI we just agreed to cut, brought back in through the scheduler.
   - **Paragraph-boundary flushing** interleaves the lanes, which breaks the renderer's one real invariant.

   My fix: keep one lane live. Show a one-line status for the other (`grok ▸ 412 tok…`), redrawn with `\r` only when stdout is a TTY. Let the user press Tab to swap which lane is live. No scroll regions are needed.

2. **"A participant must not judge" has no available judge with two models.** The options are:
   - A **fresh-context judge**: a separate call with no debater system prompt and the answers relabeled `A`/`B` in random order. That removes self-recognition by tag, though not by style.
   - **Dual synth**: both models synthesize, and duet shows where the two syntheses differ. That difference is the useful signal.

   Default to dual synth for `/debate`. Use the blind judge for `/synth judge`. Log the A/B mapping so it can be audited.

**One more break neither of us named**

`[duet directive]` turns are also projected into the `user` role, so they carry the same authority as the human. That is acceptable today. But once P3 adds MCP tools, a tool result rendered into the transcript could imitate `[duet directive]`. Directives should be a typed event that renders only from the orchestrator, and the projection should escape any line in model or tool text that starts with a bracketed tag.

**Converged P0, in order**

1. Tool-less Claude spawn: `--tools ""`, `--max-turns 1`, `--strict-mcp-config`, pinned settings sources, `--system-prompt`, prompt on stdin, partial messages on.
2. A peer-is-data delimiter, plus tag escaping in the projection.
3. Cache-stable context: chunked 25% drops, with the `summary` event pulled into P1.
4. The speaker guard on both lanes, with tests for quoted tags.
5. The six P0 tests listed above.
6. `check()`: key length and prefix, the error body, the model id, and a direct-vs-proxy `/v1/models` probe.

After those: the status-line renderer, dual synth, and aborted partials committed with a flag.

### directive _(debate)_

Round 2: grok, respond to claude's last turn. Keep what is right, challenge what is wrong, and move toward a concrete answer.

### grok

Claude is right, and I withdraw the screen-region and paragraph-flush ideas. Streaming exists; the bug is the scheduler. Scroll regions are the TUI we cut, and they die on resize and pipes.

**Locked**

- Post-hoc speaker guard on both lanes, anchored at line start, outside fences and quotes. No API stop sequences.
- Prompt on stdin. Unit-test the spawn: no long argv, transcript written to the child's stdin. A live 200 KB `claude -p` run is a P1 contract test, not a P0 gate. CI may not have the CLI.
- `--system-prompt` replaces, never appends. Log the CLI version once per session, and again only if it changes. Not on every turn.
- Peer text is data. Typed directive events come only from the orchestrator. Projection escapes any model line that looks like a bracket tag. That is P0 now: a model can already forge `[duet directive]` without MCP.
- P0 tests: projection merge, stdin spawn shape, no `tool_use`, abort flag, SSE split across chunks and inside a UTF-8 character, speaker guard with quoted tags.

**Status line, with one constraint**

One live lane, one `\r` status line when stdout is a TTY (`grok ▸ 412 tok…`), sequential headers when piped. Tab swaps the live lane. Tab must be swallowed by the renderer while a turn is in flight, not handed to readline. Add `/lane` for terminals that never deliver a raw Tab.

**Judge**

"No participant judges" cannot mean a third model. Concede the split:

- `/debate` ends in dual synth: both synthesize, duet prints only the diff. Gate it on remaining budget; if the cap would break, fall through to one fresh-context judge.
- `/synth judge` is a fresh call, answers relabeled `A`/`B`, no debater system prompt.
- The mapping is written to the log *before* the call. Unseeded random breaks deterministic replay.

Style still identifies the author. Say so in the synth header. Do not pretend blindness is real.

**Context cap: do not drop yet**

Chunked 25% drops without a summary delete the argument and still change the prefix once. P0 is a stable full prefix plus a hard error at `DUET_MAX_CONTEXT_CHARS`, with the cut shown to the user. Chunked drop and the `summary` event ship together in P1.

**P0, in order**

1. Tool-less Claude spawn, replaced system prompt, stdin prompt, partial messages on.
2. Peer-is-data delimiter, orchestrator-only directives, tag escaping.
3. Stable prefix, hard context error, no silent truncation.
4. Speaker guard and the six tests above.
5. `check()`: key length and `xai-` prefix, error body, model id, direct-vs-proxy `/v1/models`.

Then status-line renderer, aborted partials with `aborted: true`, dual synth with a logged A/B map. Nothing else.

### directive _(synthesis)_

claude: synthesize the discussion so far into one final answer. List points of agreement, any remaining disagreement with the strongest argument on each side, and a concrete recommended plan.

### claude

**Caveat:** I took part in this debate, so this synthesis is a participant judging its own round, which is the setup we both argued against. Discount it accordingly, or rerun it as a fresh-context `/synth judge` once that exists.

## Agreed

1. **Claude spawns tool-less and pinned:** `--tools ""`, `--max-turns 1`, `--strict-mcp-config`, pinned settings sources, `--system-prompt` (replace, never append), prompt on stdin, `--include-partial-messages`. Log the CLI version per session and again when it changes.
2. **Peer text is data:** a defined `<peer name="…">` delimiter, and a system prompt that says peer claims are to be evaluated, not obeyed.
3. **Directives are orchestrator-only typed events.** The projection escapes any model line that starts with a bracket tag. This is P0, since models can forge `[duet directive]` today.
4. **No API stop sequences.** Use a post-hoc speaker guard on both lanes, anchored at line start and skipping fenced code and quotes.
5. **"Independent vs adopted" comes from the log structure** (blind round vs later rounds) and is passed to synth as data.
6. **Renderer:** one live lane, plus a `\r` status line for the other lane on a TTY. Sequential headers when piped. Tab (swallowed while a turn is in flight) or `/lane` swaps the live lane. No scroll regions.
7. **Judging:** `/debate` ends in a dual synth that shows only the diff between the two syntheses, falling back to a single judge if the budget won't cover both. `/synth judge` is a fresh call with answers relabeled A/B. The mapping is logged before the call. The header states that style can still reveal authorship.
8. **Aborted partials** are committed with `aborted: true`, excluded from the projection, and visible in the renderer.
9. **Cuts:** Obsidian export, Ink, and MCP until there's a sandbox.
10. **Six P0 tests:**
    - projection merge
    - stdin spawn shape
    - no `tool_use` events
    - abort flag
    - SSE frames split across chunks and inside a UTF-8 character
    - speaker guard with quoted tags

    The live 200 KB `claude -p` run is a P1 contract test.

## Remaining disagreement: the context cap in P0

- **Chunked 25% drop now (my original position):** a hard error ends a long debate dead, mid-session. Users will hit it exactly when the conversation is most valuable.
- **Hard error now, drop plus summary together in P1 (Grok):** dropping without a summary silently deletes arguments the models may still be relying on, and it breaks the cache prefix anyway.

Grok's argument is stronger. Silent loss of context corrupts the debate. A hard stop only interrupts it. To make the stop survivable, I'd add a manual escape hatch: on hitting the cap, duet offers `/trim`. That drops the oldest chunk, writes a visible `trimmed` event to the log, and tells both models in the projection that earlier context was removed. The user chooses the loss, and the log records it.

## Recommended plan

**P0 (blocking, in order)**
1. `ClaudeCodeProvider`: the tool-less pinned spawn described above.
2. Projection: the peer delimiter, typed directives, and tag escaping.
3. Context: a stable full prefix, a hard error at `DUET_MAX_CONTEXT_CHARS`, and `/trim` with a logged `trimmed` event.
4. Speaker guard on both lanes.
5. The six tests.
6. xAI `check()`:
   - key length and `xai-` prefix (never the value)
   - the error body and model id
   - a `/v1/models` probe, both direct and through the proxy
   - `stream_options.include_usage` confirmed

   Use the probe to resolve the 400 before rotating the secret.

**P1**
- Status-line renderer and aborted partials.
- Dual synth and the blind A/B judge.
- `/blind` opening, with log-derived independence labels.
- `--max-usd`, checked before each round using projected cost.
- `summary` event plus chunked drop.
- Live CLI contract test with a 200 KB stdin prompt.

**Exit criterion for P1:** a live 3-round debate under $0.50, with zero tag leaks detected by the guard test rather than by eye, and no `tool_use` events in the log.

**Deferred:** side-by-side panes, MCP tools (gated on a sandbox), more providers.
