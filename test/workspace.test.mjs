import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Workspace, WorkspaceError, summarizeThread } from '../src/workspace.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'duet-ws-'));
const folder = () => { const d = path.join(tmp(), 'my proj é'); fs.mkdirSync(d); return d; };
const line = (o) => JSON.stringify(o) + '\n';
const status = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof WorkspaceError, e.message); return e.status; } return null; };

test('workspace: an empty home lists only the built-in Chats project', () => {
  assert.deepEqual(new Workspace({ home: tmp() }).listProjects(), [{ id: 'chats', name: 'Chats', folder: null, builtin: true, folderMissing: false }]);
});

test('workspace: projects get slug ids, de-duplicated, and survive a restart byte-identical', () => {
  const home = tmp(); const dir = folder();
  const ws = new Workspace({ home });
  assert.equal(ws.createProject({ name: 'My App', folder: dir }).id, 'my-app');
  assert.equal(ws.createProject({ name: 'My App', folder: dir }).id, 'my-app-2');
  const again = new Workspace({ home }).listProjects();
  assert.deepEqual(again.map((p) => p.id), ['chats', 'my-app', 'my-app-2']);
  assert.equal(again[1].folder, dir);
});

test('workspace: a relative or missing folder is refused with 400', () => {
  const ws = new Workspace({ home: tmp() });
  assert.equal(status(() => ws.createProject({ name: 'x', folder: 'relative/dir' })), 400);
  assert.equal(status(() => ws.createProject({ name: 'x', folder: path.join(tmp(), 'nope') })), 400);
  assert.equal(status(() => ws.createProject({ name: '', folder: folder() })), 400);
});

test('workspace: a project whose folder was deleted is listed as folderMissing', () => {
  const ws = new Workspace({ home: tmp() }); const dir = folder();
  ws.createProject({ name: 'Gone', folder: dir });
  fs.rmSync(dir, { recursive: true });
  assert.equal(ws.listProjects().find((p) => p.id === 'gone').folderMissing, true);
});

test('workspace: unsafe project and thread ids are refused before any path is built', () => {
  const ws = new Workspace({ home: tmp() });
  ws.createProject({ name: 'My App', folder: folder() });
  assert.equal(status(() => ws.threadFile('my-app', '../x')), 400);
  assert.equal(status(() => ws.threadFile('../x', 'a')), 400);
  assert.equal(status(() => ws.threadFile('My-App', 'a')), 400);
  assert.equal(status(() => ws.threadFile('my-app', 'a\\b')), 400);
  assert.equal(status(() => ws.threadFile('nope', 'a')), 404);
});

test('workspace: legacy sessions appear as Chats threads, and thread files live under the project', () => {
  const home = tmp(); const ws = new Workspace({ home });
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, 'sessions', '2026-01-01T00-00-00.jsonl'), line({ author: 'user', text: 'hello there' }) + line({ author: 'claude', text: 'hi' }));
  const [t] = ws.listThreads('chats');
  assert.equal(t.id, '2026-01-01T00-00-00'); assert.equal(t.turns, 1); assert.equal(t.kind, 'chat');
  assert.equal(ws.threadFile('chats', t.id), path.join(home, 'sessions', '2026-01-01T00-00-00.jsonl'));
  ws.createProject({ name: 'My App', folder: folder() });
  const a = ws.newThreadFile('my-app'); const b = ws.newThreadFile('my-app');
  assert.equal(path.dirname(a.file), path.join(home, 'projects', 'my-app', 'threads'));
  assert.notEqual(a.threadId, b.threadId, 'two threads in the same second must not share a file');
  assert.equal(ws.threadFile('my-app', a.threadId), a.file);
});

test('workspace: a torn last line is skipped when summarizing a thread', () => {
  const file = path.join(tmp(), 't.jsonl');
  fs.writeFileSync(file, line({ author: 'user', text: 'first question' }) + line({ author: 'grok', text: 'answer' }) + '{"author":"user","te');
  const s = summarizeThread(file);
  assert.equal(s.turns, 1); assert.equal(s.title, 'first question');
});
