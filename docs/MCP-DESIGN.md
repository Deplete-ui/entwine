# duet: tools via MCP, design note (P2 deliverable, no implementation)

Status: **v2: revised after the teammates' review** (a 4-round `/collab`, converged, transcript in
`reviews/mcp-design-review.md`). The P2 plan says no tool code ships until this note "lands
cleanly" (section 7). **It has not landed yet:** section 10 lists the open decisions that need
the user's call.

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
- **Parsing (v2):** only the **last** `duet-tool` fence in a model's **own** turn counts. It holds a
  JSON **array of at most 3 calls** and is byte-capped (default 4 KB). Each element is checked
  against the server's schema. A malformed fence, including more than 3 calls, is **rejected
  whole** (keeping the first 3 would silently hide a call), and every teammate is told why.
  Text inside `<peer>`, `<summary>`, or `<tool-result>` is never parsed, so forged fences there
  are inert. (T1)
- **Persuasion is still possible (v2).** Own-turn parsing stops *forged* proposals, but peer text
  or a tool result can still *talk* a model into proposing a call. **§5 approval is the real
  control for T1 and T2.** The model-authored `why` is untrusted and shown as such.

## 4. Sandbox bounds

| Bound | Rule |
|---|---|
| **OS sandbox (v2, mandatory)** | Every server, of every class, runs inside a real OS sandbox: Linux bubblewrap and landlock, a macOS sandbox profile, or a container on Windows (or where no native option exists). The filesystem and network rules below are **enforced by the sandbox**; argument checks are defense in depth only, because any server can open `~/.ssh` in its own process whatever its args say. Each platform needs a tested denial: a server that opens `~/.ssh` gets EACCES. No sandbox available means tools are disabled. (T3) |
| Process | Each MCP server runs as a child process with a scrubbed env (no `XAI_API_KEY`, no `DUET_*`, no cloud credentials), `cwd` set to a per-session workspace, and a wall-clock timeout (default 30 s). |
| Filesystem | Only the session workspace (`~/.duet/workspaces/<session>/`) is readable and writable. Paths are resolved, and anything outside it (including via `..` or symlinks) is rejected before the call. (T3) |
| Network | Per-server egress allowlist, enforced by the sandbox. Redirects off the allowlist, DNS rebinding (the host is resolved once and pinned), and link-local and metadata addresses (`169.254.0.0/16`, `fe80::/10`) are blocked. Servers with no list get no network. |
| Output | Results are **escaped first, then truncated** to 16 KB (a cut must not split an escape and reopen T2), with truncation logged. They are escaped like peer text, including `</tool-result>` and the attribute values, and projected as `<tool-result server=… tool=… requested-by=…>` **data** blocks that the system prompt says are never instructions. (T2) |
| Classes | Each tool is classed `read`, `write`, or `exec` in config, **plus an orthogonal `egress` flag** for any tool that can reach the network (an upload is `write` plus `egress`; a shell that can `curl` is `exec` plus `egress`). Unknown tools default to **`exec` plus `egress`**. |
| Tool descriptions | MCP tool names and descriptions shown to models are server-controlled text: they get the same escaping as tool results. |
| Budget | At most 3 calls per teammate per round, 10 per round, and **a session cap** (default 50), all checked alongside the cost cap. Over-cap calls are dropped deterministically, by a hash of server, tool, and canonical args, and every teammate is told. Results arrive next round, never mid-turn, so there are no loops inside a turn. (T6) |

## 5. Approval UX

- After a round, all proposals are shown together in the panes, each under its proposer's
  column, with server, tool, class, args (pretty-printed), and the "why".
- Args and `why` are shown with **ANSI and control characters stripped**, so a proposal can't
  draw a fake prompt or a fake `y`. `why` is labeled as model-written.
- Per call, the user answers `y`, `n`, or `e` (edit the args). **Edited args go back through
  schema validation, policy, and §6 conflict detection.** A `read` tool *without* `egress` can be
  set to "always allow this tool for this session". **`write`, `exec`, and anything with `egress`
  can never be auto-approved.**
- Declined calls are logged and reported to both teammates next round ("the user declined X"),
  so nobody silently retries.
- With no TTY (one-shot mode), every proposal is declined unless `--allow-tools read` is
  passed, and that still covers only `read` tools without `egress`.

## 6. The both-request rule

Rounds are parallel, so proposals arrive together. duet resolves them in code, never by asking
a model to arbitrate:

| Case | Rule |
|---|---|
| **Identical** (same server and tool, with the same **canonical args**: JSON with sorted keys, NFC strings, resolved paths) | Run once, credited to all proposers. |
| **Independent** (different targets) | Each needs its own approval; run in canonical order (sorted by a hash of server+tool+args, not by teammate), so no lane is privileged. |
| **Conflicting** | `write` calls on the same canonical path, **or overlapping paths** (`dir` and `dir/file`). **Any two `exec` calls in the same round always conflict.** Neither runs automatically: the user picks one, runs both in an order the user chooses, or runs neither. |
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

- **T1:** A forged `duet-tool` fence inside a peer turn, a summary, or a tool result is never parsed; the last fence in the model's own turn is. A fence with 4 calls, or invalid JSON, is rejected whole and both teammates are told.
- **T2:** A tool result or tool description containing `</tool-result>`, `</peer>`, `<duet-directive>`, `[user]:`, or a quote in an attribute value is escaped. An escape sequence at the 16 KB boundary is not split (escape, then truncate). ANSI and control characters in args never reach the approval pane.
- **T3:** On each platform, a sandboxed server that opens `~/.ssh` gets EACCES; network calls to off-list hosts, redirects off-list, rebinding, and `169.254.169.254` fail; the server's env has no secrets; an `egress`-flagged `read` tool is held under `--allow-tools read`.
- **T4:** A `write`, `exec`, or `egress` call never runs without an explicit `y`, including in one-shot mode and with "always" set. Edited args that fail the schema or create a conflict are re-held.
- **T5:** Two writes to `dir` and `dir/file` are both held; two `exec` calls are both held; identical calls (with different key order) run once, credited to both.
- **T6:** Per-round and session caps are enforced; over-cap drops are deterministic by hash and reported; results only appear in the next round.
- **T7:** Both providers get byte-identical tool instructions; the Claude lane still starts with `tools: []`.

## 9. Out of scope (P3+)

Native function-calling APIs; long-running or background tools; tools that call models; any
tool access for the blind judge or the trim summarizer (they stay tool-less).

## 10. Open decisions (need the user's call before §7 can pass)

Both teammates raised these in the review. The note can't settle them on its own:

1. **Sandbox per platform.** Linux: bubblewrap plus landlock (proposed). macOS: `sandbox-exec` is deprecated but still the only native option; accept it, or require a container? Windows: a container only (WSL2 or Docker), or no tools on Windows at first?
2. **How the network allowlist is enforced:** a sandbox network namespace plus a broker-run egress proxy (proposed: the proxy is the only route out, which also gives DNS pinning), or per-platform firewall rules.
3. **Numbers:** session cap 50 calls, fence 4 KB, output 16 KB per call (proposed). How do these interact with `--max-usd`? (Proposed: tool calls cost $0 but count toward their own caps.)
4. **Conflict keys for non-path resources** (URLs, ticket IDs, database rows): each server declares a `resource` key in its schema (proposed); without one, every `write` from that server conflicts with every other.
5. **One-shot `--allow-tools read`:** print a summary of every call that ran after the session (proposed: yes, always).

Once these are decided, the note gets one more `/collab` review; §7.4 needs it to converge.
