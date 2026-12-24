// Path confinement for agents whose tools the hub runs itself: a path is resolved to the real
// file it names (links followed) and must stay inside the project folder. Checked on every call,
// never cached, so a link created mid-run (by an approved command) is caught on the next call.
import fs from 'node:fs';
import path from 'node:path';

export class ConfineError extends Error {}

const WIN = process.platform === 'win32';
const NETWORK_OR_DEVICE = /^([\\/]{2})/; // \\server\share, //server/share, \\?\, \\.\
const DRIVE_RELATIVE = /^[a-zA-Z]:(?![\\/])/; // C:foo (relative to that drive's current folder)
const fold = (p) => (WIN ? p.toLowerCase() : p);

/** Whether `p` is `dir` or inside it (no lookalike prefixes, no climbing out). */
export function isInside(dir, p) {
  const rel = path.relative(fold(dir), fold(p));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The real path of `full`: its deepest existing ancestor's real path, plus the parts that don't exist yet. */
function realish(full, shown) {
  const rest = [];
  let cur = full;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.slice().reverse());
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw new ConfineError(`${shown}: ${err.code ?? err.message}`);
      let exists = false;
      try { fs.lstatSync(cur); exists = true; } catch { /* really missing: keep walking up */ }
      if (exists) throw new ConfineError(`${shown} goes through a link that points nowhere`);
      const parent = path.dirname(cur);
      if (parent === cur) throw new ConfineError(`${shown}: no part of this path exists`);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * The real absolute path `p` names, resolved against `root` (the project folder). Throws
 * ConfineError, with a message fit to show the model, when it is outside the folder or invalid.
 */
export function resolveInside(root, p) {
  if (typeof p !== 'string' || !p.trim()) throw new ConfineError('a path is needed');
  if (p.includes('\0')) throw new ConfineError('a path cannot contain a NUL character');
  const realRoot = fs.realpathSync.native(root);
  if (NETWORK_OR_DEVICE.test(p) && !NETWORK_OR_DEVICE.test(realRoot)) throw new ConfineError(`${p} is a network or device path: only paths inside the project folder are allowed`);
  if (WIN && DRIVE_RELATIVE.test(p)) throw new ConfineError(`${p} is relative to a drive's current folder: use a path inside the project folder`);
  const target = realish(path.resolve(realRoot, p), p);
  if (!isInside(realRoot, target)) throw new ConfineError(`${p} is outside the project folder`);
  return target;
}

/** Files that decide what later runs may do, or that run by themselves. Windows reads ".git." and ".git::$DATA" as .git too. */
export function isGuarded(root, full) {
  const parts = path.relative(root, full).split(/[\\/]/).map((p) => p.toLowerCase().replace(/:.*$/, '').replace(/[. ]+$/, ''));
  return parts.some((p) => ['.git', '.claude', '.grok', '.cursor', '.husky', '.mcp.json'].includes(p));
}
