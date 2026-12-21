// Undo and pace: putting a run's files back, and noticing an agent going in circles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UndoStore } from '../src/agents/undo.mjs';
import { Pace } from '../src/agents/pace.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-undo-'));
function setup(opts = {}) {
  const proj = tmp(); const run = crypto.randomUUID();
  const store = new UndoStore({ dir: path.join(tmp(), 'undo'), ...opts });
  const edit = (name, text) => { const f = path.join(proj, name); store.save(run, f); fs.writeFileSync(f, text); store.seal(run, f); return f; };
  return { proj, run, store, edit };
}

test('undo: an edited file comes back byte for byte, a created one goes, however often the run wrote them', () => {
  const { proj, run, store, edit } = setup();
  const old = path.join(proj, 'a.bin'); const bytes = crypto.randomBytes(5000);
  fs.writeFileSync(old, bytes);
  edit('a.bin', 'one'); edit('a.bin', 'two'); const made = edit('new.txt', 'x');
  assert.deepEqual(store.files(run), [old, made]);
  assert.deepEqual(store.undo(run), { restored: [old], removed: [made], skipped: [] });
  assert.deepEqual(fs.readFileSync(old), bytes);
  assert.equal(fs.existsSync(made), false);
});

test('undo: a file changed after the run is left alone and named; an edit that never landed is not listed', () => {
  const { proj, run, store, edit } = setup();
  const f = path.join(proj, 'a.txt'); fs.writeFileSync(f, 'before');
  edit('a.txt', 'agent'); fs.writeFileSync(f, 'mine');
  store.save(run, path.join(proj, 'denied.txt'));
  const r = store.undo(run);
  assert.equal(fs.readFileSync(f, 'utf8'), 'mine');
  assert.deepEqual(r.skipped.map((s) => s.path), [f]);
  assert.match(r.skipped[0].why, /changed again/);
  assert.deepEqual(store.files(run), [f]);
});

test('undo: a file too big to copy is refused, and a run id can never be a path', () => {
  const { proj, run, store } = setup({ maxFile: 3 });
  const f = path.join(proj, 'big.txt'); fs.writeFileSync(f, 'four');
  assert.throws(() => store.save(run, f), /too big/);
  assert.throws(() => store.undo('../x'), /bad run id/);
  assert.deepEqual(store.undo(crypto.randomUUID()), { restored: [], removed: [], skipped: [] });
});

test('pace: the fourth identical call with the same result pauses; different results or a file change in between do not', () => {
  const call = (text = 'same') => ({ name: 'Bash', input: { command: 'npm test' }, text });
  const p = new Pace();
  assert.deepEqual([1, 2, 3].map(() => p.step(call())), [null, null, null]);
  assert.match(p.step(call()), /same Bash call 4 times/);
  const q = new Pace();
  for (let i = 0; i < 12; i++) { assert.equal(q.step(call()), null); assert.equal(q.step({ name: 'Edit', input: { i }, text: 'ok', changed: true }), null); }
  const r = new Pace();
  for (let i = 0; i < 10; i++) assert.equal(r.step(call(`run ${i}`)), null);
});

test('pace: sixty useful steps go through, and a very long run pauses', () => {
  const p = new Pace({ maxSteps: 100 });
  for (let i = 1; i < 100; i++) assert.equal(p.step({ name: 'Read', input: { i }, text: '' }), null);
  assert.match(p.step({ name: 'Read', input: {}, text: '' }), /100 steps/);
});

test('undo: the same file under another case is one file on Windows, and unreadable records say so', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-undo-'));
  const store = new UndoStore({ dir: path.join(dir, 'u') });
  const run = '11111111-1111-1111-1111-111111111111';
  const [a, b] = ['A.txt', 'a.txt'].map((f) => path.join(dir, f));
  fs.writeFileSync(a, 'orig');
  store.save(run, a); fs.writeFileSync(a, 'one'); store.seal(run, a);
  store.save(run, b); fs.writeFileSync(b, 'two'); store.seal(run, b);
  assert.deepEqual(store.undo(run).skipped, []);
  assert.equal(fs.readFileSync(a, 'utf8'), 'orig');
  fs.writeFileSync(path.join(dir, 'u', run, 'files.json'), '{bad');
  assert.throws(() => store.undo(run), /can't read/);
});
