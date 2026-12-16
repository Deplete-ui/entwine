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
  assert.deepEqual([...c.files].sort(), ['main.cjs', 'paths.cjs', 'smoke.cjs', 'updates.cjs']);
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

const { configFor } = require('../desktop/build-config.cjs');
const AZURE = { AZURE_SIGN_ENDPOINT: 'https://eus.codesigning.azure.net', AZURE_SIGN_ACCOUNT: 'acct', AZURE_SIGN_PROFILE: 'prof', AZURE_SIGN_PUBLISHER: 'Pub' };
const APPLE = { CSC_LINK: 'base64cert', CSC_KEY_PASSWORD: 'pw', APPLE_ID: 'a@b.c', APPLE_APP_SPECIFIC_PASSWORD: 'x', APPLE_TEAM_ID: 'T' };

test('release config: no signing options without their env; Azure/mac options with it', () => {
  const bare = configFor({});
  assert.equal(bare.win.azureSignOptions, undefined);
  assert.equal(bare.mac.identity, '-', 'unsigned mac is ad-hoc signed so it runs on Apple silicon');
  assert.equal(bare.mac.notarize, false);
  const signed = configFor({ ...AZURE, ...APPLE });
  assert.deepEqual(signed.win.azureSignOptions, { endpoint: AZURE.AZURE_SIGN_ENDPOINT, codeSigningAccountName: 'acct', certificateProfileName: 'prof', publisherName: 'Pub' });
  assert.equal(signed.mac.identity, undefined, 'electron-builder finds the CSC_LINK certificate');
  assert.equal(signed.mac.hardenedRuntime, true);
  assert.equal(signed.mac.notarize, true);
  assert.equal(configFor({ ...APPLE, APPLE_TEAM_ID: '' }).mac.notarize, false, 'notarizing needs all three Apple values');
  assert.equal(configFor({ AZURE_SIGN_ENDPOINT: 'x' }).win.azureSignOptions, undefined, 'all four Azure values or none');
});

test('release config: mac builds dmg and zip (the updater needs the zip); Windows nsis; Linux deb', () => {
  const c = configFor({});
  assert.deepEqual(c.mac.target, ['dmg', 'zip']);
  assert.deepEqual(c.win.target, ['nsis']);
  assert.deepEqual(c.linux.target, ['deb']);
});

test('release config: publishes to Deplete-ui/entwine on GitHub as a draft a person publishes', () => {
  assert.deepEqual(configFor({}).publish, { provider: 'github', owner: 'Deplete-ui', repo: 'entwine', releaseType: 'draft' });
});

test('release workflow: on v* tags, refuses a tag that isn\'t the app\'s version, creates the release before the builds upload', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(wf, /tags:\s*\[\s*'v\*'\s*\]/);
  assert.match(wf, /desktop\/package\.json/);
  assert.match(wf, /needs:\s*create/);
  assert.match(wf, /--publish always/);
  for (const os of ['ubuntu-latest', 'macos-latest', 'windows-latest']) assert.match(wf, new RegExp(os));
});
