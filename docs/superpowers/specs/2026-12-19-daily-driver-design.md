# Daily driver: Auto, undo, spending guard, files in chats, web search

**Why.** entwine should be usable all day, not as a niche tool: agents get on with normal work, and
the user is asked only about things that can't be undone (the user's decision, 2026-12-19).
Claude Fable 5.2 and Grok 4.7 answered the open questions blind; a third session audited both.

## Decisions
1. **Auto is on by default, per project** (a button in the work thread turns it off). It runs reads,
   file edits inside the project, web searches and ordinary commands. It asks before: deleting or
   overwriting files with a command, discarding git work, sending work out (push, publish, uploads),
   ending programs, system changes, anything outside the project folder, and any command entwine
   can't read or doesn't know. Reading a command is a heuristic, not a sandbox: a script can still
   do harm its name doesn't show.
2. **Undo.** Before an agent's file edit lands in the real folder, the old contents go to
   `<home>/undo`. One click puts a run's files back; a file changed since is left alone and named.
   Commands can't be undone, which is why the risky ones ask.
3. **A whole drive** (`D:\`) can be read, never edited; every command there asks.
4. **Spending cap.** Claude gets `--max-budget-usd` with what is left of the cap (shared equally with
   other Claude runs in progress), so a running task stops too.
5. **No 40-step limit.** A run pauses, with Continue, when it repeats the same call with the same
   result four times and changes nothing, or after 200 steps.
6. **Files in chats.** `@path` in a project chat attaches the file's text. entwine reads it, both
   models get the same bytes, marked as data. Chats still have no tools. Files that hold keys are refused.
7. **Web search for Grok's work.** A `WebSearch` tool makes a separate xAI Responses call with the
   built-in `web_search`; its real cost counts toward the cap.

## Not in this change
Moving Grok's loop to the Responses API, search inside chats, cacheable chat blocks for Claude, a
read-only scout, and an OS sandbox for commands.
