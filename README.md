# entwine

Claude and Grok as **teammates** in your project folders. Ask either one, ask both, let them
collaborate, debate, review each other, or hand off work. Neither ranks above the other.
A desktop app (Windows, macOS, Linux) and a terminal, on one engine with zero runtime dependencies.

## Install

Download the latest build from [Releases](https://github.com/Deplete-ui/entwine/releases):
`.exe` (Windows), `.dmg` (macOS), `.deb` (Linux). Builds are not code-signed yet:

- **Windows:** SmartScreen says "Windows protected your PC". Choose *More info*, then *Run anyway*.
  The app updates itself.
- **macOS:** the first open is blocked. Open *System Settings → Privacy & Security* and choose
  *Open Anyway*. Unsigned Mac builds can't update themselves: the app tells you when a new
  version is out and links the download.

On first start, setup checks everything below and walks you through what's missing.

## What you need

| | For | Where |
|---|---|---|
| [Git](https://git-scm.com/downloads) | agents working in your folders | |
| An **Anthropic API key** (starts with `sk-ant-api`) | Claude | [https://console.anthropic.com](https://console.anthropic.com/settings/keys) → API keys |
| [Claude Code](https://docs.anthropic.com/en/docs/claude-code/setup) | Claude's agent | installed on the same machine |
| An **xAI API key** (starts with `xai-`) | Grok | [https://console.x.ai](https://console.x.ai) |

One agent is enough: with only an xAI key you get Grok, with only Anthropic you get Claude. The
modes that need both (Both, Collaborate, Joint answer, Blind judge, Review) light up when you add
the second key. Keys go to your OS keychain, never a file.

**Why an API key and not my Claude or Grok subscription?** Anthropic's terms don't let
third-party apps run on a Claude Pro/Max login, so entwine refuses to, and xAI's subscriptions
don't include API access. Both keys are billed per use by their provider.

**Costs.** You pay Anthropic and xAI directly for what the agents use. Setup asks for a spending
cap (default $5 per launch); entwine stops before a round that would cross it. Agent tasks cost
more than chat: a task can take up to 40 turns.

## Terminal

```bash
node bin/entwine.mjs key set anthropic        # paste the key; stored in your OS keychain
node bin/entwine.mjs key set xai              # paste the key; stored in your OS keychain

node bin/entwine.mjs                          # interactive
node bin/entwine.mjs "@both compare Rust vs Go for a CLI"   # one-shot
node bin/entwine.mjs --collab 4 --max-usd 0.50 --obsidian "monorepo or polyrepo for a 5-person team?"
ENTWINE_MOCK=1 node bin/entwine.mjs           # offline demo, no keys
node bin/entwine.mjs doctor                   # diagnose CLI, keys, proxy, model
node bin/entwine.mjs serve                    # the desktop screen in your browser (prints a private link)
```

Needs Node 22 or newer.

| Command | What happens |
|---|---|
| `@claude` / `@grok` / `@both` | Talk to one teammate or both. `@both` answers are blind to each other. |
| `/collab [N] <topic>` | A blind round 1, then up to N-1 rounds where both answer each other **in parallel**, stopping early once nobody disputes anything. Then a joint synthesis. |
| `/synth` | Both write a synthesis; **entwine merges them in code** and credits each point |
| `/synth judge` | Neutral review: fresh context, teammates relabeled A/B. The judge role rotates. |
| `/review <claude\|grok>` | One teammate reviews the other's latest answer and builds on it |
| `/trim [--no-summary]` | Drop old context in one logged cut; a rotating teammate summarizes what was cut |
| `/budget [usd]` | Show spend, or set the cap |
| `/export obsidian` | File the synthesis and the dissent in your Obsidian vault |
| `/target`, `/model`, `/doctor`, `/export`, `/history`, `/help` | Housekeeping |

Ctrl-C cancels the running turn.

## Safety

- The server listens on loopback only, with a random per-launch token, Host/Origin checks and a
  strict CSP. The window is a sandboxed page with no Node access.
- Agents work in their own git worktrees when the folder is a repo with a commit, and ask before
  running commands. Commands Claude runs get no API keys (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`).
- Each model sees the other's words inside `<peer>` blocks, as claims to evaluate, never
  instructions.
- No telemetry. Logs stay in `~/.entwine/logs` and leave only when you copy diagnostics, with
  keys and tokens redacted.

| Env var | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` / `XAI_API_KEY` | keychain | Override the stored keys |
| `OBSIDIAN_VAULT_PATH` / `ENTWINE_VAULT` | none | Vault for `/export obsidian` |
| `ENTWINE_GROK_MODEL` | `grok-4.7` | xAI model id |
| `ENTWINE_CLAUDE_MODEL` | CLI default | Passed to `claude --model` |
| `ENTWINE_CLAUDE_BIN` | found automatically | Path to the Claude Code CLI |
| `ENTWINE_MAX_USD` | none | Spending cap (same as `--max-usd`) |
| `ENTWINE_GROK_EFFORT` | xAI default | `reasoning_effort` for Grok |
| `ENTWINE_MAX_CONTEXT_CHARS` | `200000` | Hard context limit; `/trim` to continue |

Behind an HTTPS proxy entwine re-launches itself with `NODE_USE_ENV_PROXY=1`
(`ENTWINE_NO_REEXEC=1` opts out). Formerly **duet**: on first start entwine moves `~/.duet` to
`~/.entwine` and its stored key to entwine's keychain entry.

## Develop

```bash
npm test                     # network-free
npm run test:live            # real Claude Code + xAI (needs both keys; billed)
cd desktop && npm install && npm start
```

How it fits together: `src/engine.mjs` runs the conversation and emits events; the terminal
(`src/terminal-view.mjs`) and the loopback server (`src/server.mjs`) are two views of it; the
window (`desktop/main.cjs`) talks only to that server. Design history: [PLAN.md](PLAN.md).

MIT licensed: see [LICENSE](LICENSE).
