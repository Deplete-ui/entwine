# entwine

Claude and Grok as **teammates** in one terminal, on one shared transcript. Neither ranks above the other:
no first speaker, no standing judge. Zero dependencies, Node ≥ 20.

Formerly **duet**. On first start, entwine moves `~/.duet` to `~/.entwine` (with the agents' worktrees),
moves the stored xAI key to its own keychain entry, and still reads `DUET_*` settings.

```bash
# Claude: needs Claude Code installed, and an Anthropic API key from console.anthropic.com (API keys).
#         entwine never uses your Claude subscription login: Anthropic's terms keep those out of
#         third-party apps, so Claude's calls are billed to the API key's account.
# Grok:   needs an xAI API key from console.x.ai (a SuperGrok plan alone does not include API access)
node duet/bin/entwine.mjs key set anthropic        # paste the key (starts with sk-ant-api); stored in your OS keychain
node duet/bin/entwine.mjs key set xai              # paste the secret key (starts with xai-); stored in your OS keychain

node duet/bin/entwine.mjs                          # interactive
node duet/bin/entwine.mjs "@both compare Rust vs Go for a CLI"   # one-shot
node duet/bin/entwine.mjs --collab 4 --max-usd 0.50 --obsidian "monorepo or polyrepo for a 5-person team?"
ENTWINE_MOCK=1 node duet/bin/entwine.mjs              # offline demo, no keys
node duet/bin/entwine.mjs doctor                   # diagnose CLI, key, proxy, model
```

## Desktop app (Electron 45)

The same engine in a window: both teammates stream side by side, the round line shows where a
collaboration stands, past conversations are in the sidebar, and keys, vault and spending cap
are under Settings (the key goes to your OS keychain, never a file).

```bash
cd duet/desktop
npm install        # once: fetches Electron 45.6.1
npm start          # also fetches the Electron binary if npm skipped its install script (npm 11 can)
node ../bin/entwine.mjs serve      # or: the same screen in your browser (prints a private link)
```

Needs Node 20+ (for npm), Claude Code installed on the same machine, and an Anthropic API key
(Settings). Commands Claude runs for you get no API keys: entwine sets Claude Code's
`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`. entwine
finds `claude` even when the app is launched from the Start menu or Finder; if it can't, set
`ENTWINE_CLAUDE_BIN` to its full path. Not yet packaged as an installer.

How it fits together: `src/engine.mjs` runs the conversation and emits events; the terminal
(`src/terminal-view.mjs`) and a loopback-only server (`src/server.mjs`, random per-launch
token, Host/Origin checks, strict CSP) are two views of it. The window (`desktop/main.cjs`) is a
sandboxed page with no Node access that talks only to that server.

Inside the REPL:

| Command | What happens |
|---|---|
| `@claude` / `@grok` / `@both` | Talk to one teammate or both. `@both` answers are blind to each other. |
| `/collab [N] <topic>` | Group project: a blind round 1, then up to N-1 rounds where both answer each other **in parallel**. Each round ends with a Positions block; entwine probes contested points and **stops early once nobody disputes anything**. Then a joint synthesis. |
| `/synth` | Both write a synthesis; **entwine merges them in code** and credits each point, so neither model has the final say |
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
| `XAI_API_KEY` | keychain | Overrides the key stored with `entwine key set xai` (an explicit override; entwine never writes keys to files) |
| `OBSIDIAN_VAULT_PATH` / `ENTWINE_VAULT` | none | Vault for `/export obsidian` (or pass `--vault "<path>"`) |
| `ENTWINE_GROK_MODEL` | `grok-4.7` | xAI model id (`/model grok <id>` at runtime) |
| `ENTWINE_CLAUDE_MODEL` | CLI default | Passed to `claude --model` |
| `ENTWINE_CLAUDE_BIN` | `claude` | Path to the Claude Code CLI |
| `ENTWINE_MAX_USD` | none | Cap on billed spend, checked before each round (same as `--max-usd`) |
| `ENTWINE_GROK_EFFORT` | xAI default | `reasoning_effort` for Grok (`low` is much faster and cheaper) |
| `ENTWINE_MAX_CONTEXT_CHARS` | `200000` | Hard context limit. entwine stops with an error rather than silently dropping history; `/trim` to continue |

Behind an HTTPS proxy (corporate network, cloud sandbox), entwine re-launches itself with `NODE_USE_ENV_PROXY=1`
so Node's `fetch` honors `HTTPS_PROXY`. Set `ENTWINE_NO_REEXEC=1` to opt out.

Sessions are logged to `~/.entwine/sessions/*.jsonl`; resume with `--resume <file>`.
Tests: `cd entwine && npm test` (network-free), `npm run test:live` (real CLI + xAI). Design and roadmap: [PLAN.md](PLAN.md).
