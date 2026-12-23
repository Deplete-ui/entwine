# Changes

## Unreleased

**Fixed**
- A blank reply from Grok ended the round without a word. It is now asked once more, and if that fails too, the thread says why.
- Errors in a chat disappeared as soon as the round ended. They now stay in the thread.
- A chat reply that was cut off midway was saved as if it were whole. It is now asked for again.
- A Grok task that ended on a blank reply counted as done.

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
