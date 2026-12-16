// Step 7, Task 2: a local log you can debug the installed app from, with secrets redacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Log, redact, MAX_BYTES, KEEP } from '../src/log.mjs';
import { Engine } from '../src/engine.mjs';
import { MockProvider } from '../src/providers/mock.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-log-'));
const read = (dir) => fs.readFileSync(path.join(dir, 'entwine.log'), 'utf8');

test('log: sk-ant-…, xai-…, the UI token, cookies and Bearer headers never reach the file', () => {
  const dir = tmp();
  const log = new Log({ dir });
  log.addSecret('per-launch-token-abc123');
  log.error('boom', new Error('key sk-ant-api03-SECRETSECRET failed'), {
    xai: 'xai-ABCDEF123456', header: 'Authorization: Bearer abc.def.ghi', cookie: 'Cookie: entwine_token=zzz; other=1',
    url: 'http://127.0.0.1:5/app?k=per-launch-token-abc123', note: 'plain words stay',
  });
  const text = read(dir);
  for (const secret of ['SECRETSECRET', 'ABCDEF123456', 'abc.def.ghi', 'zzz', 'per-launch-token-abc123']) assert.ok(!text.includes(secret), secret);
  assert.match(text, /plain words stay/);
  assert.match(text, /ERROR boom/);
  assert.match(text, /sk-ant-…/);
});

test('log: redact() leaves ordinary text alone', () => {
  assert.equal(redact('the xai lane failed: 404 on grok-4'), 'the xai lane failed: 404 on grok-4');
  assert.equal(redact('token count 12'), 'token count 12');
});

test('log: rotates at 1 MB keeping 3', () => {
  assert.equal(MAX_BYTES, 1024 * 1024);
  assert.equal(KEEP, 3);
  const dir = tmp();
  const log = new Log({ dir, maxBytes: 2000 });
  for (let i = 0; i < 200; i++) log.info(`line ${i} ${'x'.repeat(50)}`);
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, ['entwine.log', 'entwine.log.1', 'entwine.log.2']);
  for (const f of files) assert.ok(fs.statSync(path.join(dir, f)).size <= 2000 + 200, f);
  assert.match(read(dir), /line 199/);
});

test('log: a write failure never throws into the caller', () => {
  const dir = tmp();
  const file = path.join(dir, 'not-a-dir');
  fs.writeFileSync(file, 'x');
  const log = new Log({ dir: path.join(file, 'logs') }); // a file where the folder should be
  assert.doesNotThrow(() => log.error('still fine', new Error('x')));
  assert.deepEqual(log.tail(5), []);
});

test('log: tail(n) gives the last n lines', () => {
  const dir = tmp();
  const log = new Log({ dir });
  for (let i = 0; i < 10; i++) log.info(`n${i}`);
  const t = log.tail(3);
  assert.equal(t.length, 3);
  assert.match(t[2], /n9/);
});

test('log: the engine logs its start and every failure', async () => {
  const home = tmp();
  const e = new Engine({ home, providers: { claude: new MockProvider('claude'), grok: new MockProvider('grok') } });
  assert.match(read(path.join(home, 'logs')), /INFO entwine started/);
  e.log.error('lane failed', new Error('grok 500'));
  assert.match(read(path.join(home, 'logs')), /ERROR lane failed.*grok 500/);
});

test('log: the desktop shell logs uncaught errors and boot failures', () => {
  const main = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'main.cjs'), 'utf8');
  assert.match(main, /process\.on\('uncaughtException'/);
  assert.match(main, /process\.on\('unhandledRejection'/);
  assert.match(main, /log\?\.error\('boot failed'/);
});
