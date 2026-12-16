import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const config = () => require('../desktop/electron-builder.config.cjs');
const version = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')).version;

test('package: ships src/, ui/, main.cjs and desktop/package.json only (no test, live, docs, reviews, dist)', () => {
  const c = config();
  assert.deepEqual([...c.files].sort(), ['main.cjs', 'paths.cjs', 'smoke.cjs']);
  const extra = Object.fromEntries(c.extraResources.map((r) => [r.to, r.from]));
  assert.deepEqual(extra, { src: '../src', ui: '../ui', 'package.json': '../package.json', LICENSE: '../LICENSE' });
  for (const shipped of [...c.files, ...c.extraResources.map((r) => r.from)]) {
    assert.doesNotMatch(shipped, /test|live|docs|reviews|dist|node_modules/);
  }
});

test('package: the app id and product name are the permanent ones', () => {
  const c = config();
  assert.equal(c.appId, 'io.github.deplete-ui.entwine');
  assert.equal(c.productName, 'entwine');
});

test('package: ROOT resolves to the resources folder when packaged', () => {
  const { rootFor } = require('../desktop/paths.cjs');
  assert.equal(rootFor({ isPackaged: true, resourcesPath: '/Apps/entwine/resources', dirname: '/x/app.asar' }), '/Apps/entwine/resources');
  assert.equal(rootFor({ isPackaged: false, resourcesPath: '/electron/resources', dirname: path.join('/repo', 'desktop') }), path.join('/repo'));
});

test('package: the RunAsNode fuse stays enabled (the approval bridge needs ELECTRON_RUN_AS_NODE)', () => {
  assert.equal(config().electronFuses.runAsNode, true);
});

test('release: the desktop package is the one version and the root matches it', () => {
  assert.equal(version('package.json'), version('desktop/package.json'));
});

test('smoke: boots on a scratch home, the approval bridge answers initialize, grep runs in its worker', async () => {
  const { runSmoke } = require('../desktop/smoke.cjs');
  const lines = [];
  const code = await runSmoke({ root: ROOT, version: '9.9.9', say: (l) => lines.push(l) });
  assert.equal(code, 0, lines.join('\n'));
  assert.equal(lines.at(-1), 'entwine ready 9.9.9');
});
