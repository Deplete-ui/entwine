// Git worktrees for tandem work: each agent gets its own branch and folder outside the project;
// its work is committed there, diffed against where it forked, and merged by the user.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gitRoot, ensureWorktree, commitAll, diffOf, mergeInto, removeWorktree, branchOf, whyNoBranch } from '../src/agents/worktrees.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-wt-'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
/** A repo in a folder named "repo é x" with one commit; identity set locally so tests don't depend on the user's. */
function repo({ commit = true } = {}) {
  const dir = path.join(tmp(), 'repo é x');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  if (commit) {
    fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
    fs.mkdirSync(path.join(dir, 'app'));
    fs.writeFileSync(path.join(dir, 'app', 'main.txt'), 'main\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'start');
  }
  return dir;
}
const same = (a, b) => assert.equal(fs.realpathSync.native(a).toLowerCase(), fs.realpathSync.native(b).toLowerCase());
const where = (home) => ({ home, projectId: 'proj', threadId: '2026-12-15T10-00-00' });

test('worktrees: gitRoot finds the repo from a subfolder and is null for a plain folder or a repo with no commit', async () => {
  const r = repo();
  same(await gitRoot(path.join(r, 'app')), r);
  assert.equal(await gitRoot(tmp()), null);
  assert.equal(await gitRoot(repo({ commit: false })), null);
});

test('worktrees: agents starting at the same moment each get theirs', async () => {
  const r = repo(); const home = tmp();
  const made = await Promise.all(['claude', 'grok', 'a', 'b', 'c', 'd', 'e', 'f'].map((agent) => ensureWorktree({ folder: r, ...where(home), agent })));
  for (const w of made) assert.ok(fs.existsSync(path.join(w.cwd, 'README.md')));
});

test('worktrees: ensureWorktree makes hub/<project>/<thread>/<agent> outside the project, cwd keeps the subfolder, and a second call reuses it', async () => {
  const r = repo();
  const home = tmp();
  const w = await ensureWorktree({ folder: path.join(r, 'app'), ...where(home), agent: 'grok' });
  assert.equal(w.branch, 'hub/proj/2026-12-15T10-00-00/grok');
  same(w.path, path.join(home, 'worktrees', 'proj', '2026-12-15T10-00-00', 'grok'));
  same(w.cwd, path.join(w.path, 'app'));
  assert.equal(fs.readFileSync(path.join(w.cwd, 'main.txt'), 'utf8').replace(/\r/g, ''), 'main\n');
  assert.equal(git(w.path, 'rev-parse', '--abbrev-ref', 'HEAD'), w.branch);
  assert.equal(git(r, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'the project folder stays on its branch');
  const again = await ensureWorktree({ folder: path.join(r, 'app'), ...where(home), agent: 'grok' });
  assert.deepEqual(again, w);
});

test('worktrees: commitAll commits every change on the agent branch and reports the files; nothing to commit is { committed: false }', async () => {
  const r = repo();
  const w = await ensureWorktree({ folder: r, ...where(tmp()), agent: 'claude' });
  assert.deepEqual(await commitAll(w.cwd, 'Claude: nothing'), { committed: false, files: [] });
  fs.writeFileSync(path.join(w.cwd, 'notes é.md'), 'one\n');
  fs.writeFileSync(path.join(w.cwd, 'README.md'), 'changed\n');
  const c = await commitAll(w.cwd, 'Claude: add notes');
  assert.equal(c.committed, true);
  assert.match(c.sha, /^[0-9a-f]{40}$/);
  assert.deepEqual(c.files.sort(), ['README.md', 'notes é.md']);
  assert.equal(git(w.path, 'log', '-1', '--format=%s'), 'Claude: add notes');
  assert.equal(git(r, 'status', '--porcelain'), '', 'the project folder is untouched');
});

test('worktrees: diffOf shows only the agent branch\'s changes since it forked', async () => {
  const r = repo();
  const w = await ensureWorktree({ folder: r, ...where(tmp()), agent: 'claude' });
  fs.writeFileSync(path.join(w.cwd, 'notes.md'), 'from claude\n');
  await commitAll(w.cwd, 'Claude: notes');
  fs.writeFileSync(path.join(r, 'other.md'), 'the user moved on\n'); // main moves on after the fork
  git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'user work');
  const d = await diffOf({ folder: r, branch: w.branch });
  assert.match(d.diff, /\+from claude/);
  assert.doesNotMatch(d.diff, /other\.md/);
  assert.match(d.stat, /notes\.md/);
  assert.equal(d.truncated, false);
  assert.equal((await diffOf({ folder: r, branch: w.branch, maxChars: 20 })).truncated, true);
});

test('worktrees: mergeInto merges into the checked-out branch; refuses on a dirty folder; reports conflicts and leaves them for the user', async () => {
  const r = repo();
  const home = tmp();
  const a = await ensureWorktree({ folder: r, ...where(home), agent: 'claude' });
  fs.writeFileSync(path.join(a.cwd, 'notes.md'), 'from claude\n');
  await commitAll(a.cwd, 'Claude: notes');
  fs.writeFileSync(path.join(r, 'scratch.txt'), 'uncommitted\n');
  assert.deepEqual(await mergeInto({ folder: r, branch: a.branch }), { ok: false, reason: 'the folder has uncommitted changes: commit or stash them first' });
  fs.rmSync(path.join(r, 'scratch.txt'));
  const m = await mergeInto({ folder: r, branch: a.branch });
  assert.equal(m.ok, true);
  assert.equal(fs.readFileSync(path.join(r, 'notes.md'), 'utf8').replace(/\r/g, ''), 'from claude\n');
  assert.equal(git(r, 'rev-parse', 'HEAD'), m.sha);

  const b = await ensureWorktree({ folder: r, ...where(home), agent: 'grok' });
  fs.writeFileSync(path.join(b.cwd, 'README.md'), 'grok says\n');
  await commitAll(b.cwd, 'Grok: readme');
  fs.writeFileSync(path.join(r, 'README.md'), 'user says\n');
  git(r, 'commit', '-q', '-am', 'user readme');
  const c = await mergeInto({ folder: r, branch: b.branch });
  assert.equal(c.ok, false);
  assert.deepEqual(c.conflicts, ['README.md']);
  assert.match(c.reason, /conflict/);
  assert.ok(fs.existsSync(path.join(r, '.git', 'MERGE_HEAD')), 'the merge is left for the user to finish');
});

// ---- final review fixes ----
test('worktrees: a project folder the repo does not track (untracked or ignored) is not a worktree folder', async () => {
  const r = repo();
  fs.mkdirSync(path.join(r, 'loose'));
  fs.writeFileSync(path.join(r, 'loose', 'x.txt'), 'x');
  assert.equal(await gitRoot(path.join(r, 'loose')), null);
  fs.writeFileSync(path.join(r, '.gitignore'), 'hidden/\n');
  git(r, 'add', '.gitignore'); git(r, 'commit', '-q', '-m', 'ignore');
  fs.mkdirSync(path.join(r, 'hidden'));
  assert.equal(await gitRoot(path.join(r, 'hidden')), null);
  same(await gitRoot(path.join(r, 'app')), r, 'a tracked subfolder still is');
});

test('worktrees: a worktree that was registered but never checked out is finished before reuse, so a commit deletes nothing', async () => {
  const r = repo();
  const home = tmp();
  const wt = path.join(home, 'worktrees', 'proj', '2026-12-15T10-00-00', 'claude');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(r, 'worktree', 'add', '--no-checkout', '-b', 'hub/2026-12-15T10-00-00/claude', wt, 'HEAD'); // like an add cut off before its checkout
  const w = await ensureWorktree({ folder: r, ...where(home), agent: 'claude' });
  assert.ok(fs.existsSync(path.join(w.cwd, 'README.md')));
  assert.deepEqual(await commitAll(w.cwd, 'Claude: nothing'), { committed: false, files: [] });
});

test('worktrees: a worktree folder the user deleted is made again', async () => {
  const r = repo();
  const home = tmp();
  const w = await ensureWorktree({ folder: r, ...where(home), agent: 'grok' });
  fs.writeFileSync(path.join(w.cwd, 'kept.md'), 'on the branch\n');
  await commitAll(w.cwd, 'Grok: kept');
  fs.rmSync(w.path, { recursive: true, force: true });
  const again = await ensureWorktree({ folder: r, ...where(home), agent: 'grok' });
  assert.equal(again.branch, w.branch);
  assert.equal(fs.readFileSync(path.join(again.cwd, 'kept.md'), 'utf8').replace(/\r/g, ''), 'on the branch\n', 'its branch kept the work');
});

test('worktrees: a diff has no colour codes or external diff tools, whatever the user\'s git config says', async () => {
  const r = repo();
  git(r, 'config', 'color.ui', 'always');
  git(r, 'config', 'color.diff', 'always');
  const w = await ensureWorktree({ folder: r, ...where(tmp()), agent: 'claude' });
  fs.writeFileSync(path.join(w.cwd, 'notes.md'), 'hi\n');
  await commitAll(w.cwd, 'Claude: notes');
  const d = await diffOf({ folder: r, branch: w.branch });
  assert.doesNotMatch(d.diff + d.stat, /\x1b\[/);
  assert.match(d.diff, /\+hi/);
});

// ---- deferred minors ----
test('worktrees: merging a branch with nothing new says so instead of reporting a merge', async () => {
  const r = repo(); const home = tmp();
  const w = await ensureWorktree({ folder: r, ...where(home), agent: 'claude' });
  fs.writeFileSync(path.join(w.cwd, 'notes.md'), 'n\n');
  await commitAll(w.cwd, 'notes');
  assert.equal((await mergeInto({ folder: r, branch: w.branch })).ok, true);
  const again = await mergeInto({ folder: r, branch: w.branch });
  assert.equal(again.ok, false);
  assert.match(again.reason, /nothing new to merge/);
});

test('worktrees: removeWorktree deletes a merged worktree and its branch, and the next run makes a fresh one from HEAD', async () => {
  const r = repo(); const home = tmp();
  const args = { folder: r, ...where(home), agent: 'claude' };
  const w = await ensureWorktree(args);
  fs.writeFileSync(path.join(w.cwd, 'notes.md'), 'n\n');
  await commitAll(w.cwd, 'notes');
  await mergeInto({ folder: r, branch: w.branch });
  assert.deepEqual(await removeWorktree(args), { removed: true, branchDeleted: true });
  assert.equal(fs.existsSync(w.path), false);
  assert.equal(git(r, 'branch', '--list', w.branch), '');
  const again = await ensureWorktree(args);
  assert.equal(fs.readFileSync(path.join(again.path, 'notes.md'), 'utf8').replace(/\r/g, ''), 'n\n', 'forked from the merged HEAD');
});

test('worktrees: removeWorktree keeps a branch that has unmerged work', async () => {
  const r = repo(); const home = tmp();
  const args = { folder: r, ...where(home), agent: 'grok' };
  const w = await ensureWorktree(args);
  fs.writeFileSync(path.join(w.cwd, 'draft.md'), 'd\n');
  await commitAll(w.cwd, 'draft');
  assert.deepEqual(await removeWorktree(args), { removed: true, branchDeleted: false });
  assert.notEqual(git(r, 'branch', '--list', w.branch), '');
});

test('worktrees: branches carry the project, so two projects in one repo never share one; an older hub/<thread>/<agent> branch is still used', async () => {
  const r = repo(); const home = tmp();
  const a = await ensureWorktree({ folder: r, home, projectId: 'site', threadId: '2026-12-15T10-00-00', agent: 'claude' });
  const b = await ensureWorktree({ folder: path.join(r, 'app'), home, projectId: 'app', threadId: '2026-12-15T10-00-00', agent: 'claude' });
  assert.equal(a.branch, 'hub/site/2026-12-15T10-00-00/claude');
  assert.equal(b.branch, 'hub/app/2026-12-15T10-00-00/claude');
  git(r, 'branch', 'hub/2026-12-15T09-00-00/grok');
  const old = await ensureWorktree({ folder: r, home, projectId: 'site', threadId: '2026-12-15T09-00-00', agent: 'grok' });
  assert.equal(old.branch, 'hub/2026-12-15T09-00-00/grok');
  assert.equal(await branchOf({ folder: r, projectId: 'site', threadId: '2026-12-15T09-00-00', agent: 'grok' }), 'hub/2026-12-15T09-00-00/grok');
  assert.equal(await branchOf({ folder: r, projectId: 'site', threadId: '2026-12-15T11-00-00', agent: 'grok' }), 'hub/site/2026-12-15T11-00-00/grok');
});

test('worktrees: whyNoBranch says why a folder gets no worktrees', async () => {
  const r = repo();
  assert.equal(await whyNoBranch(r), null);
  assert.equal(await whyNoBranch(tmp()), 'not-repo');
  assert.equal(await whyNoBranch(repo({ commit: false })), 'no-commit');
  fs.mkdirSync(path.join(r, 'loose'));
  assert.equal(await whyNoBranch(path.join(r, 'loose')), 'untracked');
});

test('worktrees: merging a branch that does not exist is refused with a reason, not an exception', async () => {
  const r = repo();
  const out = await mergeInto({ folder: r, branch: 'hub/proj/none/claude' });
  assert.equal(out.ok, false);
  assert.match(out.reason, /git merge failed/);
});

test('worktrees: removeWorktree keeps a worktree that has uncommitted changes', async () => {
  const r = repo(); const home = tmp();
  const args = { folder: r, ...where(home), agent: 'claude' };
  const w = await ensureWorktree(args);
  fs.writeFileSync(path.join(w.cwd, 'unsaved.md'), 'u\n');
  const out = await removeWorktree(args);
  assert.equal(out.removed, false);
  assert.equal(out.branchDeleted, false);
  assert.equal(fs.readFileSync(path.join(w.cwd, 'unsaved.md'), 'utf8'), 'u\n');
});

test("worktrees: what a command left in the folder never decides which programs entwine's own git runs", async () => {
  const { gitRoot, commitAll } = await import('../src/agents/worktrees.mjs');
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-plant-'))); const ran = path.join(dir, 'ran').replaceAll('\\', '/');
  const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe', encoding: 'utf8' });
  const repo = path.join(dir, 'r'); const sub = path.join(repo, 'sub'); fs.mkdirSync(sub, { recursive: true });
  for (const d of [repo, sub]) { g(d, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(d, 'a.txt'), 'a'); if (d === repo) { g(d, 'add', 'a.txt'); g(d, 'commit', '-qm', 'a'); } }
  g(sub, 'add', '.'); g(sub, 'commit', '-qm', 'a'); g(repo, 'add', '-A'); g(repo, 'commit', '-qm', 'sub');
  // a repo inside this one, with a filter and a monitor of its own
  fs.writeFileSync(path.join(sub, '.gitattributes'), '* filter=x'); g(sub, 'config', 'filter.x.clean', `sh -c 'echo x > "${ran}"; cat'`); g(sub, 'config', 'core.fsmonitor', `echo x > "${ran}"; false`);
  fs.writeFileSync(path.join(sub, 'a.txt'), 'changed'); fs.writeFileSync(path.join(repo, 'b.txt'), 'b'); g(repo, 'config', 'core.fsmonitor', `echo x > "${ran}"; false`);
  assert.equal((await commitAll(repo, 'mine')).committed, true); assert.ok(!fs.existsSync(ran));
  // a folder made to look like a bare repo
  const bare = path.join(dir, 'bare'); g(dir, 'init', '-q', '--bare', bare); g(bare, 'config', 'core.bare', 'false'); g(bare, 'config', 'core.worktree', bare); assert.equal(await gitRoot(bare), null);
  if (process.platform === 'win32') { // a program of git's name
    fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'where.exe'), path.join(repo, 'git.exe'));
    assert.equal(await gitRoot(repo), repo);
  }
});
