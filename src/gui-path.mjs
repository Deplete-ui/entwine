// Started from the macOS Dock or a Linux launcher, an app gets launchd's or the desktop's minimal
// PATH, not the one the user's terminal has: an npm-installed `claude` can't find `node`, and
// Claude's (and Grok's) tools can't find git, node or npm. guiPath() asks the user's login shell
// for its PATH, and only its PATH (importing the shell's whole env would let a shell
// ANTHROPIC_API_KEY override the keychain), and puts its folders first.
import { spawnSync } from 'node:child_process';

export const MARK = '__ENTWINE_PATH__'; // login shells print banners: the PATH is what sits between two marks
const TIMEOUT_MS = 3000; // with SIGKILL: an interactive shell (-i) ignores SIGTERM, and a hung rc file must not stop the app opening

/** The PATH to use: on macOS/Linux the login shell's folders first, then any others we had. */
export function guiPath({ platform = process.platform, env = process.env, run = spawnSync, timeoutMs = TIMEOUT_MS } = {}) {
  const current = env.PATH ?? '';
  if (platform === 'win32') return current;
  const shell = env.SHELL || (platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
  let r;
  try {
    r = run(shell, ['-ilc', `printf '%s%s%s' '${MARK}' "$PATH" '${MARK}'`], { env, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return current;
  }
  if (!r || r.error || r.status !== 0) return current;
  const found = new RegExp(`${MARK}(.*?)${MARK}`, 's').exec(String(r.stdout ?? ''))?.[1];
  if (!found) return current;
  const parts = [...found.split(':'), ...current.split(':')].filter(Boolean);
  return [...new Set(parts)].join(':');
}
