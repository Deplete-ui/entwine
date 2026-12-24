<img src="docs/images/banner.png" width="100%" alt="entwine: Claude and Grok work as a team in your project folder. The app shows both answering one question, and an approval card for a command that can delete files.">

# entwine

**Ask once, and Claude and Grok both work on it.** They answer without seeing each other, check each
other's reasoning, and hand you one answer that says where they agree and where they don't. They can
do the work too: edit files and run tests in your project folder, and stop to ask before anything
risky.

A desktop app for Windows, macOS and Linux, and a terminal command. Free and open source; you pay only
for the models.

**[Download the beta](https://github.com/Deplete-ui/entwine/releases)** ·
[What you need](#what-you-need) · [Known rough edges](#known-rough-edges)

## What it fixes

| Without entwine | With entwine |
|---|---|
| **You carry messages between two chats.** You paste Claude's answer into Grok, ask "is this right?", and paste the reply back. | **They talk to each other.** Press *Collaborate* and ask "One repo, or one per service?" You get one answer, with each point marked *both*, *claude only* or *grok only*. |
| **One model sounds sure, and nobody argues.** It says "split it into services", and you find out months later that it was wrong. | **The first round is blind.** When both say "one repo" without seeing each other, that means more. What they still dispute is listed, not smoothed over. |
| **You approve everything, or nothing.** Either you click yes to every `npm test`, or you let the agent loose and hope. | **Only the risky step asks.** Edits and `npm test` just run. `rm -rf dist` stops and says "Asking because it can delete files." |
| **Every switch starts from zero.** You explain the project to the second agent all over again. | **They share the thread.** Switch on "When Claude finishes, Grok reviews", and Grok gets the conversation and the changes. |
| **The bill is a surprise.** An agent works on a long task, and you see the cost afterwards. | **You set a cap.** entwine stops before a round that would cross it ($5 is suggested). Grok can run on your own Grok plan, with nothing billed per use. |

## See it

**One question, one merged answer.** Each point shows who made it, and what is still open.

<img src="docs/images/joint.png" width="640" alt="A joint answer with the sections Agreed, Open questions, Plan and Still contested. Each point is marked both, claude only or grok only.">

**One task.** The edit and the tests ran by themselves. The delete is waiting for a yes.

<img src="docs/images/task.png" width="640" alt="A task thread: Claude edits src/cart.js, runs npm test, then an approval card asks before rm -rf dist.">

<sub>The real app with example conversations written for these pictures.</sub>

## Known rough edges

This is a beta. What to expect:

- **Windows and macOS warn you on first start,** because the builds aren't code-signed yet. On Windows it
  says "Windows protected your PC": choose *More info*, then *Run anyway*.
- **Claude needs an API key, billed per use.** A Claude Pro or Max login won't work: Anthropic doesn't
  allow it in other people's apps.
- **Auto can miss something.** It reads a command and judges it, and a script can do more than its name
  says. Keep your work in git, and turn on the sandbox for more protection.
- **Undo covers edits, not commands.** If you allow `rm -rf dist`, Undo won't bring `dist` back.
- **The sandbox takes some setup on Windows and Linux.** Inside it on Windows, a few tools can't reach the
  network, such as `cargo` and `Invoke-WebRequest`.
- **The merged answer matches points by their words.** If the two put the same idea very differently, you may
  see it listed twice.
- **Grok on your own plan has had real use on Windows only.** On macOS and Linux it's tested with a stand-in, so
  please [report](https://github.com/Deplete-ui/entwine/issues) anything odd.
- **macOS builds don't update themselves.** The app tells you when there's a new version and links it.

entwine is an independent project. It isn't made or endorsed by Anthropic or xAI.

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
| An **Anthropic API key** (starts with `sk-ant-`) | Claude | [https://console.anthropic.com](https://console.anthropic.com/settings/keys) → API keys |
| [Claude Code](https://docs.anthropic.com/en/docs/claude-code/setup) | Claude's agent | installed on the same machine |
| Your **Grok plan**, through xAI's [Grok Build](https://x.ai/cli) | Grok | *Sign in with Grok* in setup or Settings |

One agent is enough: with only Grok signed in you get Grok, with only Anthropic you get Claude. The
modes that need both (Both, Collaborate, Joint answer, Blind judge, Review) light up when you add
the second. Keys go to your OS keychain, never a file.

**Grok runs on your own Grok plan**, with no API key and nothing billed per use. The sign-in is Grok
Build's: entwine starts it, shows you xAI's page and code, and never reads or keeps the login. If
entwine says this Grok Build signs in with another service, run `grok update --legacy-stable`. No plan?
An [xAI API key](https://console.x.ai) works too (*Use an xAI API key instead*), billed per use.

**Grok has the skills Claude has.** On your plan Grok works with your Claude Code setup: your skills,
plugins (with their agents and commands), `CLAUDE.md` and rules. What stays Claude's own: the skills built into
Claude Code itself, like `/simplify`, plugin hooks, and the hooks and MCP servers a project sets up.

**Why does Claude need an API key?** Anthropic's terms don't let third-party apps run on a Claude
Pro/Max login, so entwine refuses to.

**Costs.** You pay Anthropic (and xAI, if you use a key) directly for what the agents use. Setup asks for a spending
cap (default $5 per launch); entwine stops before a round that would cross it. Agent tasks cost
more than chat, and Claude's agent loads your own Claude Code setup (plugins, rules, MCP servers) with
every task, so a big setup costs money before any work starts. An agent that repeats itself pauses and checks with you.

## Agents at work

- **Auto** (on for each project, with a switch beside the message box): normal work runs by itself.
  Deleting, overwriting, sending things out, installing for the whole PC or leaving the folder asks
  first and says why.
  Switch it off and every edit and command asks.
- **Give the next task any time:** it waits until the agent is done. Outside git, one agent works in a
  folder at a time, and the others' tasks wait their turn.
- **Undo these changes** puts the files a run edited back as they were. It covers edits, not what
  commands changed. In a git worktree, use git instead.
- **Whole drives** are read-only: pick a folder to have agents edit.
- **Web search:** Grok's agent can search the web (with an API key, a few cents each, counted in your cap).
- **Files in chats:** type `@` in a project's chat to attach one of its files for both models. Files that
  look like they hold secrets are refused.

Auto reads each command to decide whether to ask. That is a good guess: a script can do more than its
name says. The sandbox is what holds it to the project.

## The sandbox

In the desktop app, a project's agents can run their shell commands in a sandbox (the switch is beside
Auto; new projects start with it on where it works). It is
[Anthropic's sandbox runtime](https://github.com/anthropics/sandbox-runtime), for both agents.

- **Inside,** a command can change the project, its git data, temp files and entwine's caches. Other
  writes fail. Git hooks, git config, and editor and agent settings in the project can't be changed.
- **Saved logins** (SSH, cloud, npm, GitHub and the like) and entwine's own data can't be read.
- **Websites:** the usual package sites and GitHub work. Any other asks you once, or always for that site.
- **Outside, after you say yes:** a command that needs your sign-in (`git push`, `gh`, `npm publish`),
  another folder, or `git init` in the project folder. The card says so, and one yes covers one run.
- **If it is on and can't run, no agent starts.** Nothing falls back to running without it.

What it is not: a security boundary. Hooks, MCP servers and the agents' file tools don't run in it, a
command can read files that aren't on the list above, a repository a command makes inside the project has
its own hooks and config, which `git status` in the project runs too once it is added, and on Windows there are known ways around the network limits.

| | Needs |
|---|---|
| Windows | A one-time setup from the app, with your permission: a local account commands run as, and firewall rules for it. *Settings* removes it. Programs that use Windows' own TLS (`Invoke-WebRequest`, NuGet, cargo) can't reach the network inside, and Claude has to split commands longer than about 6,000 characters. |
| macOS | Nothing |
| Linux | `sudo apt install bubblewrap socat ripgrep`. Newer Ubuntu also keeps apps from starting one: see below. A server started inside can't be opened in your browser. |

**Ubuntu 24.04 and later** limit what a program without root may set up, and that stops the sandbox. These
lift the limit for every program, not only entwine, so it is your call. The first lasts until a restart;
the other two are only for versions that have that file (`-R` takes it out now, the link keeps it out):

```sh
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict
sudo ln -s /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/
```

## Terminal

```bash
node bin/entwine.mjs key set anthropic        # paste the key; stored in your OS keychain
grok login                                    # Grok on your plan (or: node bin/entwine.mjs key set xai)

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
- Agents that share a thread work in their own git worktrees when the folder is a repo with a commit.
  What can't be undone asks first (see Auto above), and commands can run in a sandbox (see The sandbox). Commands Claude runs get no API keys (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`).
- On your plan, Grok Build has to ask entwine before every tool call, whatever its own settings allow, and
  entwine runs its commands. If a call ever gets past that, the run stops.
- Each model sees the other's words inside `<peer>` blocks, as claims to evaluate, never
  instructions.
- No telemetry. Logs stay in `~/.entwine/logs` and leave only when you copy diagnostics, with
  keys and tokens redacted.

| Env var | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` / `XAI_API_KEY` | keychain | Override the stored keys |
| `ENTWINE_HOME` | `~/.entwine` | Another folder for chats, settings and logs |
| `OBSIDIAN_VAULT_PATH` / `ENTWINE_VAULT` | none | Vault for `/export obsidian` |
| `ENTWINE_GROK_MODEL` | `grok-4.7` | xAI model id |
| `ENTWINE_CLAUDE_MODEL` | CLI default | Passed to `claude --model` |
| `ENTWINE_CLAUDE_BIN` | found automatically | Path to the Claude Code CLI |
| `ENTWINE_GROK_BIN` | found automatically | Path to Grok Build |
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
