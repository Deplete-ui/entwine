import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gitDirs, needsSignIn, sandboxPolicy, startsRepo, whyNot } from '../src/sandbox/policy.mjs';

const real = (p) => fs.realpathSync.native(p);
const scratch = () => real(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx pölicy ')));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe' }).toString();
function repo() {
  const base = scratch(); const main = path.join(base, 'main'); fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(main, 'a.txt'), 'a'); git(main, 'add', '.'); git(main, 'commit', '-qm', 'a');
  const [grok, claude] = ['grok', 'claude'].map((n) => { const wt = path.join(base, 'wt', n); git(main, 'worktree', 'add', '-q', wt, '-b', n); return real(wt); });
  return { base, main, grok, claude };
}
const roots = (base) => ({ home: path.join(base, 'home'), userHome: path.join(base, 'user'), project: 'app', agent: 'grok' });
const paths = (list) => list.map((e) => e.path ?? e);

test('policy: a worktree may write its folder, its git dir and the common one, never their hooks or config', async () => {
  const { base, main, grok, claude } = repo();
  const p = sandboxPolicy({ cwd: grok, git: await gitDirs(grok), platform: 'darwin', ...roots(base) });
  const common = path.join(main, '.git');
  assert.ok([grok, common].every((d) => p.allowWrite.includes(d)), JSON.stringify(p.allowWrite));
  assert.ok(!p.allowWrite.some((d) => claude === d || claude.startsWith(d + path.sep)), "the other agent's folder is not writable");
  for (const f of ['hooks', 'config', 'info']) assert.ok(p.denyWrite.includes(path.join(common, f)), f);
  for (const f of ['config.worktree', 'commondir', 'gitdir']) for (const wt of ['grok', 'claude']) assert.ok(p.denyWrite.includes(path.join(common, 'worktrees', wt, f)), `${wt} ${f}`);
  assert.ok(p.denyWrite.includes(path.join(common, 'commondir')), 'where git finds its config and hooks');
  assert.ok(p.denyWrite.includes(path.join(grok, '.git')), 'the pointer to the git dir');
});

test('policy: settings that run programs on their own are write-denied in the working folder', () => {
  const base = scratch(); const cwd = path.join(base, 'p'); fs.mkdirSync(cwd);
  const p = sandboxPolicy({ cwd, git: null, platform: 'darwin', ...roots(base) });
  for (const f of ['.claude/settings.json', '.claude/settings.local.json', '.claude/agents', '.claude/commands', '.claude/plugins', '.cursor', '.grok', '.mcp.json', '.vscode', '.idea']) assert.ok(p.denyWrite.includes(path.join(cwd, ...f.split('/'))), f);
});

test("policy: a submodule's hooks and config, and hooks kept in the project itself, are denied too", async () => {
  const { base, main } = repo(); const mod = path.join(main, '.git', 'modules', 'libs', 'x'); fs.mkdirSync(path.join(mod, 'hooks'), { recursive: true }); fs.writeFileSync(path.join(mod, 'HEAD'), 'ref: refs/heads/main');
  git(main, 'config', 'core.hooksPath', '.githooks');
  const p = sandboxPolicy({ cwd: main, git: await gitDirs(main), platform: 'darwin', ...roots(base) });
  for (const f of [path.join(mod, 'hooks'), path.join(mod, 'config'), path.join(main, '.githooks')]) assert.ok(p.denyWrite.includes(f), f);
});

test("policy: a temp or cache folder that was swapped for a link is made again, never followed", () => {
  const base = scratch(); const cwd = path.join(base, 'p'); fs.mkdirSync(cwd); const theirs = path.join(base, 'theirs'); fs.mkdirSync(theirs); fs.writeFileSync(path.join(theirs, 'keep'), 'x');
  const make = () => sandboxPolicy({ cwd, git: null, platform: 'darwin', ...roots(base) });
  const before = make().allowWrite;
  for (const d of before.filter((x) => x !== cwd)) { fs.rmdirSync(d); fs.symlinkSync(theirs, d, 'junction'); }
  const after = make().allowWrite;
  assert.deepEqual(after, before); assert.ok(after.every((d) => fs.realpathSync.native(d) === d)); assert.deepEqual(fs.readdirSync(theirs), ['keep']);
});

test('policy: outside git, a .git that appears is not a command\'s to make', () => {
  const base = scratch(); const cwd = path.join(base, 'p'); fs.mkdirSync(cwd); const at = path.join(cwd, '.git');
  assert.ok(sandboxPolicy({ cwd, git: null, platform: 'darwin', ...roots(base) }).denyWrite.includes(at));
  for (const platform of ['win32', 'linux']) assert.ok(sandboxPolicy({ cwd, git: null, platform, ...roots(base) }).watch.includes(at), platform);
});

test('policy: on Windows and Linux only files that exist are denied (srt would create the others), and the rest are watched', () => {
  const base = scratch(); const cwd = path.join(base, 'p'); fs.mkdirSync(path.join(cwd, '.vscode'), { recursive: true });
  const p = sandboxPolicy({ cwd, git: null, platform: 'win32', ...roots(base) });
  assert.deepEqual(p.denyWrite, [path.join(cwd, '.vscode')]);
  assert.ok(p.watch.includes(path.join(cwd, '.mcp.json')) && p.watch.includes(path.join(cwd, '.claude', 'settings.json')));
  assert.ok(!p.watch.includes(path.join(cwd, '.vscode')));
  assert.deepEqual(sandboxPolicy({ cwd, git: null, platform: 'linux', ...roots(base) }).watch, p.watch);
  assert.deepEqual(sandboxPolicy({ cwd, git: null, platform: 'darwin', ...roots(base) }).watch, []);
});

test('policy: temp and caches point into entwine\'s folder, per project, and exist', () => {
  const base = scratch(); const cwd = path.join(base, 'p'); fs.mkdirSync(cwd);
  const p = sandboxPolicy({ cwd, git: null, platform: 'linux', ...roots(base) });
  const tmp = p.env.TMP; assert.equal(path.dirname(tmp), path.join(base, 'home', 'sandbox', 'tmp')); assert.equal(path.basename(tmp).length, 10);
  assert.notEqual(sandboxPolicy({ cwd, git: null, platform: 'linux', ...roots(base), agent: 'claude' }).env.TMP, tmp, 'one for each');
  const cache = path.join(base, 'home', 'sandbox', 'cache', 'app');
  for (const k of ['TMP', 'TEMP', 'TMPDIR']) assert.equal(p.env[k], tmp);
  assert.equal(p.env.TMPPREFIX, path.join(tmp, 'zsh'), 'zsh: here documents');
  assert.ok(p.env.npm_config_cache.startsWith(cache) && p.env.PIP_CACHE_DIR.startsWith(cache) && p.env.CARGO_HOME.startsWith(cache));
  assert.ok(p.env.npm_config_userconfig.startsWith(tmp), 'npm must not trip over a ~/.npmrc it may not read');
  assert.ok(fs.statSync(tmp).isDirectory() && fs.statSync(cache).isDirectory());
  assert.ok(p.allowWrite.includes(tmp) && p.allowWrite.includes(cache));
});

test('policy: saved logins and entwine\'s own data can\'t be read; its worktrees and caches can', () => {
  const base = scratch(); const cwd = path.join(base, 'p'); fs.mkdirSync(cwd); const r = roots(base);
  for (const d of ['.ssh', '.aws', '.config/gh']) fs.mkdirSync(path.join(r.userHome, ...d.split('/')), { recursive: true });
  fs.mkdirSync(path.join(r.home, 'sessions'), { recursive: true }); fs.writeFileSync(path.join(r.home, 'config.json'), '{}'); fs.writeFileSync(path.join(r.userHome, '.npmrc'), 'x');
  const p = sandboxPolicy({ cwd, git: null, platform: 'linux', ...r, hide: [path.join(base, 'p')] });
  for (const f of ['.ssh', '.aws', '.config/gh', '.npmrc']) assert.ok(p.denyRead.includes(path.join(r.userHome, ...f.split('/'))), f);
  assert.ok(p.denyRead.includes(path.join(r.home, 'sessions')) && p.denyRead.includes(path.join(r.home, 'config.json')));
  assert.ok(!p.denyRead.some((d) => p.allowWrite.some((w) => w === d && w !== cwd)));
  assert.ok(p.denyRead.includes(cwd), 'hide: what the caller adds');
  assert.ok(!p.denyRead.includes(path.join(r.userHome, '.kube')), 'a folder that is not there hides nothing');
});

test('policy: the lists name real paths, links resolved', () => {
  const base = scratch(); const cwd = path.join(base, 'p'); fs.mkdirSync(cwd); const link = path.join(base, 'l'); fs.symlinkSync(cwd, link, 'junction');
  assert.ok(sandboxPolicy({ cwd: link, git: null, platform: 'linux', ...roots(base) }).allowWrite.includes(cwd));
});

test('policy: a whole drive, the home folder, or a folder above either can\'t turn on; nor one that holds entwine', () => {
  const base = scratch(); const userHome = path.join(base, 'user'); const inside = path.join(userHome, 'code'); fs.mkdirSync(inside, { recursive: true });
  const at = (folder, more = {}) => whyNot({ folder, userHome, home: path.join(userHome, '.entwine'), ...more });
  assert.equal(at(path.parse(base).root), 'this folder is a whole drive');
  assert.equal(at(userHome), 'this folder holds your whole user folder');
  assert.equal(at(base), 'this folder holds your whole user folder');
  assert.equal(at(inside), null);
  assert.equal(at(inside, { engineFiles: [path.join(inside, 'desktop', 'helper.mjs')] }), "entwine's own files are in this folder");
  fs.mkdirSync(path.join(userHome, '.entwine')); assert.equal(at(path.join(userHome, '.entwine')), "entwine's own files are in this folder");
});

test('gitDirs: null outside git; a sub-folder of a repo finds the repo\'s', async () => {
  assert.equal(await gitDirs(scratch()), null);
  const { main } = repo(); const sub = path.join(main, 'sub'); fs.mkdirSync(sub);
  assert.deepEqual(await gitDirs(sub), { gitDir: path.join(main, '.git'), commonDir: path.join(main, '.git'), hooks: path.join(main, '.git', 'hooks') });
});

test('sign-ins: commands that send with your saved login are known; ordinary ones are not', () => {
  for (const c of ['git push', 'git -C sub push origin main', 'cd x && git push', 'gh pr create', 'npm publish', 'git clone git@github.com:a/b.git', 'git -c a=b push', 'ssh host ls', 'docker push x']) assert.equal(needsSignIn(c), true, c);
  for (const c of ['git status', 'npm test', 'echo git push', 'git commit -m "git push later"', 'rm -rf build', 'node push.js', 'npm install', 'git pull --rebase', 'git clone https://github.com/a/b', 'git -c push status']) assert.equal(needsSignIn(c), false, c);
});

test('a new repo in the project folder itself is known; one in a folder of its own is not one', () => {
  for (const c of ['git init', 'git init -q -b main', 'git init .', 'npm init -y && git init', 'git clone https://github.com/a/b .']) assert.equal(startsRepo(c), true, c);
  for (const c of ['git init sub', 'git clone https://github.com/a/b', 'git clone https://github.com/a/b x', 'npm init', 'echo git init', 'git status']) assert.equal(startsRepo(c), false, c);
});

test('policy: what git would look for and not find is put there, harmless, so that a command never gets to', async () => {
  const { base, main, grok } = repo(); const common = path.join(main, '.git');
  fs.rmSync(path.join(common, 'hooks'), { recursive: true });
  const p = sandboxPolicy({ cwd: grok, git: await gitDirs(grok), platform: 'linux', ...roots(base) });
  for (const f of ['hooks', 'info', 'commondir']) { assert.ok(p.denyWrite.includes(path.join(common, f)), f); assert.ok(!p.watch.includes(path.join(common, f)), f); }
  assert.deepEqual(fs.readdirSync(path.join(common, 'hooks')), []);
  for (const at of [main, grok]) { // git takes it as it was
    fs.writeFileSync(path.join(at, 'b.txt'), at); git(at, 'add', '.'); git(at, 'commit', '-qm', 'b'); assert.equal(git(at, 'status', '--porcelain'), '');
    assert.equal((await gitDirs(at)).commonDir, common);
  }
  git(main, 'worktree', 'add', '-q', path.join(base, 'more'), '-b', 'more'); git(main, 'gc', '-q'); git(main, 'fsck');
  const again = sandboxPolicy({ cwd: main, git: await gitDirs(main), platform: 'win32', ...roots(base) }); assert.ok(again.denyWrite.includes(path.join(common, 'commondir')));
});
