# duet

Claude and Grok as **teammates** in one terminal, on one shared transcript. Neither ranks above the other:
no first speaker, no standing judge. Zero dependencies, Node ≥ 20.

```bash
# Claude: uses your existing `claude` CLI login (Claude Code must be installed and signed in)
# Grok:   needs an xAI API key from console.x.ai (a SuperGrok plan alone does not include API access)
node duet/bin/duet.mjs key set xai              # paste the secret key (starts with xai-); stored in your OS keychain

node duet/bin/duet.mjs                          # interactive
node duet/bin/duet.mjs "@both compare Rust vs Go for a CLI"   # one-shot
node duet/bin/duet.mjs --collab 4 --max-usd 0.50 --obsidian "monorepo or polyrepo for a 5-person team?"
DUET_MOCK=1 node duet/bin/duet.mjs              # offline demo, no keys
node duet/bin/duet.mjs doctor                   # diagnose CLI, key, proxy, model
```

## Desktop app (Electron 45)

The same engine in a window: both teammates stream side by side, the round line shows where a
collaboration stands, past conversations are in the sidebar, and keys, vault and spending cap
are under Settings (the key goes to your OS keychain, never a file).

```bash
cd duet/desktop
npm install        # once: fetches Electron 45.6.1
npm start          # also fetches the Electron binary if npm skipped its install script (npm 11 can)
node ../bin/duet.mjs serve      # or: the same screen in your browser (prints a private link)
```

Needs Node 20+ (for npm), and Claude Code installed and signed in on the same machine. duet
finds `claude` even when the app is launched from the Start menu or Finder; if it can't, set
`DUET_CLAUDE_BIN` to its full path. Not yet packaged as an installer.

How it fits together: `src/engine.mjs` runs the conversation and emits events; the terminal
(`src/terminal-view.mjs`) and a loopback-only server (`src/server.mjs`, random per-launch
token, Host/Origin checks, strict CSP) are two views of it. The window (`desktop/main.cjs`) is a
sandboxed page with no Node access that talks only to that server.

Inside the REPL:

| Command | What happens |
|---|---|
| `@claude` / `@grok` / `@both` | Talk to one teammate or both. `@both` answers are blind to each other. |
| `/collab [N] <topic>` | Group project: a blind round 1, then up to N-1 rounds where both answer each other **in parallel**. Each round ends with a Positions block; duet probes contested points and **stops early once nobody disputes anything**. Then a joint synthesis. |
| `/synth` | Both write a synthesis; **duet merges them in code** and credits each point, so neither model has the final say |
| `/synth judge` | Opt-in neutral review: fresh context, teammates relabeled A/B. The judge role rotates. |
| `/review <claude\|grok>` | One teammate reviews the other's latest answer and builds on it |
| `/trim [--no-summary]` | Drop old context in one logged cut; a rotating teammate writes a summary of what was cut |
| `/budget [usd]` | Show spend (billed vs. Claude-plan notional), or set the cap |
| `/export obsidian` | File the synthesis and the dissent (not the raw transcript) in your Obsidian vault, under `duet/` |
| *(panes)* | On wide terminals every teammate streams **side by side**. On narrow ones, `/lane` or **Tab** switches the live answer. `--no-panes` opts out. |
| `/target`, `/model`, `/doctor`, `/export`, `/history`, `/help` | Housekeeping |

Ctrl-C cancels the running turn. The partial reply stays in the log, flagged, but neither model sees it.

**Safety model.** The Claude lane runs the CLI with no tools and no MCP servers. It refuses to start if
the CLI reports any, and it kills the turn on any tool use. Each model sees the other's words inside
`<peer>` blocks, as claims to evaluate rather than instructions. Model text is escaped so it can't forge
a user or app message. A speaker guard trims any reply that starts writing another participant's turn.

| Env var | Default | Purpose |
|---|---|---|
| `XAI_API_KEY` | keychain | Overrides the key stored with `duet key set xai` (an explicit override; duet never writes keys to files) |
| `OBSIDIAN_VAULT_PATH` / `DUET_VAULT` | none | Vault for `/export obsidian` (or pass `--vault "<path>"`) |
| `DUET_GROK_MODEL` | `grok-4.7` | xAI model id (`/model grok <id>` at runtime) |
| `DUET_CLAUDE_MODEL` | CLI default | Passed to `claude --model` |
| `DUET_CLAUDE_BIN` | `claude` | Path to the Claude Code CLI |
| `DUET_MAX_USD` | none | Cap on billed spend, checked before each round (same as `--max-usd`) |
| `DUET_GROK_EFFORT` | xAI default | `reasoning_effort` for Grok (`low` is much faster and cheaper) |
| `DUET_MAX_CONTEXT_CHARS` | `200000` | Hard context limit. duet stops with an error rather than silently dropping history; `/trim` to continue |

Behind an HTTPS proxy (corporate network, cloud sandbox), duet re-launches itself with `NODE_USE_ENV_PROXY=1`
so Node's `fetch` honors `HTTPS_PROXY`. Set `DUET_NO_REEXEC=1` to opt out.

Sessions are logged to `~/.duet/sessions/*.jsonl`; resume with `--resume <file>`.
Tests: `cd duet && npm test` (network-free), `npm run test:live` (real CLI + xAI). Design and roadmap: [PLAN.md](PLAN.md).
