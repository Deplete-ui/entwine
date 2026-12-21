// Where entwine keeps its data (~/.entwine), and the one-time move from the folder it had before the rename (LEGACY).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const HOME_NAME = '.entwine';
const LEGACY_HOME = '.duet'; // LEGACY: the folder duet used, moved on first start
const LEGACY_PREFIX = 'DUET_'; // LEGACY: duet's settings in the environment

const subdirs = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).filter((n) => n.isDirectory()).map((n) => path.join(d, n.name)) : []);
const gitOk = (cwd, args) => spawnSync('git', args, { cwd, windowsHide: true, timeout: 60_000, encoding: 'utf8' }).status === 0;

/** Point a moved worktree's repo at its new place: from inside it, else from the repo its .git file names. */
function repairWorktree(wt) {
  if (gitOk(wt, ['worktree', 'repair'])) return true;
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(path.join(wt, '.git'), 'utf8'))?.[1];
  const repo = gitdir ? path.dirname(path.dirname(path.dirname(gitdir))) : null; // <repo>/.git/worktrees/<id>
  return Boolean(repo && fs.existsSync(repo) && gitOk(repo, ['worktree', 'repair', wt]));
}

/**
 * Move `from` to `to` when only `from` exists, leave a link at `from` (an old copy still running, and
 * old absolute paths, reach the new folder), then repair the git links of the agents' worktrees
 * (<to>/worktrees/<project>/<thread>/<agent>): their repos still point at the old place.
 * `failed` lists worktrees whose repair did not work.
 */
export function migrateHome({ from, to }) {
  if (fs.existsSync(to) || !fs.existsSync(from)) return { home: to, moved: false, repaired: 0, failed: [] };
  fs.renameSync(from, to);
  try { fs.symlinkSync(to, from, 'junction'); } catch { /* no link: the move stands */ }
  let repaired = 0; const failed = [];
  let worktrees = [];
  try { worktrees = subdirs(path.join(to, 'worktrees')).flatMap(subdirs).flatMap(subdirs); } catch { /* none readable */ }
  for (const wt of worktrees) {
    let ok = false;
    try { ok = !fs.existsSync(path.join(wt, '.git')) || repairWorktree(wt); } catch { /* counted below */ }
    if (!fs.existsSync(path.join(wt, '.git'))) continue;
    if (ok) repaired++; else failed.push(wt);
  }
  return { home: to, moved: true, repaired, failed };
}

let resolved = null;
/** ENTWINE_HOME when it is set (to try things without touching the real data), else ~/.entwine, moved from the pre-rename folder the first time (LEGACY); if the move fails, whichever folder exists. */
export function defaultHome() {
  if (resolved) return resolved;
  if (process.env.ENTWINE_HOME) return (resolved = path.resolve(process.env.ENTWINE_HOME));
  const to = path.join(os.homedir(), HOME_NAME);
  const from = path.join(os.homedir(), LEGACY_HOME); // LEGACY
  try {
    resolved = migrateHome({ from, to }).home;
  } catch {
    resolved = fs.existsSync(to) ? to : from; // e.g. another copy moved it a moment ago, or the old folder is in use
  }
  return resolved;
}

/** Copy each legacy setting to its ENTWINE_ name unless that is set (env is changed in place, as process.env must be). */
export function legacyEnv(env = process.env) {
  for (const k of Object.keys(env)) {
    if (!k.startsWith(LEGACY_PREFIX)) continue;
    const name = `ENTWINE_${k.slice(LEGACY_PREFIX.length)}`;
    if (env[name] === undefined) env[name] = env[k];
  }
  return env;
}
