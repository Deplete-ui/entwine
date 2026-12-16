import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createUpdates, CHECK_EVERY_MS } = require('../desktop/updates.cjs');
const RELEASES = 'https://github.com/Deplete-ui/entwine/releases';

function fakeUpdater() {
  const u = new EventEmitter();
  u.autoDownload = null;
  u.checks = 0;
  u.checkForUpdates = async () => { u.checks++; };
  return u;
}
function fakeTimers() {
  const t = { pending: [], setTimeout: (fn, ms) => { const h = { fn, ms }; t.pending.push(h); return h; }, clearTimeout: (h) => { t.pending = t.pending.filter((x) => x !== h); } };
  t.fire = (ms) => { const h = t.pending.find((x) => x.ms === ms); t.pending = t.pending.filter((x) => x !== h); h.fn(); };
  return t;
}
const make = (o = {}) => {
  const updater = fakeUpdater();
  const timers = fakeTimers();
  const installs = [];
  const logs = [];
  let idle = true;
  const u = createUpdates({
    updater, packaged: true, platform: 'win32', macSigned: false, isIdle: () => idle, timers,
    quitAndInstall: () => installs.push(1), log: { info: (m) => logs.push(m) }, releasesUrl: RELEASES, ...o,
  });
  return { u, updater, timers, installs, logs, setIdle: (v) => { idle = v; } };
};

test('update: found → downloaded in the background → "Restart to update"', async () => {
  const { u, updater } = make();
  await u.start();
  assert.equal(updater.checks, 1);
  assert.equal(updater.autoDownload, true);
  updater.emit('update-available', { version: '0.2.0' });
  assert.equal(u.state().status, 'downloading');
  updater.emit('update-downloaded', { version: '0.2.0' });
  assert.deepEqual(u.state(), { status: 'ready', version: '0.2.0' });
});

test('update: never restarts while an agent runs or waits for approval: waits until idle', async () => {
  const { u, updater, timers, installs, setIdle } = make();
  await u.start();
  updater.emit('update-downloaded', { version: '0.2.0' });
  setIdle(false);
  u.restart();
  assert.equal(u.state().status, 'waiting');
  assert.equal(installs.length, 0);
  timers.fire(5000);
  assert.equal(installs.length, 0, 'still busy');
  setIdle(true);
  timers.fire(5000);
  assert.equal(installs.length, 1);
});

test('update: restart when idle installs at once, and only once', async () => {
  const { u, updater, installs } = make();
  await u.start();
  updater.emit('update-downloaded', { version: '0.2.0' });
  u.restart();
  u.restart();
  assert.equal(installs.length, 1);
});

test('update: restart before anything is downloaded does nothing', async () => {
  const { u, installs } = make();
  await u.start();
  u.restart();
  assert.equal(installs.length, 0);
  assert.equal(u.state().status, 'idle');
});

test('update: offline or 404 → logged once, no banner, next check in 6 h', async () => {
  const { u, updater, timers, logs } = make();
  updater.checkForUpdates = async () => { updater.checks++; throw new Error('net::ERR_INTERNET_DISCONNECTED'); };
  await u.start();
  updater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
  assert.equal(logs.length, 1);
  assert.equal(u.state().status, 'idle');
  assert.ok(timers.pending.some((h) => h.ms === CHECK_EVERY_MS));
  assert.equal(CHECK_EVERY_MS, 6 * 60 * 60 * 1000);
  timers.fire(CHECK_EVERY_MS);
  await new Promise((r) => setImmediate(r));
  assert.equal(updater.checks, 2);
  assert.equal(logs.length, 1, 'the same failure is not logged again');
});

test('update: unsigned mac doesn\'t auto-update: shows "New version: download" linking the release page', async () => {
  const { u, updater } = make({ platform: 'darwin', macSigned: false });
  await u.start();
  assert.equal(updater.autoDownload, false);
  updater.emit('update-available', { version: '0.2.0-beta.2' });
  assert.deepEqual(u.state(), { status: 'manual', version: '0.2.0-beta.2', url: `${RELEASES}/tag/v0.2.0-beta.2` });
});

test('update: a build run from source doesn\'t check', async () => {
  const { u, updater, timers } = make({ packaged: false });
  await u.start();
  assert.equal(updater.checks, 0);
  assert.equal(timers.pending.length, 0);
  assert.equal(u.state().status, 'off');
});

test('update: Linux (.deb) never installs itself (that takes a root password, also on quit): links the download', async () => {
  const { u, updater } = make({ platform: 'linux' });
  await u.start();
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  updater.emit('update-available', { version: '0.2.0' });
  assert.deepEqual(u.state(), { status: 'manual', version: '0.2.0', url: `${RELEASES}/tag/v0.2.0` });
});
