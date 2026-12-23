# The sandbox: what was built and why

Planned on 2026-12-21 with entwine's own Collaborate (Opus 5.5 and Grok 4.7), changed while building
because real tests on Windows, macOS and Linux said otherwise. This is the design as built; the user-facing
words are in the README.

## Shape
One engine for both agents on every system: `@anthropic-ai/sandbox-runtime` (srt), pinned, in the
desktop app only. The core keeps zero dependencies and only knows how to ask.

| Part | Does |
|---|---|
| `src/sandbox/policy.mjs` | What a command in a folder may write, read and reach; which commands need the user's sign-in |
| `src/sandbox/launch.mjs` | Starts a helper for one command, with a filtered git config and no sign-in prompts |
| `src/sandbox/claude-shell.mjs` | The shell prefix Claude Code runs every command through; reads the command back out of its line |
| `src/sandbox/sandbox.mjs` | Whether it can run here (one real command that tries to write in and out), and the words |
| `src/sandbox/watch.mjs` | Windows and Linux: takes away files a command must not create, while it runs and when it ends or is killed |
| `src/sandbox/windows.mjs`, `desktop/sandbox/windows.mjs` | The one-time Windows setup and what its account may read |
| `desktop/sandbox/helper.mjs` | One process per command: starts srt, runs, reports. The only importer of srt besides the setup |
| `src/agents/manager.mjs` | Cards, one yes for one run outside, websites, and the check that every Claude command reported in |

## Decisions
- **Claude Code's own sandbox is not used.** It doesn't exist on native Windows and would mean two sets of rules. The prefix covers Bash, Monitor, background commands and subagents; its PowerShell tool goes around the prefix, so it is off while the sandbox is on.
- **Fail closed.** On and can't run: no agent starts. A Claude command whose wrapper never reported stops the run, so a Claude Code update that drops the prefix is noticed.
- **Outside means asked.** Sign-in commands and other folders always ask, also when the user's own Claude settings allow them. One yes is one run, from the project folder, never an "always": what a script does can change. If the line can't be read back, a command allowed outside is refused rather than run inside.
- **No "allow this folder once".** No system reports refused writes in time, so there is nothing to hang it on; the thread says which files were taken away.
- **The rules are worked out for each command,** so a repo or a teammate's branch made a moment ago counts.
- **What a command leaves must not run later.** Denied: git's hooks, config and the files that point it elsewhere (submodules and other worktrees too), editor and agent settings. On Windows and Linux entwine puts empty `hooks` and `info` folders and a `commondir` of "." (the folder itself) in the repo's git dir where they're missing: git works as before, and what exists can be denied. Not covered: a repository a command makes inside the project, whose config `git status` in the project runs once it is added. entwine's own git takes no file monitor, bare repo or inner repo from the folder, and no program is found in the folder by its bare name.
- **Existing projects never turn it on by themselves.** New ones start with it where the self-test passed.

## Windows
- Commands run as a local account, `srt-sandbox`, which can read nothing in the user's folder that wasn't opened to it. A folder that was open once can stay readable to that account until the setup is removed.
- A denied file could be replaced by renaming its folder. The helper holds denied paths open while a command runs, and Windows then refuses the rename.
- Five sandboxes can run at once; the helper waits for a free one, and the command's clock starts only then.
- Claude Code refuses a wrapped command longer than 6,000 to 8,000 characters. Claude is told to put long text in a file first.

## Linux
- srt would put an empty file in the project for each denied path that doesn't exist, and `git add .` trips over them. On Linux and Windows `watch.mjs` looks for those instead. srt's own fixed list of such files follows the folder it is started from, so the helper starts it from its temp folder.
- Claude Code with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB puts each command in a bubblewrap of its own, where srt can't start. With the sandbox on, entwine's wrapper takes the keys out instead.
- Ubuntu's AppArmor rules stop it until the user lifts them (README).

## Checks
`live/sandbox.live.mjs` runs the whole engine, the real Claude Code and the real sandbox, with stand-ins for
the models: escapes, folder swaps, saved logins, everyday work, websites, pushes, Stop, both agents at once,
a missing engine. `.github/workflows/sandbox.yml` runs it on the three systems, from source and with the packaged app.
