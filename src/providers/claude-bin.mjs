import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Find the `claude` CLI and work out how to launch it without a shell.
 *
 * Two places this matters beyond a terminal:
 * - Desktop apps launched from Finder or the Start menu don't get your shell's PATH, so we also
 *   look where the installers put it.
 * - On Windows an npm install gives `claude.cmd`, and Node can't spawn a .cmd without a shell
 *   (EINVAL since the 2024 security fix). A shell would mangle our arguments, so we read the
 *   shim and run its real target: a native .exe directly, or the .js entry point with Node.
 *   Inside Electron, Node is Electron itself with ELECTRON_RUN_AS_NODE=1.
 *
 * Returns { command, prefix, env, path, source }. `prefix` goes before entwine's own arguments.
 */
export function resolveClaude({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  exists = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } },
  read = (f) => fs.readFileSync(f, 'utf8'),
  execPath = process.execPath,
  electron = Boolean(process.versions.electron),
} = {}) {
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;
  const names = win ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const candidates = [];
  if (env.ENTWINE_CLAUDE_BIN) candidates.push({ file: env.ENTWINE_CLAUDE_BIN, source: 'ENTWINE_CLAUDE_BIN' });
  for (const dir of (env.PATH ?? env.Path ?? '').split(win ? ';' : ':').filter(Boolean)) {
    for (const n of names) candidates.push({ file: P.join(dir.replace(/^"|"$/g, ''), n), source: 'PATH' });
  }
  const known = win
    ? [P.join(home, '.local', 'bin', 'claude.exe'), env.APPDATA && P.join(env.APPDATA, 'npm', 'claude.cmd'), env.LOCALAPPDATA && P.join(env.LOCALAPPDATA, 'Programs', 'claude', 'claude.exe')]
    : [P.join(home, '.local', 'bin', 'claude'), P.join(home, '.claude', 'local', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude'];
  for (const f of known.filter(Boolean)) candidates.push({ file: f, source: 'known location' });

  for (const c of candidates) {
    if (c.source === 'ENTWINE_CLAUDE_BIN' && !/[\\/]/.test(c.file)) return launch(c.file, c.source); // a bare name: let spawn search
    if (!exists(c.file)) continue;
    if (win && /\.cmd$/i.test(c.file)) {
      const target = shimTarget(read(c.file), P.dirname(c.file), P);
      if (!target) continue;
      if (/\.exe$/i.test(target)) return { ...launch(target, c.source), via: c.file };
      return {
        command: execPath,
        prefix: [target],
        env: electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
        path: c.file,
        via: c.file,
        source: c.source,
      };
    }
    return launch(c.file, c.source);
  }
  return { ...launch('claude', 'default'), missing: true };
}

function launch(file, source) { return { command: file, prefix: [], env: {}, path: file, source }; }

/** The program an npm cmd-shim runs: its last "%dp0%\..." path that isn't node.exe itself. */
export function shimTarget(text, dir, P = path.win32) {
  const hits = [...text.matchAll(/"%~?dp0%?\\([^"]+)"/g)].map((m) => m[1]).filter((f) => !/(^|\\)node\.exe$/i.test(f));
  return hits.length ? P.join(dir, hits.at(-1)) : null;
}
