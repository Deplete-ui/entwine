import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Workspace, WorkspaceError, summarizeThread, membersOf } from '../src/workspace.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-ws-'));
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

// ---- final-review fixes --------------------------------------------------------------------

test('transcript: after a torn last line, the next event starts on its own line and survives a reopen', async () => {
  const { Transcript } = await import('../src/transcript.mjs');
  const file = path.join(tmp(), 't.jsonl');
  fs.writeFileSync(file, line({ id: 'a', author: 'user', text: 'one' }) + '{"author":"cla');
  const t = Transcript.open(file);
  t.append('user', 'two');
  assert.deepEqual(Transcript.open(file).events.map((e) => e.text), ['one', 'two']);
});

test('workspace: listing threads reads at most the newest `limit` files', () => {
  const home = tmp();
  const dir = path.join(home, 'sessions'); fs.mkdirSync(dir);
  for (let i = 0; i < 105; i++) fs.writeFileSync(path.join(dir, `2026-01-01T00-${String(Math.floor(i / 60)).padStart(2, '0')}-${String(i % 60).padStart(2, '0')}.jsonl`), '');
  const list = new Workspace({ home }).listThreads('chats', { limit: 100 });
  assert.equal(list.length, 100);
  assert.ok(list[0].id > list[99].id, 'newest first');
});

test('workspace: an unreadable projects.json is reported, never overwritten', () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, 'projects.json'), '[{"id":"keep","name":"Keep"'); // a hand-edit gone wrong
  const ws = new Workspace({ home });
  assert.equal(status(() => ws.createProject({ name: 'New', folder: folder() })), 500);
  assert.equal(status(() => ws.listProjects()), 500);
  assert.equal(fs.readFileSync(path.join(home, 'projects.json'), 'utf8'), '[{"id":"keep","name":"Keep"');
});

test('workspace: legacy chat sessions with free-form names still list and open; traversal is still refused', () => {
  const home = tmp();
  const dir = path.join(home, 'sessions'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'My_Notes.jsonl'), line({ author: 'user', text: 'hi' }));
  fs.writeFileSync(path.join(dir, 'a.b.jsonl'), '');
  const ws = new Workspace({ home });
  assert.deepEqual(ws.listThreads('chats').map((t) => t.id).sort(), ['My_Notes', 'a.b']);
  assert.equal(ws.threadFile('chats', 'My_Notes'), path.join(dir, 'My_Notes.jsonl'));
  for (const bad of ['..', '../x', 'a/b', 'a\\b', '.hidden']) assert.equal(status(() => ws.threadFile('chats', bad)), 400, bad);
  assert.equal(status(() => ws.threadFile('chats', 'Upper')), null);
});

test('workspace: a work thread starts with a header and a fresh UUID session id, and lists as kind work; a missing folder or Chats refuses one', () => {
  const home = tmp();
  const ws = new Workspace({ home });
  const p = ws.createProject({ name: 'App', folder: folder() });
  const a = ws.newWorkThread(p.id);
  const b = ws.newWorkThread(p.id);
  assert.match(a.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(a.sessionId, b.sessionId);
  assert.notEqual(a.threadId, b.threadId);
  const header = JSON.parse(fs.readFileSync(a.file, 'utf8').split('\n')[0]);
  assert.equal(header.author, 'thread');
  assert.deepEqual(header.meta, { kind: 'work', agent: 'claude', sessionId: a.sessionId });
  fs.appendFileSync(a.file, line({ author: 'user', text: 'fix the tests', meta: { type: 'task' } }) + line({ author: 'claude', text: 'on it', meta: { type: 'agent:text' } }) + line({ author: 'claude', text: '', meta: { type: 'tool:call' } }));
  const listed = ws.listThreads(p.id).find((t) => t.id === a.threadId);
  assert.equal(listed.kind, 'work');
  assert.equal(listed.title, 'fix the tests');
  assert.equal(listed.turns, 1, 'work threads count agent messages, not tool rows');
  assert.equal(status(() => ws.newWorkThread('chats')), 400);
  const gone = folder();
  const q = ws.createProject({ name: 'Gone', folder: gone });
  fs.rmSync(gone, { recursive: true });
  assert.equal(status(() => ws.newWorkThread(q.id)), 409);
  assert.equal(ws.project(p.id).folder, p.folder);
});

test('workspace: one unreadable thread file is listed as unreadable, and the rest still list', () => {
  const ws = new Workspace({ home: tmp() });
  const p = ws.createProject({ name: 'App', folder: folder() });
  const ok = ws.newWorkThread(p.id, { agent: 'grok' });
  const bad = ws.newWorkThread(p.id);
  fs.rmSync(bad.file);
  fs.mkdirSync(bad.file); // reading it throws, like a file locked or deleted mid-read
  const list = ws.listThreads(p.id);
  assert.deepEqual(list.map((t) => t.id).sort(), [ok.threadId, bad.threadId].sort());
  assert.equal(list.find((t) => t.id === bad.threadId).title, 'Unreadable thread');
  assert.equal(list.find((t) => t.id === ok.threadId).kind, 'work');
});

test('workspace: a work thread with no task yet is titled by its agent, not "Empty conversation"', () => {
  const ws = new Workspace({ home: tmp() });
  const p = ws.createProject({ name: 'App', folder: folder() });
  ws.newWorkThread(p.id, { agent: 'grok' });
  assert.equal(ws.listThreads(p.id)[0].title, 'New work for Grok');
});

// ---- step 5: tandem work threads ----
test('workspace: a tandem work thread lists its members, one session each, and an empty one is titled by all of them', () => {
  const ws = new Workspace({ home: tmp() });
  const p = ws.createProject({ name: 'App', folder: folder() });
  const t = ws.newWorkThread(p.id, { agents: ['claude', 'grok', 'gemini'] });
  const header = JSON.parse(fs.readFileSync(t.file, 'utf8').split('\n')[0]);
  assert.deepEqual(header.meta.members, ['claude', 'grok', 'gemini']);
  assert.deepEqual(Object.keys(header.meta.sessions), ['claude', 'grok', 'gemini']);
  assert.equal(new Set(Object.values(header.meta.sessions)).size, 3);
  assert.equal(header.meta.agent, 'claude', 'old readers still find an agent');
  assert.equal(header.meta.sessionId, header.meta.sessions.claude);
  assert.deepEqual(t.agents, ['claude', 'grok', 'gemini']);
  assert.deepEqual(membersOf(header), ['claude', 'grok', 'gemini']);
  assert.deepEqual(membersOf({ meta: { kind: 'work', agent: 'grok' } }), ['grok'], 'a solo thread from before');
  assert.deepEqual(membersOf({ meta: { kind: 'work' } }), ['claude']);
  assert.equal(ws.listThreads(p.id)[0].title, 'New work for Claude, Grok and Gemini');
  ws.newWorkThread(p.id, { agents: ['grok', 'claude'] });
  assert.ok(ws.listThreads(p.id).some((x) => x.title === 'New work for Grok and Claude'));
  const solo = ws.newWorkThread(p.id, { agents: ['grok'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(solo.file, 'utf8').split('\n')[0]).meta, { kind: 'work', agent: 'grok', sessionId: solo.sessionId }, 'a solo thread keeps its old header');
});

test('workspace: a project can be pointed at another folder, keeping its id, name and threads', () => {
  const home = tmp(); const ws = new Workspace({ home }); const to = folder();
  ws.createProject({ name: 'My App', folder: folder() });
  const { threadId } = ws.newThreadFile('my-app');
  assert.equal(ws.setFolder('my-app', to).folder, to);
  const saved = new Workspace({ home });
  assert.deepEqual([saved.project('my-app').name, saved.project('my-app').folder], ['My App', to]);
  assert.deepEqual(saved.listThreads('my-app').map((t) => t.id), [threadId]);
  for (const bad of ['relative/dir', path.join(tmp(), 'nope'), '', undefined]) assert.equal(status(() => ws.setFolder('my-app', bad)), 400);
  assert.equal(status(() => ws.setFolder('chats', to)), 400);
  assert.equal(status(() => ws.setFolder('nope', to)), 404);
  assert.equal(ws.project('my-app').folder, to);
});

test('workspace: a project on a whole drive is flagged', () => {
  const ws = new Workspace({ home: tmp() });
  ws.createProject({ name: 'Drive', folder: path.parse(os.tmpdir()).root });
  ws.createProject({ name: 'Fine', folder: folder() });
  const flag = (id) => ws.listProjects().find((p) => p.id === id).wholeDrive;
  assert.deepEqual([flag('drive'), flag('fine')], [true, false]);
});
