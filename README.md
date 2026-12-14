# duet

Claude and Grok in one terminal, on one shared transcript. Zero dependencies, Node ≥ 20.

```bash
# Claude: uses your existing `claude` CLI login (Claude Code must be installed and signed in)
# Grok:   needs an xAI API key from console.x.ai (a SuperGrok plan alone does not include API access)
export XAI_API_KEY=xai-...

node duet/bin/duet.mjs                          # interactive
node duet/bin/duet.mjs "@both compare Rust vs Go for a CLI"   # one-shot
node duet/bin/duet.mjs --debate 2 "monorepo or polyrepo for a 5-person team?"
DUET_MOCK=1 node duet/bin/duet.mjs              # offline demo, no keys
node duet/bin/duet.mjs doctor                   # diagnose CLI, key, proxy, model
```

Inside the REPL: `@claude`, `@grok`, `@both`, `/debate [N] <topic>`, `/critique <claude|grok>`,
`/synth`, `/target`, `/model`, `/trim`, `/doctor`, `/export file.md`, `/history`, `/help`.
Ctrl-C cancels the running turn. The partial reply stays in the log, flagged, but neither model sees it.

**Safety model.** The Claude lane runs the CLI with no tools and no MCP servers. It refuses to start if
the CLI reports any, and it kills the turn on any tool use. Each model sees the other's words inside
`<peer>` blocks, as claims to evaluate rather than instructions. Model text is escaped so it can't forge
a user or app message. A speaker guard trims any reply that starts writing another participant's turn.

| Env var | Default | Purpose |
|---|---|---|
| `XAI_API_KEY` | none | Grok lane |
| `DUET_GROK_MODEL` | `grok-4.7` | xAI model id (`/model grok <id>` at runtime) |
| `DUET_CLAUDE_MODEL` | CLI default | Passed to `claude --model` |
| `DUET_CLAUDE_BIN` | `claude` | Path to the Claude Code CLI |
| `DUET_MAX_CONTEXT_CHARS` | `200000` | Hard context limit. duet stops with an error rather than silently dropping history; `/trim` to continue |

Behind an HTTPS proxy (corporate network, cloud sandbox), duet re-launches itself with `NODE_USE_ENV_PROXY=1`
so Node's `fetch` honors `HTTPS_PROXY`. Set `DUET_NO_REEXEC=1` to opt out.

Sessions are logged to `~/.duet/sessions/*.jsonl`; resume with `--resume <file>`.
Tests: `cd duet && npm test`. Design and roadmap: [PLAN.md](PLAN.md).
