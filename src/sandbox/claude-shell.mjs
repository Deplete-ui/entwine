// Claude Code runs its commands itself, so entwine gives it a shell prefix (CLAUDE_CODE_SHELL_PREFIX):
// a small script every command goes through, after Claude Code's own permission rules read the
// original. Hooks and MCP servers start through it too, and pass; commands go to the sandbox.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const q = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
const slashes = (p) => p.replaceAll('\\', '/');

/**
 * Claude Code's own sign-ins, and those for the clouds it can run on: no command, hook or MCP server gets them.
 * Claude Code would do this itself (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB), but on Linux it then puts every
 * command in a sandbox of its own, and ours can't start inside that.
 */
const KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_FOUNDRY_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'GOOGLE_APPLICATION_CREDENTIALS', 'AZURE_CLIENT_SECRET', 'AZURE_CLIENT_CERTIFICATE_PATH'];

/** `file`: the request the helper reads. A hook or MCP server has CLAUDE_PROJECT_DIR set and is not one of Claude Code's own command lines. */
export const wrapperText = ({ node, helper, file }) => `#!/bin/sh
unset ${KEYS.join(' ')}
case "$1" in
  *'{ eval '*|*'pwd -P >|'*) ;;
  *) if [ -n "$CLAUDE_PROJECT_DIR" ]; then
       if [ -x /bin/bash ]; then exec /bin/bash -c "$1"; else exec /bin/sh -c "$1"; fi
     fi ;;
esac
unset NODE_OPTIONS NODE_PATH
root=
if [ -x /usr/bin/cygpath ]; then root=$(/usr/bin/cygpath -m /); fi
printf '%s' "$1" | ELECTRON_RUN_AS_NODE=1 ${q(slashes(node))} ${q(slashes(helper))} ${q(slashes(file))} "$root"
`;

/**
 * Write the wrapper and where it reports to into the run's folder. Returns what Claude Code is started
 * with: `settings` to merge into its --settings (a project's own settings can't override those) and `env`.
 */
export function claudeSandbox({ dir, node = process.execPath, helper, policy, srtWin = null, hub }) {
  const file = path.join(dir, 'sandbox.json');
  const wrapper = path.join(dir, 'shell');
  fs.writeFileSync(file, JSON.stringify({ hub, srtWin, tmp: os.tmpdir() }), { mode: 0o600 }); // what each command may do, the hub says as it starts
  fs.writeFileSync(wrapper, wrapperText({ node, helper, file }), { mode: 0o700 });
  const { TMP, TEMP, TMPDIR } = policy.env;
  const vars = {
    CLAUDE_CODE_SHELL_PREFIX: slashes(wrapper),
    CLAUDE_CODE_USE_POWERSHELL_TOOL: '0', // it doesn't use the prefix
    CLAUDE_CODE_DISABLE_IN_PROCESS_SHELL_READS: '1', // nor does a command it answers itself
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '0', // the wrapper does it
    TMP, TEMP, TMPDIR, CLAUDE_CODE_TMPDIR: TMPDIR, // it notes each command's folder in a temp file, which the command has to be able to write
  };
  return { env: vars, settings: { env: vars, sandbox: { enabled: false }, permissions: { deny: ['PowerShell'] } } };
}

/** The first shell word of `s`, unquoted, and what follows it; null when it isn't one entwine can read. */
export function firstWord(s) {
  let word = ''; let i = 0;
  while (i < s.length && !/[\s;&|<>()]/.test(s[i])) {
    if (s[i] === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      word += s.slice(i + 1, end); i = end + 1;
    } else if (s[i] === '"') {
      const m = /^"((?:[^"\\]|\\[^])*)"/.exec(s.slice(i));
      if (!m) return null;
      word += m[1].replace(/\\(["\\$`!])/g, '$1'); i += m[0].length;
    } else if (s[i] === '\\') { word += s[i + 1] ?? ''; i += 2; } else word += s[i++];
  }
  return { word, rest: s.slice(i) };
}

/** Where the command starts, on Windows and elsewhere. What comes before is Claude Code's own and always the same, so the first is it. */
const START = / \{ eval | && eval /;
const FILE = String.raw`(?:[^\s;'"]|'[^'\n]*'|"'")+`;
/** What follows the command: Claude Code notes the folder it ended in, in a file (quoted when its path has a space, as a user's name may). */
const END = new RegExp(String.raw`^(?: < /dev/null)?(?:; \} && \{ (?:(?!eval )(?:[^'"\n]|'[^'\n]*'|"'"))*pwd -P >\| ${FILE}; \}| && pwd -P >\| ${FILE})$`);

/** The command inside a line Claude Code hands its shell, or null when the line isn't exactly in that form. */
export function commandIn(script) {
  const at = START.exec(script);
  if (!at) return null;
  const read = firstWord(script.slice(at.index + at[0].length));
  return read && END.test(read.rest) ? read.word : null;
}
