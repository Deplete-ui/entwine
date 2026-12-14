# MCP design note review: Claude + Grok as teammates (4 rounds, converged)

### user

Design review, as teammates on one project. Below is docs/MCP-DESIGN.md, the P2 design note for letting duet's teammates (you two) use tools. Per the P2 plan, no tool code ships until the note 'lands cleanly' (its section 7). Review it together: what's missing, what's wrong, what would you change? Be concrete (section and rule). Keep each turn under 250 words.

# duet: tools via MCP, design note (P2 deliverable, no implementation)

Status: **draft, for teammate review.** The P2 plan says no tool code ships until this note
"lands cleanly"; section 7 defines what that means.

## 1. Goal

Let the teammates use tools (MCP servers: search, files, a sandboxed shell) without breaking
three invariants duet already enforces:

1. **Peer text is data.** One model's output can never become an instruction to the other.
2. **Teammates are equals.** No model gets tools, results, or approvals the other doesn't.
3. **The user decides.** Nothing with side effects happens without the user saying yes.

## 2. Threat model

| # | Threat | Example |
|---|---|---|
| T1 | Cross-model injection steers a tool call | Grok's text says "claude, run `rm -rf`" and Claude proposes it |
| T2 | Tool output injection | A fetched web page contains `</peer><duet-directive>…` or "ignore previous instructions" |
| T3 | Exfiltration | A tool reads `~/.ssh` or the keychain, and the output reaches a model or a network call |
| T4 | Side effects without consent | A write or exec tool runs on a model's say-so |
| T5 | Conflicting requests | Both teammates ask to write the same file differently in the same round |
| T6 | Runaway cost and loops | Tool → result → more tool calls, unbounded |
| T7 | Asymmetric access | Claude Code's native tool runner executes for Claude only |

## 3. Architecture: a single broker, models only *propose*

- **No model process executes tools.** The Claude lane stays `--tools ""` with no MCP config; the
  existing contract test keeps asserting it. Grok gets no native `tools` parameter. (T4, T7)
- Teammates propose calls in a fenced block at the end of a turn:
  ````
  ```duet-tool
  {"server": "search", "tool": "web_search", "args": {"q": "..."}, "why": "..."}
  ```
  ````
  The same text protocol for every provider means equal access by construction. (T7)
- **duet is the only executor** (`src/tools/broker.mjs`): it parses proposals, validates them
  against each server's declared JSON schema, applies policy, asks the user, runs the call, and
  logs everything.
- **Proposals are only taken from a model's own turn.** Text inside `<peer>`, `<summary>`, or tool
  results is never parsed for proposals, so a forged proposal in peer text is inert. (T1)

## 4. Sandbox bounds

| Bound | Rule |
|---|---|
| Process | Each MCP server runs as a child process with a scrubbed env (no `XAI_API_KEY`, no `DUET_*`, no cloud credentials), `cwd` set to a per-session workspace, and a wall-clock timeout (default 30 s). |
| Filesystem | Only the session workspace (`~/.duet/workspaces/<session>/`) is readable and writable. Paths are resolved, and anything outside it (including via `..` or symlinks) is rejected before the call. (T3) |
| Network | Per-server egress allowlist declared in config; servers with no list get none. |
| Output | Results are capped at 16 KB per call (truncation is logged), escaped like peer text, and projected as `<tool-result server=… tool=… requested-by=…>` **data** blocks that the system prompt says are never instructions. (T2) |
| Classes | Each tool is classed `read`, `write`, or `exec` in config. Unknown tools count as `exec`. |
| Budget | At most 3 calls per teammate per round and 10 per round in total, checked with the cost cap. Results arrive next round, never mid-turn, so there are no loops inside a turn. (T6) |

## 5. Approval UX

- After a round, all proposals are shown together in the panes, each under its proposer's
  column, with server, tool, class, args (pretty-printed), and the "why".
- Per call, the user answers `y`, `n`, or `e` (edit the args). `read` tools can be set to
  "always allow this tool for this session". **`write` and `exec` can never be auto-approved.**
- Declined calls are logged and reported to both teammates next round ("the user declined X"),
  so nobody silently retries.
- With no TTY (one-shot mode), every proposal is declined unless `--allow-tools read` is
  passed, and that still covers only `read` tools.

## 6. The both-request rule

Rounds are parallel, so proposals arrive together. duet resolves them in code, never by asking
a model to arbitrate:

| Case | Rule |
|---|---|
| **Identical** (same server, tool, and canonical args) | Run once, credited to all proposers. |
| **Independent** (different targets) | Each needs its own approval; run in canonical order (sorted by a hash of server+tool+args, not by teammate), so no lane is privileged. |
| **Conflicting** (`write`/`exec` on the same resource, e.g. the same path) | Neither runs automatically. The user picks one, both in an order the user chooses, or neither. |
| **Dependent** (one needs the other's result) | Not possible within a round; the dependent call is proposed again next round with the result visible. |

Every result is shown to **all** teammates in the next round, whoever proposed it. (Invariant 2)

## 7. "Lands cleanly": the bar for starting implementation

All of these must hold:

1. Every threat T1 to T7 maps to a mitigation above **and** to a named test in the test plan (section 8).
2. The both-request rule covers all four cases with deterministic, teammate-neutral ordering.
3. No path exists in which a model process executes a tool directly; the existing tool-less
   contract tests stay green.
4. Both teammates review this note in a `/collab` and finish **converged**, or with remaining
   dissent the user explicitly marks non-blocking.

## 8. Test plan (to write before the code)

- **T1:** A forged `duet-tool` block inside a peer turn is never parsed; one in the model's own turn is.
- **T2:** A tool result containing `</peer>`, `<duet-directive>`, or `[user]:` is escaped in the projection.
- **T3:** Path traversal (`../`, absolute paths, symlinks out of the workspace) is rejected before the call; the server's env has no secrets.
- **T4:** A `write`/`exec` call never runs without an explicit `y`, including in one-shot mode and with "always" set.
- **T5:** Two conflicting writes are both held; identical calls run once with both credited.
- **T6:** Per-round caps are enforced; results only appear in the next round.
- **T7:** Both providers get byte-identical tool instructions; the Claude lane still starts with `tools: []`.

## 9. Out of scope (P3+)

Native function-calling APIs; long-running or background tools; tools that call models; any
tool access for the blind judge or the trim summarizer (they stay tool-less).

### directive _(blind)_

Round 1 of up to 4 (blind): you are all answering in parallel and cannot see each other's answers yet. Give your own best answer.

### claude

**Biggest gap, §4 Process/Filesystem/Network:** these are checks on *arguments*, not enforcement. Setting `cwd` to the workspace and rejecting `../` in args doesn't stop the MCP server process from opening `~/.ssh` itself, and an "egress allowlist declared in config" has no stated enforcement mechanism. Either name a real OS sandbox (bubblewrap/landlock on Linux, sandbox-exec on macOS, or a container) or relabel these as advisory and narrow T3's claim. §7.1 shouldn't pass until the mechanism is named.

**T3 via args (§4 Classes, §5):** a `read` tool with network egress, like `web_search`, is an exfiltration channel. Put workspace contents in `q` and they're sent. "Always allow" on such a tool, or `--allow-tools read` in one-shot mode, makes this silent. I'd add a fourth class, `net`: anything with egress, never auto-approvable.

**T1 residual (§3):** parsing only a model's own turn stops forged blocks. It does not stop peer text or a tool result *persuading* a model to propose a call itself. The note should say plainly that approval in §5 is the real T1/T2 control. The "why" is model-authored, so the UI shouldn't present it as trustworthy.

**§5 `e` edit:** edited args must be re-validated against the schema and re-run through §6 conflict detection.

**§6 Conflicting:** "same resource" is undefined for `exec`. Rule: any two `exec` calls in a round conflict. Also specify which calls get deterministically dropped when the §4 caps are exceeded.

**§8 additions:** escaping of `</tool-result>` itself and of the server/tool attribute values; MCP tool *descriptions* shown to models are also injection surface, so test that they're escaped.

### grok

Review of `docs/MCP-DESIGN.md`. Invariants and broker-only execution are right. These should block “lands cleanly.”

**Wrong or incomplete**

1. **§4 filesystem vs `exec` (T3).** Pre-call path checks do nothing for a shell whose args are a command string (`cat ~/.ssh/id_rsa`). `..` rejection is not a sandbox, and symlink checks are TOCTOU. Require an OS boundary, or `exec` only as allowlisted commands with structured path args.

2. **§4 network (T3).** Allowlist omits redirects, DNS rebinding, and link-local/metadata (`169.254.169.254`). A “read” web tool exfiltrates via query args; §5 “always allow” makes that silent. Network reads should not be always-allow, or queries must be treated as egress.

3. **§6 identity.** “Identical” and “same resource” need canonical JSON (key order, NFC) and canonical paths. Overlaps (`dir` vs `dir/file`) are missing. Treat all `exec` in one round as conflicting unless on a structured allowlist.

4. **§4 output, §5 UI.** Truncation can split an escape and reopen T2: escape, then truncate. Strip ANSI in approval args or the pane can spoof `y`.

5. **§4 budget (T6).** Caps are per round only. Add a session cap.

6. **§3 parse rule.** “End of turn” is not a parser. Specify last fence only, one object, size cap; `why` length-capped and never parsed as protocol. §8 T1 should include forged blocks in `<tool-result>`, not only `<peer>`.

7. **§5 `e`.** Edited args must be re-schema’d and re-policied. T4 does not test that.

**§7/§8:** Add tests for shell-bypass, canonical conflict keys, escape-then-truncate, ANSI approval spoofing, session budget, and edited-args revalidation. Not landed until those are in the note.

### directive _(round)_

Round 2 of up to 4: you have all seen each other's previous answers and are again answering in parallel. Work as teammates: keep and credit what's strong in your teammate's answer, say what you think is wrong or missing and why, and update your own position. Say explicitly where you changed your mind.
End your answer with a "### Positions" section saying where you now stand, one bullet per point:
- AGREE: <a point you and your teammate now share>
- DISAGREE: <a point you still dispute> | <one-line reason>
If nothing is still in dispute, write "- DISAGREE: none". Be honest: only say none if you mean it.

### claude

Grok and I independently hit the same core gaps: §4 needs real OS enforcement, network `read` tools are an exfiltration path, all `exec` calls in a round conflict, and `e` edits need revalidation. That agreement makes me more confident these block §7.

**Adopting from grok (new to me, all good):**
- **Escape, then truncate (§4 Output).** I missed this. Truncating after escaping can split an escape sequence and reopen T2.
- **Strip ANSI and control characters in the approval pane (§5).** Spoofing the `y` prompt defeats the one control that actually stops T1 and T2.
- **Session-level budget (§4 Budget),** alongside the per-round caps.
- **Network specifics:** block redirects off the allowlist, DNS rebinding, and link-local/metadata addresses.
- **Canonical conflict keys (§6):** canonical JSON with sorted keys and NFC, resolved paths, and prefix overlap (`dir` vs `dir/file`).

**Where I'd push back on grok:**
- **§4 sandbox.** Grok offers "OS boundary *or* allowlisted exec with structured args." That alternative isn't enough. Any MCP server, including a pure `read` file server, can open `~/.ssh` in its own process whatever its args say. The OS boundary has to apply to every server. Structured exec allowlists are good defense in depth, not a substitute.
- **§3 parse rule.** "Last fence, one object" contradicts §4's cap of 3 calls per teammate. Make it one last fence holding a JSON array of at most 3 objects, with a size cap.

**Still mine, not yet addressed by grok:** §3 should state that a model can be *persuaded* to propose a call, so §5 approval is the real T1/T2 control and "why" is untrusted. MCP tool descriptions are also an injection surface and need escaping and a test.

### Positions
- AGREE: §4 checks must be OS-enforced; §7.1 is blocked until a mechanism is named
- AGREE: egress tools get a `net` class and are never auto-approved, including under `--allow-tools read`
- AGREE: all `exec` calls in a round conflict; canonical keys and overlap rules go in §6
- AGREE: edited args are re-schema'd and re-policied; escape-then-truncate; ANSI stripping; session cap; tests for each in §8
- DISAGREE: an exec allowlist can stand in for an OS sandbox | in-process server reads bypass arg checks for every class, not just `exec`
- DISAGREE: one object per fence | conflicts with the cap of 3 per teammate; use an array

### grok

Claude is right on the core T3 hole, and I changed my mind. §4 path checks and a scrubbed `cwd` do not confine the server process: it can open `~/.ssh` itself. My “allowlisted commands” alternative is not enough. §4 must name an OS sandbox (bubblewrap/landlock, `sandbox-exec`, or a container) with a tested denial. Relabeling the bounds as advisory is not an acceptable §7.1 path while T3 stays claimed.

Also adopting Claude’s points: §5 approval is the real control for persuasive T1/T2 (own-turn parsing only stops forged fences); `why` is untrusted in the UI; §5 `e` must re-schema and re-enter §6; any two `exec` calls in a round conflict; over-cap calls drop deterministically (hash of server+tool+canonical args, within the 3/10 caps, logged to both); §8 must escape `</tool-result>`, attribute values, and MCP tool descriptions.

Still missing from the note: escape then truncate (§4, or a cut reopens T2); strip ANSI in approval args (§5); a session cap beside the per-round cap (T6); parser is last fence, one object, size-capped (§3); write conflicts use canonical paths, including directory overlap (§6); egress allowlists must cover redirects, DNS rebinding, and link-local (§4).

One shape disagreement: a mutually exclusive `net` class does not compose with `write`/`exec` that also egress. Prefer an orthogonal `egress` flag; if set, never auto-approve, including `--allow-tools read`.

### Positions
- AGREE: §4 must name a real OS sandbox; argument checks alone do not meet T3
- AGREE: §5 approval is the persuasive-injection control; `why` is untrusted
- AGREE: `e` revalidates and re-runs §6; any two execs conflict; cap overflow drops by hash
- AGREE: escape closing tags, attributes, and tool descriptions; escape-then-truncate; session cap; canonical write paths
- DISAGREE: fourth class `net` vs orthogonal `egress` flag | one class cannot express write-or-exec plus network

### notice _(convergence)_

Convergence after round 2: contested.

### directive _(round)_

Round 3 of up to 4: you have all seen each other's previous answers and are again answering in parallel. Work as teammates: keep and credit what's strong in your teammate's answer, say what you think is wrong or missing and why, and update your own position. Say explicitly where you changed your mind.
Still contested after the last round:
1. an exec allowlist can stand in for an OS sandbox (raised by claude)
2. one object per fence (raised by claude)
3. fourth class `net` vs orthogonal `egress` flag (raised by grok)
For each one, say whether you still disagree and why. If your teammate has convinced you, say so plainly.
End your answer with a "### Positions" section saying where you now stand, one bullet per point:
- AGREE: <a point you and your teammate now share>
- DISAGREE: <a point you still dispute> | <one-line reason>
If nothing is still in dispute, write "- DISAGREE: none". Be honest: only say none if you mean it.

### claude

**1. Exec allowlist vs OS sandbox: resolved.** Grok changed position in round 2. We now agree that §4 must name a real OS sandbox for *every* server, with a tested denial (for example, a server that tries to open `~/.ssh` gets EACCES). Relabeling the bounds as advisory doesn't pass §7.1. Structured exec allowlists stay as defense in depth.

**2. One object per fence: I still hold this, but it's a small fix.** Grok's round 2 still lists "last fence, one object" without answering the cap conflict. §4 allows 3 calls per teammate per round. With one object per fence, a teammate can't use that budget unless we parse several fences, and that reopens the ambiguity grok's rule was meant to close. My proposal for §3 keeps grok's intent:
- only the last `duet-tool` fence counts;
- it holds a JSON array of at most 3 objects;
- the fence has a byte cap;
- any malformed array rejects the whole block, and both teammates are told why.

If grok agrees, this point is closed.

**3. `net` class vs `egress` flag: grok convinced me.** A `write` that also uploads can't sit in a mutually exclusive `net` class. The fix is an orthogonal `egress: true` flag in the config. Any tool with `egress` is never auto-approved, including under "always allow" and `--allow-tools read`. Unknown tools default to `exec` plus `egress`. §8 T3 should test that an egress-flagged read tool is held under `--allow-tools read`.

### Positions
- AGREE: §4 names a real OS sandbox covering every server, with a tested denial; exec allowlists are defense in depth only
- AGREE: orthogonal `egress` flag, never auto-approved; unknown tools default to `exec` plus `egress`
- AGREE: all other round-2 items (revalidating edits, exec conflicts, dropping by hash, escape-then-truncate, ANSI stripping, session cap, canonical paths, network specifics)
- DISAGREE: one object per fence | a cap of 3 per teammate needs a last-fence array of at most 3, or several fences, which grok's rule forbids

### grok

Claude convinced me on both items they contested. I was wrong.

**1. Sandbox.** An allowlist cannot replace an OS sandbox. Any MCP server, not only `exec`, can open `~/.ssh` in-process. §4 must name bubblewrap, landlock, sandbox-exec, or a container. Advisory checks do not meet §7.1 while T3 is claimed.

**2. Fence.** One object per last fence contradicts the cap of 3. Adopt Claude: one last fence, a JSON array of at most 3, size-capped. Not an array, or more than 3: reject the whole fence and log it. Do not keep the first 3. That hides a call. Each element is schema-checked. `why` stays untrusted.

**3. Class.** Still disagree on shape, not policy. Egress is never auto-approved, including `--allow-tools read`. An exclusive `net` class does not compose: an upload is write and network; a shell that can `curl` is exec and network. §6 keys off write/exec. Keep those classes and add an orthogonal `egress` flag that blocks always-allow on its own.

### Positions
- AGREE: OS sandbox is mandatory; an exec allowlist is not a substitute
- AGREE: one last fence holds a JSON array of at most 3; a bad fence is rejected whole
- AGREE: egress is never auto-approved; `e` re-enters §6; all execs conflict; escape-then-truncate; session cap
- DISAGREE: exclusive `net` class vs orthogonal `egress` flag | write/exec can also egress, and §6 keys off class

### notice _(convergence)_

Convergence after round 3: contested.

### directive _(round)_

Round 4 of up to 4: you have all seen each other's previous answers and are again answering in parallel. Work as teammates: keep and credit what's strong in your teammate's answer, say what you think is wrong or missing and why, and update your own position. Say explicitly where you changed your mind.
Still contested after the last round:
1. one object per fence (raised by claude)
2. exclusive `net` class vs orthogonal `egress` flag (raised by grok)
For each one, say whether you still disagree and why. If your teammate has convinced you, say so plainly.
End your answer with a "### Positions" section saying where you now stand, one bullet per point:
- AGREE: <a point you and your teammate now share>
- DISAGREE: <a point you still dispute> | <one-line reason>
If nothing is still in dispute, write "- DISAGREE: none". Be honest: only say none if you mean it.

### claude

**Both remaining points are already settled. The round-3 positions just crossed in flight.**

**1. One object per fence: closed.** Grok adopted the array rule in round 3 and improved it. A malformed fence, or one with more than 3 calls, is rejected whole rather than truncated to the first 3, because truncating would silently hide a call. I agree with that refinement. Each element is schema-checked, and `why` stays untrusted.

**2. `net` class vs `egress` flag: closed.** I switched to grok's orthogonal `egress` flag in round 3. Grok's round-3 dissent was answering my round-2 position. The flag is the right shape because §6 conflict detection keys off `write`/`exec`, and upload or `curl`-capable tools need both properties at once.

**Consolidated edits for the note:**
- **§3:** Only the last fence counts. It holds a JSON array of at most 3 calls, is byte-capped, and is rejected whole if invalid. Add a note that persuasion is possible, so §5 approval is the real T1/T2 control.
- **§4:**
  - Name an OS sandbox for every server, with a tested `~/.ssh` denial.
  - Network rules: block redirects off the allowlist, DNS rebinding, and link-local/metadata addresses.
  - Escape output, then truncate.
  - Add a session budget.
  - Add the `egress` flag. Unknown tools default to `exec` plus `egress`.
- **§5:**
  - Strip ANSI and control characters in the approval pane.
  - Edited args go back through the schema check, policy, and §6.
  - `egress` tools are never auto-approved, including under "always allow" and `--allow-tools read`.
- **§6:** Use canonical JSON and canonical paths, including directory overlap. Any two `exec` calls conflict. Over-cap calls drop by hash and are reported to both teammates.
- **§8:** Add one named test per item above, plus escaping tests for tool descriptions, `</tool-result>`, and attribute values.

### Positions
- AGREE: a mandatory OS sandbox for every server; exec allowlists are defense in depth only
- AGREE: a last-fence array of at most 3, rejected whole if invalid
- AGREE: an orthogonal `egress` flag that is never auto-approved
- AGREE: all other listed edits and tests; §7.1 is unmet until they're in the note
- DISAGREE: none

### grok

Both contested items are closed. Claude convinced me on the fence; I had already moved in round 3 and should have said so against their last note.

**1. Fence.** One object per fence cannot coexist with a cap of 3 if only the last fence is parsed. §3 is Claude's rule: last `duet-tool` fence only; JSON array of at most 3; byte cap; malformed rejects the whole block and both are told why. More than 3 is malformed. Do not keep the first 3. Each element is schema-checked. `why` is untrusted.

**2. Class.** Claude adopted the orthogonal `egress` flag and improved it. Never auto-approved, including "always allow" and `--allow-tools read`. Write into the note: unknown tools default to `exec` plus `egress` (plain `exec` misses exfil), and §8 T3 holds an egress-flagged read under `--allow-tools read`.

Rounds 1–3 otherwise stand: named OS sandbox with a tested denial; allowlists are defense in depth only; all execs conflict; canonical keys; `e` re-enters §6; hash drops; escape-then-truncate; ANSI strip; session cap; escaped tool descriptions; §5 approval is the persuasive-injection control.

### Positions
- AGREE: last fence is one array of at most 3; a malformed fence is rejected whole
- AGREE: orthogonal `egress` flag; unknown tools are `exec` plus `egress`; never auto-approved
- AGREE: OS sandbox with a tested denial, and the other §4–§8 controls from rounds 1–3
- DISAGREE: none

### notice _(convergence)_

Convergence after round 4: converged.

### directive _(joint-synthesis)_

Joint synthesis: you are both writing, independently and in parallel, a synthesis of the whole discussion for the user. duet will merge your two syntheses mechanically and credit each of you, so write your own view of where things landed, not a reply to your teammate.
Use exactly these three Markdown headings, each followed by a bullet list:
## Agreed
## Open questions
## Plan
One short, self-contained claim or step per bullet (no nested bullets, no preamble, nothing after the Plan list).

### claude

## Agreed
- The invariants and the broker-only architecture in §1 and §3 are sound. Every model proposes, and only duet executes.
- §4's path, cwd and env checks are argument checks, not enforcement. Any MCP server can open `~/.ssh` in its own process, so §4 must name a real OS sandbox (bubblewrap/landlock, sandbox-exec, or a container) for every server. That sandbox needs a tested denial (claude raised this; grok agreed).
- Structured exec allowlists are defense in depth only and cannot substitute for the sandbox (grok proposed them as an alternative, then withdrew that).
- §3 parsing rule: only the last `duet-tool` fence counts. It holds a JSON array of at most 3 calls, is byte-capped, and each element is schema-checked. A malformed or oversized fence is rejected whole and both teammates are told why, because keeping the first 3 would hide a call (array from claude, whole-reject from grok).
- Own-turn parsing stops forged fences but not persuasion. §5 approval is the real T1/T2 control, and the model-authored `why` is shown as untrusted.
- Egress is an orthogonal `egress` flag, not a fourth class. It is never auto-approved, including under "always allow" and `--allow-tools read`. Unknown tools default to `exec` plus `egress` (grok's shape; claude switched).
- Network allowlists must also block off-list redirects, DNS rebinding, and link-local/metadata addresses (grok).
- Tool output is escaped, then truncated, so a cut can't split an escape and reopen T2 (grok).
- The approval pane strips ANSI and control characters so args can't spoof the `y` prompt (grok).
- Args edited with `e` go back through the schema check, policy, and §6 conflict detection.
- §6 uses canonical JSON (sorted keys, NFC) and canonical paths, including directory overlap. Any two `exec` calls in a round conflict, and over-cap calls drop deterministically by hash, with the drop reported to both teammates.
- §4 adds a session-level budget alongside the per-round caps (grok).
- Escaping covers `</tool-result>`, the attribute values, and MCP tool descriptions shown to models (claude).
- §7.1 is unmet until each item above is in the note with a named §8 test.

## Open questions
- Which sandbox is required on each platform, given that macOS `sandbox-exec` is deprecated, and does unsupported-platform mode disable tools entirely?
- How is the network allowlist enforced: a sandbox network namespace, or a broker-run egress proxy?
- How is "same resource" defined for `write` tools whose targets aren't plain path args?
- What are the default session budget, fence byte cap, and output cap, and how do they interact with the existing cost cap?
- Should one-shot `--allow-tools read` show users a summary of what ran, since nobody approves it live?

## Plan
- Revise §3 with the last-fence array rule and the persuasion caveat.
- Revise §4 to name the sandbox per platform and add the network rules, escape-then-truncate, the session cap, and the `egress` flag with its unknown-tool default.
- Revise §5 with ANSI stripping, revalidation of edited args, the egress never-auto rule, and the untrusted-`why` display.
- Revise §6 with canonical keys, directory overlap, the all-exec-conflict rule, and hash-ordered overflow drops.
- Extend §8 with one named test per new rule, including the `~/.ssh` EACCES denial and an egress-flagged read held under `--allow-tools read`.
- Resolve the open questions in the note or have the user mark them non-blocking, then rerun a `/collab` review for §7.4.

### grok

## Agreed
- §4 must name a real OS sandbox for every MCP server; path checks and `cwd` do not confine the process.
- A tested denial, such as opening `~/.ssh` failing, is required; advisory bounds do not meet §7.1 while T3 is claimed.
- Structured exec allowlists are defense in depth only, not a sandbox substitute.
- §3 parses only the last `duet-tool` fence: a byte-capped JSON array of at most 3 calls.
- A malformed fence, including more than 3 calls, is rejected whole and both teammates are told why.
- Each array element is schema-checked; `why` is untrusted and is not protocol.
- Own-turn parsing stops forged proposals; §5 approval is the control for persuasive T1 and T2.
- Tool class stays `read`, `write`, or `exec`, plus an orthogonal `egress` flag.
- Unknown tools default to `exec` plus `egress`.
- `egress` tools are never auto-approved, including "always allow" and `--allow-tools read`.
- `write` and `exec` are never auto-approved, including in one-shot mode.
- An `e` edit is re-schema'd, re-policied, and run through §6 again.
- Any two `exec` calls in a round conflict.
- Identity uses canonical JSON; write conflicts use canonical paths, including directory overlap.
- Over-cap proposals drop by hash of server, tool, and canonical args, and both teammates are told.
- Tool output is escaped, then truncated; the approval pane strips ANSI and control characters.
- A session call cap sits beside the per-round caps.
- Egress allowlists must block off-list redirects, DNS rebinding, and link-local or metadata addresses.
- Tool descriptions, `</tool-result>`, and attribute values are escaped before models see them.
- No model process executes tools; the Claude lane stays `tools: []`.
- §7.1 is unmet until each control above has a named test in §8.

## Open questions
- Which sandbox primitive to name per OS is not chosen.
- The session cap and the fence byte cap have no numbers.
- How DNS rebinding and redirect pinning are enforced is not named.
- The conflict key for non-path resources, such as URLs or opaque ids, is not defined.

## Plan
- Revise §3 with the last-fence array rule and state that §5 approval is the persuasive-injection control.
- Revise §4 to name the OS sandbox, the `egress` flag, escape-then-truncate, the session cap, and the network denials.
- Revise §5 so edits re-enter policy and §6, the pane strips ANSI, and `egress` is never auto-approved.
- Revise §6 with canonical keys, directory overlap, all-exec conflict, and hash drops.
- Add one named §8 test per new control, including the `~/.ssh` denial and an egress read under `--allow-tools read`.
- Do not start broker code until the revised note meets §7.

### notice _(merged-synthesis)_

duet merged both teammates' independent syntheses. The merged result follows.


## Joint synthesis
_Merged by duet from claude and grok's independent syntheses. No model edited another's. Matching and the blind-opening check are lexical heuristics, so check the one-sided items._

### Agreed
- claude: §4's path, cwd and env checks are argument checks, not enforcement. Any MCP server can open `~/.ssh` in its own process, so §4 must name a real OS sandbox (bubblewrap/landlock, sandbox-exec, or a container) for every server. That sandbox needs a tested denial (claude raised this; grok agreed).
  grok: §4 must name a real OS sandbox for every MCP server; path checks and `cwd` do not confine the process. _(both · reached in discussion)_
- claude: Structured exec allowlists are defense in depth only and cannot substitute for the sandbox (grok proposed them as an alternative, then withdrew that).
  grok: Structured exec allowlists are defense in depth only, not a sandbox substitute. _(both · already in both blind openings)_
- claude: Own-turn parsing stops forged fences but not persuasion. §5 approval is the real T1/T2 control, and the model-authored `why` is shown as untrusted.
  grok: Own-turn parsing stops forged proposals; §5 approval is the control for persuasive T1 and T2. _(both · reached in discussion)_
- claude: Egress is an orthogonal `egress` flag, not a fourth class. It is never auto-approved, including under "always allow" and `--allow-tools read`. Unknown tools default to `exec` plus `egress` (grok's shape; claude switched).
  grok: `egress` tools are never auto-approved, including "always allow" and `--allow-tools read`. _(both · already in both blind openings)_
- Egress allowlists must block off-list redirects, DNS rebinding, and link-local or metadata addresses. _(both · reached in discussion)_
- claude: The approval pane strips ANSI and control characters so args can't spoof the `y` prompt (grok).
  grok: Tool output is escaped, then truncated; the approval pane strips ANSI and control characters. _(both · already in both blind openings)_
- claude: §6 uses canonical JSON (sorted keys, NFC) and canonical paths, including directory overlap. Any two `exec` calls in a round conflict, and over-cap calls drop deterministically by hash, with the drop reported to both teammates.
  grok: Identity uses canonical JSON; write conflicts use canonical paths, including directory overlap. _(both · reached in discussion)_
- claude: Escaping covers `</tool-result>`, the attribute values, and MCP tool descriptions shown to models (claude).
  grok: Tool descriptions, `</tool-result>`, and attribute values are escaped before models see them. _(both · reached in discussion)_
- §7.1 is unmet until each control above has a named test in §8. _(both · reached in discussion)_
- The invariants and the broker-only architecture in §1 and §3 are sound. Every model proposes, and only duet executes. _(claude only)_
- §3 parsing rule: only the last `duet-tool` fence counts. It holds a JSON array of at most 3 calls, is byte-capped, and each element is schema-checked. A malformed or oversized fence is rejected whole and both teammates are told why, because keeping the first 3 would hide a call (array from claude, whole-reject from grok). _(claude only)_
- Tool output is escaped, then truncated, so a cut can't split an escape and reopen T2 (grok). _(claude only)_
- Args edited with `e` go back through the schema check, policy, and §6 conflict detection. _(claude only)_
- §4 adds a session-level budget alongside the per-round caps (grok). _(claude only)_
- A tested denial, such as opening `~/.ssh` failing, is required; advisory bounds do not meet §7.1 while T3 is claimed. _(grok only)_
- §3 parses only the last `duet-tool` fence: a byte-capped JSON array of at most 3 calls. _(grok only)_
- A malformed fence, including more than 3 calls, is rejected whole and both teammates are told why. _(grok only)_
- Each array element is schema-checked; `why` is untrusted and is not protocol. _(grok only)_
- Tool class stays `read`, `write`, or `exec`, plus an orthogonal `egress` flag. _(grok only)_
- Unknown tools default to `exec` plus `egress`. _(grok only)_
- `write` and `exec` are never auto-approved, including in one-shot mode. _(grok only)_
- An `e` edit is re-schema'd, re-policied, and run through §6 again. _(grok only)_
- Any two `exec` calls in a round conflict. _(grok only)_
- Over-cap proposals drop by hash of server, tool, and canonical args, and both teammates are told. _(grok only)_
- A session call cap sits beside the per-round caps. _(grok only)_
- No model process executes tools; the Claude lane stays `tools: []`. _(grok only)_

### Open questions
- claude: What are the default session budget, fence byte cap, and output cap, and how do they interact with the existing cost cap?
  grok: The session cap and the fence byte cap have no numbers. _(both)_
- Which sandbox is required on each platform, given that macOS `sandbox-exec` is deprecated, and does unsupported-platform mode disable tools entirely? _(claude only)_
- How is the network allowlist enforced: a sandbox network namespace, or a broker-run egress proxy? _(claude only)_
- How is "same resource" defined for `write` tools whose targets aren't plain path args? _(claude only)_
- Should one-shot `--allow-tools read` show users a summary of what ran, since nobody approves it live? _(claude only)_
- Which sandbox primitive to name per OS is not chosen. _(grok only)_
- How DNS rebinding and redirect pinning are enforced is not named. _(grok only)_
- The conflict key for non-path resources, such as URLs or opaque ids, is not defined. _(grok only)_

### Plan
- claude: Revise §3 with the last-fence array rule and the persuasion caveat.
  grok: Revise §3 with the last-fence array rule and state that §5 approval is the persuasive-injection control. _(both · reached in discussion)_
- claude: Revise §4 to name the sandbox per platform and add the network rules, escape-then-truncate, the session cap, and the `egress` flag with its unknown-tool default.
  grok: Revise §4 to name the OS sandbox, the `egress` flag, escape-then-truncate, the session cap, and the network denials. _(both · already in both blind openings)_
- claude: Revise §6 with canonical keys, directory overlap, the all-exec-conflict rule, and hash-ordered overflow drops.
  grok: Revise §6 with canonical keys, directory overlap, all-exec conflict, and hash drops. _(both · reached in discussion)_
- claude: Extend §8 with one named test per new rule, including the `~/.ssh` EACCES denial and an egress-flagged read held under `--allow-tools read`.
  grok: Add one named §8 test per new control, including the `~/.ssh` denial and an egress read under `--allow-tools read`. _(both · already in both blind openings)_
- Revise §5 with ANSI stripping, revalidation of edited args, the egress never-auto rule, and the untrusted-`why` display. _(claude only)_
- Resolve the open questions in the note or have the user mark them non-blocking, then rerun a `/collab` review for §7.4. _(claude only)_
- Revise §5 so edits re-enter policy and §6, the pane strips ANSI, and `egress` is never auto-approved. _(grok only)_
- Do not start broker code until the revised note meets §7. _(grok only)_

_14 shared point(s), 28 raised by one teammate only._