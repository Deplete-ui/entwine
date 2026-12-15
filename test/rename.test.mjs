// Step 6: duet is renamed entwine. Nothing the user already has is lost: the stored key, the
// ~/.duet folder (with its agents' worktrees), and DUET_* settings carry over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Keychain, SERVICE } from '../src/keychain.mjs';
import { migrateHome, legacyEnv } from '../src/home.mjs';
import { ensureWorktree } from '../src/agents/worktrees.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-rn-'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const ROOT = path.resolve(import.meta.dirname, '..');

/** A keychain fake keyed by service and account, for each OS's command shape. */
function keyedRun() {
  const store = new Map(); const calls = [];
  const run = (cmd, args, input) => {
    calls.push({ cmd, args });
    if (cmd === 'secret-tool') {
      const k = `${args[args.indexOf('service') + 1]}:${args[args.indexOf('account') + 1]}`;
      if (args[0] === 'store') { store.set(k, input); return { status: 0, stdout: '' }; }
      if (args[0] === 'lookup') return store.has(k) ? { status: 0, stdout: store.get(k) } : { status: 1, stdout: '' };
      if (args[0] === 'clear') return { status: store.delete(k) ? 0 : 1, stdout: '' };
    }
    if (cmd === 'security') {
      if (args[0] === '-i') {
        const q = (flag) => input.match(new RegExp(`${flag} "((?:[^"\\\\]|\\\\.)*)"`))[1].replace(/\\(.)/g, '$1');
        store.set(`${q('-s')}:${q('-a')}`, q('-w')); return { status: 0, stdout: '' };
      }
      const k = `${args[args.indexOf('-s') + 1]}:${args[args.indexOf('-a') + 1]}`;
      if (args[0] === 'find-generic-password') return store.has(k) ? { status: 0, stdout: `${store.get(k)}\n` } : { status: 44, stdout: '' };
      if (args[0] === 'delete-generic-password') return { status: store.delete(k) ? 0 : 44, stdout: '' };
    }
    if (cmd === 'powershell.exe') {
      const op = args.at(-2); const k = args.at(-1);
      if (op === 'set') { store.set(k, input); return { status: 0, stdout: '' }; }
      if (op === 'get') return store.has(k) ? { status: 0, stdout: store.get(k) } : { status: 3, stdout: '' };
      if (op === 'delete') return { status: store.delete(k) ? 0 : 3, stdout: '' };
    }
    return { status: 0, stdout: '' };
  };
  return { run, store, calls };
}

test('rename: the keychain service is entwine', () => {
  assert.equal(SERVICE, 'entwine');
});

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`rename (${platform}): a key stored by duet is found, moved to entwine, and the old entry removed`, () => {
    const f = keyedRun();
    new Keychain({ platform, run: f.run }).set('xai', 'xai-old-secret');
    const moved = [...f.store.entries()][0];
    f.store.clear(); f.store.set(moved[0].replace(/^entwine/, 'duet'), moved[1]); // as duet stored it
    const kc = new Keychain({ platform, run: f.run });
    assert.equal(kc.get('xai'), 'xai-old-secret');
    assert.deepEqual([...f.store.keys()], [moved[0]], 'only the entwine entry is left');
    assert.equal(kc.get('xai'), 'xai-old-secret');
    assert.ok(kc.delete('xai'));
    assert.equal(kc.get('xai'), null);
  });
}

test('rename: a key stored under entwine wins over an old duet one, which is left alone', () => {
  const f = keyedRun();
  const kc = new Keychain({ platform: 'linux', run: f.run });
  f.store.set('duet:xai', 'xai-old'); f.store.set('entwine:xai', 'xai-new');
  assert.equal(kc.get('xai'), 'xai-new');
  assert.equal(f.store.get('duet:xai'), 'xai-old');
});

test('rename: ~/.duet moves to ~/.entwine, and its worktrees keep working with their uncommitted files', async () => {
  const base = tmp(); const from = path.join(base, '.duet'); const to = path.join(base, '.entwine');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo); git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.name', 'T'); git(repo, 'config', 'user.email', 't@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'start');
  fs.mkdirSync(path.join(from, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(from, 'config.json'), '{"maxUsd":2}');
  const args = { folder: repo, projectId: 'app', threadId: '2026-12-15T10-00-00', agent: 'claude' };
  const w = await ensureWorktree({ ...args, home: from });
  fs.writeFileSync(path.join(w.cwd, 'draft.md'), 'not committed\n');
  assert.deepEqual(migrateHome({ from, to }), { home: to, moved: true, repaired: 1, failed: [] });
  assert.equal(fs.realpathSync(from), fs.realpathSync(to), 'the old path now leads to the new folder, so an old copy still running writes there');
  assert.equal(fs.readFileSync(path.join(from, 'config.json'), 'utf8'), '{"maxUsd":2}');
  assert.equal(fs.readFileSync(path.join(to, 'config.json'), 'utf8'), '{"maxUsd":2}');
  const again = await ensureWorktree({ ...args, home: to });
  assert.equal(fs.readFileSync(path.join(again.cwd, 'draft.md'), 'utf8'), 'not committed\n', 'reused, not reset');
  assert.match(git(repo, 'worktree', 'list', '--porcelain'), /\.entwine/);
  git(repo, 'worktree', 'prune');
  assert.equal(git(again.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), again.branch, 'still a worktree after a prune');
});

test('rename: nothing moves when ~/.entwine exists already or there is no ~/.duet', () => {
  const base = tmp(); const from = path.join(base, '.duet'); const to = path.join(base, '.entwine');
  assert.deepEqual(migrateHome({ from, to }), { home: to, moved: false, repaired: 0, failed: [] });
  fs.mkdirSync(from); fs.mkdirSync(to);
  assert.deepEqual(migrateHome({ from, to }), { home: to, moved: false, repaired: 0, failed: [] });
  assert.ok(fs.existsSync(from), 'the old folder is left for the user');
});

test('rename: DUET_* settings carry over to ENTWINE_* unless those are set', () => {
  const env = { DUET_MAX_USD: '1', DUET_GROK_MODEL: 'old', ENTWINE_GROK_MODEL: 'new', PATH: 'p' };
  legacyEnv(env);
  assert.equal(env.ENTWINE_MAX_USD, '1');
  assert.equal(env.ENTWINE_GROK_MODEL, 'new');
  assert.equal(env.PATH, 'p');
});

test('rename: the package, command, app title and window say entwine', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'entwine');
  assert.deepEqual(pkg.bin, { entwine: 'bin/entwine.mjs' });
  assert.ok(fs.existsSync(path.join(ROOT, 'bin', 'entwine.mjs')));
  const desk = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop', 'package.json'), 'utf8'));
  assert.equal(desk.productName, 'entwine');
  assert.match(fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8'), /<title>entwine<\/title>/);
});

test('rename: no code or screen still says duet, except where it reads what duet left behind', () => {
  const files = [];
  const walk = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, n.name); if (n.isDirectory()) { if (n.name !== 'node_modules') walk(p); } else if (/\.(mjs|cjs|js|html|css|json)$/.test(n.name) && n.name !== 'package-lock.json') files.push(p); } };
  for (const d of ['src', 'ui', 'bin', 'desktop']) walk(path.join(ROOT, d));
  const left = files.flatMap((f) => fs.readFileSync(f, 'utf8').split(/\r?\n/).map((l, i) => ({ f: path.relative(ROOT, f), i: i + 1, l })))
    .filter(({ l }) => /duet/i.test(l) && !/LEGACY/.test(l));
  assert.deepEqual(left.map(({ f, i, l }) => `${f}:${i}: ${l.trim().slice(0, 120)}`), []);
});

test('rename: a worktree that cannot repair itself is repaired from its repo, and one that fails anyway is reported', async () => {
  const base = tmp(); const from = path.join(base, '.duet'); const to = path.join(base, '.entwine');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo); git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.name', 'T'); git(repo, 'config', 'user.email', 't@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'start');
  await ensureWorktree({ folder: repo, home: from, projectId: 'app', threadId: '2026-12-15T10-00-00', agent: 'claude' });
  fs.mkdirSync(path.join(from, 'worktrees', 'app', '2026-12-15T10-00-00', 'grok'), { recursive: true });
  fs.writeFileSync(path.join(from, 'worktrees', 'app', '2026-12-15T10-00-00', 'grok', '.git'), 'gitdir: /nowhere/.git/worktrees/x\n');
  const out = migrateHome({ from, to });
  assert.equal(out.repaired, 1);
  assert.deepEqual(out.failed.map((p) => path.basename(p)), ['grok']);
});

test('rename: storing a key removes any old duet copy, so it can never come back over the new one', () => {
  const f = keyedRun();
  f.store.set('duet:xai', 'xai-old');
  new Keychain({ platform: 'linux', run: f.run }).set('xai', 'xai-new');
  assert.deepEqual([...f.store.entries()], [['entwine:xai', 'xai-new']]);
});

test('rename: a moved key that reads back wrong is removed again, and the old one stays in use', () => {
  const f = keyedRun();
  const run = (cmd, args, input) => f.run(cmd, args, args[0] === 'store' ? `${input}?` : input); // the keychain mangles what it stores
  f.store.set('duet:xai', 'xai-old');
  const kc = new Keychain({ platform: 'linux', run });
  assert.equal(kc.get('xai'), 'xai-old');
  assert.deepEqual([...f.store.entries()], [['duet:xai', 'xai-old']]);
});

test('rename: doctor still finds a plaintext key left in a .duetrc', async () => {
  const { findPlaintextKeys } = await import('../src/keychain.mjs');
  const dir = tmp();
  fs.writeFileSync(path.join(dir, '.duetrc'), 'XAI_API_KEY=xai-abc\n');
  assert.ok(findPlaintextKeys({ cwd: dir, home: dir }).some((p) => p.endsWith('.duetrc')));
});
