// Git for tandem work: each agent gets its own worktree and branch outside the project folder, its
// work is committed there when a task ends, the user sees the diff since it forked, and merges it
// into the folder's checked-out branch. git runs through execFile (no shell), without the hub's keys.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { commandEnv } from './command.mjs';

const GIT_MS = 60_000;
// file names as they are (é), not octal-escaped; and past Windows' 260-character limit, which a worktree's longer path reaches first
// and nothing an agent's command could have left in the folder decides what git runs: a file system monitor, a repo without a .git, a repo inside this one
const BASE = ['-c', 'core.quotepath=off', '-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit', '-c', 'diff.ignoreSubmodules=dirty'];
const FALLBACK_ID = ['-c', 'user.name=entwine', '-c', 'user.email=entwine@localhost'];
const PLAIN_DIFF = ['--no-color', '--no-ext-diff', '--no-textconv']; // the patch itself, whatever the user's git config adds
const READY = 'entwine-ready'; // in a worktree's git dir once its checkout is complete
const LEGACY_READY = 'duet-ready'; // LEGACY: the same mark, made before the rename

export class GitError extends Error {}

/** Run git in `cwd`: { code, out, err }; never throws for a non-zero exit (git missing → code -1). */
function git(cwd, args) {
  return new Promise((resolve) => {
    execFile('git', [...BASE, ...args], { cwd, env: commandEnv(), windowsHide: true, timeout: GIT_MS, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (err, out, errOut) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: out ?? '', err: String(errOut || err?.message || '') }));
  });
}
async function must(cwd, args) {
  const r = await git(cwd, args);
  if (r.code !== 0) throw new GitError(`git ${args[0]} failed: ${r.err.trim().slice(0, 400)}`);
  return r.out;
}
const real = (p) => fs.realpathSync.native(p);
const nul = (s) => s.split('\0').filter(Boolean);

/**
 * The repo's top level for `folder`, or null: not a repo, git missing, no commit yet (nothing to
 * branch from), or a folder the repo doesn't track (a worktree would not have it).
 */
export async function gitRoot(folder) {
  return (await inspect(folder)).root;
}

/** Why `folder` gets no worktrees: 'not-repo' (or no git), 'no-commit', 'untracked'; null when it does. */
export async function whyNoBranch(folder) {
  return (await inspect(folder)).why;
}

async function inspect(folder) {
  const top = await git(folder, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return { root: null, why: 'not-repo' };
  if ((await git(folder, ['rev-parse', '--verify', '-q', 'HEAD'])).code !== 0) return { root: null, why: 'no-commit' };
  const root = real(top.out.trim());
  const rel = path.relative(root, real(folder)).split(path.sep).join('/');
  if (rel && (await git(root, ['rev-parse', '--verify', '-q', `HEAD:${rel}`])).code !== 0) return { root: null, why: 'untracked' };
  return { root, why: null };
}

const hasBranch = async (root, branch) => (await git(root, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])).code === 0;

/**
 * The agent's branch in this thread: hub/<project>/<thread>/<agent>, so two projects in one repo
 * never share one; a thread from before that naming keeps its hub/<thread>/<agent> branch.
 */
export async function branchOf({ folder, projectId, threadId, agent }) {
  const legacy = `hub/${threadId}/${agent}`;
  const root = (await gitRoot(folder)) ?? folder;
  return (await hasBranch(root, legacy)) ? legacy : `hub/${projectId}/${threadId}/${agent}`;
}

const worktreePath = ({ home, projectId, threadId, agent }) => path.join(home, 'worktrees', projectId, threadId, agent);

const turns = new Map(); // repo -> the last worktree being made there
/** One at a time per repo: git fails when it meets another worktree that is only half made. */
function inTurn(root, make) {
  const mine = (turns.get(root) ?? Promise.resolve()).then(make);
  turns.set(root, mine.catch(() => {}));
  return mine;
}

/** The agent's worktree on its branch (see branchOf), made from the folder's HEAD on first use and reused after. */
export async function ensureWorktree({ folder, home, projectId, threadId, agent }) {
  const root = await gitRoot(folder);
  if (!root) throw new GitError(`${folder} is not a git repository with a commit`);
  const rel = path.relative(root, real(folder));
  const branch = await branchOf({ folder, projectId, threadId, agent });
  const wt = worktreePath({ home, projectId, threadId, agent });
  if (!fs.existsSync(path.join(wt, '.git'))) {
    await inTurn(root, async () => {
      fs.mkdirSync(path.dirname(wt), { recursive: true });
      await git(root, ['worktree', 'prune']); // forget a worktree folder the user deleted, so it can be made again
      await must(root, (await hasBranch(root, branch)) ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '-b', branch, wt, 'HEAD']);
    });
  }
  // an add cut off before its checkout finished (a quit, a crash) leaves files missing: finish it before anyone commits there
  const gitDir = (await must(wt, ['rev-parse', '--absolute-git-dir'])).trim();
  const marker = path.join(gitDir, READY);
  if (!fs.existsSync(marker) && !fs.existsSync(path.join(gitDir, LEGACY_READY))) {
    await must(wt, ['reset', '--hard', '-q', 'HEAD']);
    fs.writeFileSync(marker, '');
  }
  const at = real(wt);
  return { cwd: path.join(at, rel), branch, path: at };
}

/** Identity flags only when the user has none configured, so commits are theirs when they can be. */
async function identity(cwd) {
  return (await git(cwd, ['config', 'user.email'])).out.trim() ? [] : FALLBACK_ID;
}

/**
 * Commit everything in the worktree at `cwd` on its branch. A checkpoint commit on the agent's own
 * branch skips the repo's commit hooks (--no-verify); they still run on the user's merge.
 */
export async function commitAll(cwd, message) {
  await must(cwd, ['add', '-A']);
  const files = nul(await must(cwd, ['diff', '--cached', '--name-only', '-z']));
  if (!files.length) return { committed: false, files: [] };
  await must(cwd, [...await identity(cwd), 'commit', '-q', '--no-verify', '-m', message]);
  return { committed: true, sha: (await must(cwd, ['rev-parse', 'HEAD'])).trim(), files };
}

/** What `branch` changed since it forked from the folder's HEAD: a stat and the patch, capped. */
export async function diffOf({ folder, branch, maxChars = 200_000 }) {
  const base = (await must(folder, ['merge-base', 'HEAD', branch])).trim();
  const stat = (await must(folder, ['diff', ...PLAIN_DIFF, '--stat', base, branch])).trimEnd();
  const full = await must(folder, ['diff', ...PLAIN_DIFF, base, branch]);
  const truncated = full.length > maxChars;
  return { stat, diff: truncated ? `${full.slice(0, maxChars)}\n[… diff cut at ${maxChars} characters]` : full, truncated };
}

/** Merge `branch` into the folder's checked-out branch; a conflict is left as git leaves it, for the user. */
export async function mergeInto({ folder, branch }) {
  if ((await must(folder, ['status', '--porcelain'])).trim()) return { ok: false, reason: 'the folder has uncommitted changes: commit or stash them first' };
  const ahead = await git(folder, ['rev-list', '--count', `HEAD..${branch}`]);
  if (ahead.code === 0 && ahead.out.trim() === '0') return { ok: false, reason: 'nothing new to merge: the folder already has everything on this branch' };
  const r = await git(folder, [...await identity(folder), 'merge', '--no-ff', '--no-edit', branch]);
  if (r.code === 0) return { ok: true, sha: (await must(folder, ['rev-parse', 'HEAD'])).trim() };
  const conflicts = nul((await git(folder, ['diff', '--name-only', '--diff-filter=U', '-z'])).out);
  if (conflicts.length) return { ok: false, reason: 'the merge has conflicts: finish or abort it in your git tool', conflicts };
  return { ok: false, reason: `git merge failed: ${r.err.trim().slice(0, 400)}` };
}

/**
 * Remove the agent's worktree and delete its branch only when the folder already has all of it; an
 * unmerged branch is kept. A worktree with uncommitted changes (a commit that failed, the user's own
 * edits) is kept whole: git refuses without --force, and this never forces.
 */
export async function removeWorktree({ folder, home, projectId, threadId, agent }) {
  const root = await gitRoot(folder);
  if (!root) throw new GitError(`${folder} is not a git repository with a commit`);
  const wt = worktreePath({ home, projectId, threadId, agent });
  if (fs.existsSync(wt)) {
    const r = await git(root, ['worktree', 'remove', wt]);
    if (r.code !== 0) return { removed: false, branchDeleted: false, reason: r.err.trim().slice(0, 400) };
  }
  const removed = !fs.existsSync(wt);
  await git(root, ['worktree', 'prune']);
  const branch = await branchOf({ folder, projectId, threadId, agent });
  const branchDeleted = (await hasBranch(root, branch)) && (await git(root, ['branch', '-d', branch])).code === 0;
  return { removed, branchDeleted };
}
