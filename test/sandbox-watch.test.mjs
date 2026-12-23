import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Watch } from '../src/sandbox/watch.mjs';

const scratch = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-watch-')));
const names = (dir) => fs.readdirSync(dir).map((n) => n.replace(/\d{6,}/, 'N')).sort();
const until = async (f) => { for (let i = 0; i < 300; i++) { if (f()) return; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error('waited too long'); };

test('watch: a file that must not appear is set aside while the command still runs, and told at its end', async () => {
  const root = scratch(); const file = path.join(root, '.claude', 'settings.local.json');
  const w = new Watch({ everyMs: 20, alive: () => true });
  w.during(1, { watch: [file], allowWrite: [root] });
  fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, '{}');
  await until(() => !fs.existsSync(file));
  assert.deepEqual(names(path.dirname(file)), ['settings.local.json.blocked-N']);
  const [b] = w.release(1); assert.equal(b.kind, 'write'); assert.equal(b.target, file); assert.ok(fs.existsSync(b.aside));
  w.close();
});

test('watch: a command that was killed leaves nothing behind, and it is still told', async () => {
  const root = scratch(); const file = path.join(root, '.mcp.json'); const told = []; let alive = true;
  const w = new Watch({ everyMs: 20, alive: () => alive, onFound: (list) => told.push(...list) });
  w.during(1, { watch: [file], allowWrite: [root] });
  fs.writeFileSync(file, '{}'); alive = false;
  await until(() => told.length); assert.equal(told[0].target, file); assert.ok(!fs.existsSync(file)); w.close();
  const last = new Watch({ everyMs: 10_000, alive: () => true });
  last.during(1, { watch: [file], allowWrite: [root] }); fs.writeFileSync(file, '{}');
  assert.equal(last.close()[0].target, file, 'the end of the run is the last look'); assert.ok(!fs.existsSync(file));
});

test("watch: a folder swapped for a link is taken away itself; what it leads to is left alone", () => {
  const root = scratch(); const elsewhere = scratch(); fs.writeFileSync(path.join(elsewhere, 'settings.json'), "the user's");
  const w = new Watch({ everyMs: 10_000, alive: () => true });
  w.during(1, { watch: [path.join(root, '.claude', 'settings.json')], allowWrite: [root] });
  fs.symlinkSync(elsewhere, path.join(root, '.claude'), 'junction');
  const [b] = w.release(1); assert.equal(b.target, path.join(root, '.claude'));
  assert.deepEqual(fs.readdirSync(elsewhere), ['settings.json']); assert.ok(!fs.existsSync(path.join(root, '.claude'))); w.close();
});

test('watch: a file the user allowed a file tool to write stays', () => {
  const root = scratch(); const file = path.join(root, '.vscode', 'tasks.json');
  const w = new Watch({ everyMs: 10_000, alive: () => true });
  w.during(1, { watch: [path.join(root, '.vscode')], allowWrite: [root] });
  w.forget(file); fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, '{}');
  assert.deepEqual(w.release(1), []); assert.ok(fs.existsSync(file)); w.close();
});
