# Changes

## 0.2.0-beta.4

**New**
- Sign in with Grok: chats and work run on your own Grok plan, with no API key and nothing billed per use. It works through xAI's Grok Build; setup and Settings walk you through it. An xAI key still works when you aren't signed in.
- On your plan, Grok's agent has what Claude's has: your skills, plugins, agents, commands, `CLAUDE.md` and rules. It also has helpers and background commands, and goes on with the same session from task to task.

**Fixed**
- Auto let some commands delete files without asking: code given to `tsx` or `ts-node`, `cmake -E rm`, and deletions run through `timeout`, `c8`, `nyc`, `yarn run` or code `node` loads first. They ask now.
- Auto no longer stops for some plain look-ups with `grep`, `curl` and `gh`, or for a commit message that looks like a path.
- On Mac and Linux, what Grok Build had started could keep running after it crashed.
- Two terminal runs started in the same second shared a transcript.
- In a narrow window, the sidebar closes with Escape or a click beside it. Status lines from an earlier step no longer sit under a newer one.

**Good to know**
- Skills built into Claude Code itself (like `/simplify`), plugin hooks, and the hooks and MCP servers a project sets up stay Claude's own.
- With only Grok on a plan, setup no longer asks for a spending cap.

## 0.2.0-beta.3

**New**
- A sandbox for agents' commands, per project, beside Auto: they can change only the project, its git data, temp files and entwine's caches. New websites ask first. A command that needs your sign-in or another folder asks, then runs outside it. Windows needs a one-time setup, and Linux a few packages; newer Ubuntu also needs a system setting changed (see the README).

**Fixed**
- Commands run by entwine on Windows no longer pick up a program lying in the project folder.
- Two agents starting at the same moment in a git project could fail while their branches were made.
- A blank reply from Grok ended the round without a word. It is now asked once more, and if that fails too, the thread says why.
- Errors in a chat disappeared as soon as the round ended. They now stay in the thread.
- A chat reply that was cut off midway was saved as if it were whole. It is now asked for again.
- A Grok task that ended on a blank reply counted as done.

**Good to know**
- The sandbox is not a security boundary: hooks, MCP servers and the agents' file tools don't run in it.
- Existing projects keep it off until you switch it on.
- With the sandbox on, Claude has to split very long commands on Windows.

## 0.2.0-beta.2

**New**
- Auto: agents get on with normal work and ask before anything that can't be undone, saying why.
- Undo puts the files a run edited back as they were.
- Type `@` in a project's chat to attach one of its files.
- Grok's agent can search the web.
- Keyboard shortcuts, listed under Shortcuts; right-click menus; zoom keys.
- Give an agent its next task while it works: it waits its turn.
- Switch threads while an answer is being written; it finishes in its own thread.
- Links and tables in answers are shown as links and tables.
- Closing the window asks first when something is still running, and the taskbar flashes when an approval waits.
- A project's folder can be changed.

**Fixed**
- Grok stopping after "I'm doing this…" in Collaborate.
- A pasted key was lost when Settings was saved without "Save key".
- Claude Code quitting early on a long message closed entwine.
- Agents' branches failed in projects with very long paths.
- Grok's edits failed in files with Windows line endings, and could damage files that aren't UTF-8.
- Chats disappeared from the list until their first answer was finished.
- Text typed while a message was being sent was lost.

**Good to know**
- Auto reads commands to decide what to ask about. It is not a sandbox: a script can do more than its name says.
- Undo covers edits, not what commands changed.
- Builds are not code-signed yet, so Windows and macOS warn on first start.
