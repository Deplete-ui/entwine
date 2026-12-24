// Found by the stress test of December 2026: each of these failed before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reviewCall } from '../src/agents/autopilot.mjs';
import { runFileTool } from '../src/agents/grok-tools.mjs';
import { AgentManager } from '../src/agents/manager.mjs';
import { UndoStore } from '../src/agents/undo.mjs';
import { ensureWorktree } from '../src/agents/worktrees.mjs';
import { Budget } from '../src/budget.mjs';
import { Engine } from '../src/engine.mjs';
import { ClaudeCodeProvider } from '../src/providers/claude-code.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { XaiProvider } from '../src/providers/xai.mjs';
import { Transcript } from '../src/transcript.mjs';
import { Workspace } from '../src/workspace.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-hard-'));
const keychain = { backend: 'fake', unavailable: () => null, set() {}, get: () => null };
const until = async (fn) => { for (let i = 0; i < 300; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 5)); } throw new Error('timed out'); };

// ---- the safety code --------------------------------------------------------------------------

test('auto: a file added to from a wildcard that covers its own input asks', () => {
  const cwd = tmp(); fs.writeFileSync(path.join(cwd, 'a.txt'), 'x');
  for (const command of ['tee --append *.txt < a.txt', 'cat a.txt | tee -a *.txt', 'cat *.txt >> a.txt']) assert.match(reviewCall({ tool: 'Bash', input: { command }, cwd }) ?? '', /feeds a file into itself/, command);
  assert.equal(reviewCall({ tool: 'Bash', input: { command: 'cat a.txt >> b.log' }, cwd }), null);
});

/** A run of scripted steps: `edit(file, text)` writes for real, `end()` finishes. */
function agent({ folder = tmp() } = {}) {
  const ws = new Workspace({ home: tmp() });
  const p = ws.createProject({ name: 'App', folder }).id;
  const runs = [];
  const runTask = (opts) => {
    const q = []; let wake = () => {}; const put = (e) => { q.push(e); wake(); };
    const run = {
      opts, put,
      ask: (name, input) => opts.ask(name, input, 't'),
      use: async (name, input, { result = true, act = () => {} } = {}) => { const toolUseId = crypto.randomUUID(); put({ type: 'tool:call', toolUseId, name, input }); await opts.ask(name, input, toolUseId); act(); if (result) put({ type: 'tool:result', toolUseId, isError: false, text: 'ok' }); },
      end: () => put({ type: 'exit', code: 0, stderr: '' }),
    };
    put({ type: 'init', billed: false }); runs.push(run);
    return { events: (async function* () { for (;;) { while (!q.length) await new Promise((r) => { wake = r; }); const e = q.shift(); yield e; if (e.type === 'exit') return; } })(), stop: async () => put({ type: 'exit', code: null, stderr: '' }) };
  };
  const m = new AgentManager({ workspace: ws, budget: new Budget(), runTask, approveUrl: 'http://127.0.0.1:1/x' });
  const thread = () => ws.newWorkThread(p).threadId;
  const of = (t, type) => m.transcript(p, t).events.filter((e) => e.meta?.type === type);
  return { ws, p, m, runs, thread, of, folder };
}

test('undo: an edit cut off by Stop, before the agent heard it landed, can still be undone', async () => {
  const s = agent(); const t = s.thread(); const file = path.join(s.folder, 'a.txt'); fs.writeFileSync(file, 'mine');
  await s.m.send(s.p, t, 'go');
  await s.runs[0].use('Write', { file_path: 'a.txt', content: 'agent' }, { result: false, act: () => fs.writeFileSync(file, 'agent') });
  await s.m.stop(s.p, t);
  const [ready] = s.of(t, 'undo:ready');
  assert.ok(ready, 'offered for undo');
  s.m.undo(s.p, t, ready.meta.run);
  assert.equal(fs.readFileSync(file, 'utf8'), 'mine');
});

test('undo: a file the run edited and a command then formatted goes back too; one the user changed meanwhile is left alone', async () => {
  for (const command of [true, false]) {
    const s = agent(); const t = s.thread(); const file = path.join(s.folder, 'a.txt'); fs.writeFileSync(file, 'mine');
    await s.m.send(s.p, t, 'go');
    await s.runs[0].use('Write', { file_path: 'a.txt', content: 'agent' }, { act: () => fs.writeFileSync(file, 'agent') });
    await until(() => s.of(t, 'file:change').length);
    if (command) await s.runs[0].use('Bash', { command: 'npm test' }, { act: () => fs.writeFileSync(file, 'agent;') });
    else fs.writeFileSync(file, 'typed by me');
    s.runs[0].end(); await s.m.whenIdle(s.p, t);
    const r = s.m.undo(s.p, t, s.of(t, 'undo:ready')[0].meta.run);
    assert.equal(fs.readFileSync(file, 'utf8'), command ? 'mine' : 'typed by me');
    assert.equal(r.skipped.length, command ? 0 : 1);
  }
});

test('undo: once entwine no longer has its copies it says so, instead of claiming it undid the run', async () => {
  const s = agent(); const t = s.thread();
  await s.m.send(s.p, t, 'go');
  await s.runs[0].use('Write', { file_path: 'a.txt', content: 'x' }, { act: () => fs.writeFileSync(path.join(s.folder, 'a.txt'), 'x') });
  s.runs[0].end(); await s.m.whenIdle(s.p, t);
  fs.rmSync(path.join(s.ws.home, 'undo'), { recursive: true });
  assert.throws(() => s.m.undo(s.p, t, s.of(t, 'undo:ready')[0].meta.run), (e) => e.status === 410 && /no longer has/.test(e.message));
  assert.equal(s.of(t, 'undo:done').length, 0);
});

test('undo: whatever a run does to files, undoing gives back the exact bytes or says why not', () => {
  let seed = 7; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f).toString('hex') : null);
  for (let round = 0; round < 60; round++) {
    const dir = tmp(); const store = new UndoStore({ dir: path.join(tmp(), 'undo') }); const run = crypto.randomUUID();
    const files = ['a.bin', 'b é.txt', 'c'].map((n) => path.join(dir, n));
    for (const f of files) if (rnd(3)) fs.writeFileSync(f, crypto.randomBytes(rnd(200)));
    const before = files.map(read); const touched = new Set(); const byUser = new Set();
    for (let i = 0; i < 8; i++) {
      const f = files[rnd(3)];
      if (rnd(4)) { store.save(run, f); fs.writeFileSync(f, crypto.randomBytes(rnd(200))); if (rnd(4)) store.seal(run, f); touched.add(f); }
    }
    store.sealAll(run);
    for (const f of files) if (!rnd(4)) { fs.writeFileSync(f, 'the user, later'); byUser.add(f); }
    const r = store.undo(run);
    files.forEach((f, i) => {
      if (byUser.has(f)) assert.equal(read(f), Buffer.from('the user, later').toString('hex'));
      else assert.equal(read(f), before[i], `round ${round}`);
      if (byUser.has(f) && touched.has(f) && !r.skipped.some((s) => s.path === f)) assert.equal(store.files(run).includes(f), false);
    });
  }
});

// ---- paths ------------------------------------------------------------------------------------

test('worktrees: a repo with very long paths still gets its agents their branches', async () => {
  const repo = tmp(); const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' }).toString().trim();
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a'), 'a'); git('add', '-A'); git('commit', '-qm', 'a');
  const deep = `${Array(9).fill('a-rather-long-folder-name').join('/')}/f.txt`;
  git('update-index', '--add', '--cacheinfo', `100644,${git('hash-object', '-w', 'a')},${deep}`); git('commit', '-qm', 'deep');
  const w = await ensureWorktree({ folder: repo, home: tmp(), projectId: 'p', threadId: 't', agent: 'claude' });
  assert.ok(fs.existsSync(path.join(w.cwd, deep)));
});

// ---- back end ---------------------------------------------------------------------------------

test('claude chat: a CLI that quits before reading a long message is an error in the thread, not a crash', async () => {
  const dir = tmp(); const quits = path.join(dir, 'quits.js'); fs.writeFileSync(quits, 'process.exit(3)');
  const p = new ClaudeCodeProvider({ bin: 'x', apiKey: 'k', cwd: dir, spawnFn: (_c, _a, o) => spawn(process.execPath, [quits], o) });
  await assert.rejects(async () => { for await (const _ of p.complete('x'.repeat(4e6), { system: 's' })); }, /exited 3/);
  await new Promise((r) => setTimeout(r, 50)); // an unheard stream error would fail this test
});

test('settings: a config saved by Notepad is read; one that is broken is kept aside, never written over', () => {
  const home = tmp(); const file = path.join(home, 'config.json');
  const make = () => new Engine({ home, keychain, providers: { claude: new MockProvider('claude'), grok: new MockProvider('grok') } });
  fs.writeFileSync(file, '\uFEFF{"maxUsd":5}');
  assert.equal(make().budget.maxUsd, 5);
  fs.writeFileSync(file, '{"maxUsd":5,,}');
  make().setSettings({ theme: 'dark' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).theme, 'dark');
  assert.equal(fs.readFileSync(`${file}.broken`, 'utf8'), '{"maxUsd":5,,}');
});

test('settings: clearing a model goes back to the default at once, and saving the default does not pin it', () => {
  const home = tmp(); const grok = new XaiProvider({ apiKey: 'xai-test', model: 'the-default' });
  const e = new Engine({ home, keychain, providers: { claude: new MockProvider('claude'), grok } });
  const saved = () => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  e.setSettings({ grokModel: 'other' }); assert.equal(grok.model, 'other'); assert.equal(saved().grokModel, 'other');
  e.setSettings({ grokModel: '' }); assert.equal(grok.model, 'the-default');
  e.setSettings({ grokModel: 'the-default' }); assert.equal(saved().grokModel, undefined);
});

test('projects: a new project is described the way the list describes it, and a list saved by Notepad is read', () => {
  const ws = new Workspace({ home: tmp() });
  const p = ws.createProject({ name: 'A', folder: tmp() });
  assert.deepEqual(p, ws.listProjects().find((x) => x.id === p.id));
  fs.writeFileSync(ws.registryFile, `\uFEFF${fs.readFileSync(ws.registryFile, 'utf8')}`);
  assert.equal(ws.listProjects().length, 2);
});

test('threads: the list follows a thread that grows', () => {
  const ws = new Workspace({ home: tmp() }); const p = ws.createProject({ name: 'A', folder: tmp() }).id;
  const { file } = ws.newWorkThread(p);
  const add = (author, text, meta) => fs.appendFileSync(file, `${JSON.stringify({ author, text, meta })}\n`);
  assert.equal(ws.listThreads(p)[0].turns, 0);
  add('user', 'first', { type: 'task' }); add('claude', 'hi', { type: 'agent:text' });
  assert.deepEqual([ws.listThreads(p)[0].title, ws.listThreads(p)[0].turns], ['first', 1]);
  add('claude', 'more', { type: 'agent:text' });
  assert.equal(ws.listThreads(p)[0].turns, 2);
});

// ---- not in the user's way --------------------------------------------------------------------

test('work: a task sent while the agent works waits its turn, and its answer is told apart from the one before', async () => {
  const s = agent(); const t = s.thread();
  await s.m.send(s.p, t, 'one');
  assert.equal((await s.m.send(s.p, t, 'two')).status, 'running');
  assert.equal(s.runs.length, 1);
  s.runs[0].end(); await until(() => s.runs.length === 2);
  assert.equal(s.runs[1].opts.prompt, 'two');
  assert.equal(s.of(t, 'agent:start').length, 1, 'the thread records which task the second run answers');
  assert.equal(s.runs[1].opts.sessionId, s.runs[0].opts.sessionId);
  await s.m.send(s.p, t, 'three');
  await s.m.stop(s.p, t);
  assert.equal(s.runs.length, 2, 'Stop also drops what waits');
});

test('work: a second thread in the same folder waits for the folder instead of being refused', async () => {
  const s = agent(); const a = s.thread(); const b = s.thread();
  await s.m.send(s.p, a, 'one');
  assert.equal((await s.m.send(s.p, b, 'two')).status, 'queued');
  assert.equal(s.runs.length, 1);
  s.runs[0].end(); await until(() => s.runs.length === 2);
  assert.equal(s.m.status(s.p, b), 'running');
  await s.m.stopAll();
});

test('chat: other threads can be opened while an answer is written; coming back shows what was written so far', async () => {
  const slow = (name) => new MockProvider(name, { delayMs: 15, reply: () => 'word '.repeat(60) }); // about a second: still going when it is looked at again
  const e = new Engine({ home: tmp(), keychain, providers: { claude: slow('claude'), grok: slow('grok') } });
  e.createProject({ name: 'p', folder: tmp() });
  const events = []; e.on('event', (type, data) => events.push([type, data]));
  e.ask('a question', 'claude');
  await until(() => e.state().live?.lanes[0].text);
  const asked = e.state().thread;
  const there = e.openThread('p', null);
  assert.deepEqual([there.project, there.busy, there.live, there.busyIn], ['p', true, null, { project: 'chats', thread: asked }]);
  assert.throws(() => e.ask('another'), (err) => err.status === 409 && /another thread/.test(err.message));
  const mark = events.length; await new Promise((r) => setTimeout(r, 40));
  assert.equal(events.slice(mark).some(([type]) => type === 'lane:delta' || type === 'append'), false, 'the other thread\'s words stay out of this one');
  const back = e.openThread('chats', asked);
  assert.ok(back.live.lanes[0].text);
  await until(() => !e.busy);
  assert.deepEqual(e.transcript.events.map((x) => x.author), ['user', 'claude']);
});

test('chat: Stop reaches an answer that is being written in another thread', async () => {
  const e = new Engine({ home: tmp(), keychain, providers: { claude: new MockProvider('claude', { delayMs: 20 }), grok: new MockProvider('grok') } });
  e.ask('a question', 'claude'); await until(() => e.state().live);
  const asked = e.state().thread; e.openThread('chats', null);
  assert.equal(e.abort(), true);
  await until(() => !e.busy);
  assert.equal(e.openThread('chats', asked).events.at(-1).meta.aborted, true);
});

test('grok: a multi-line edit works in a file with Windows line endings, and keeps them', async () => {
  const cwd = tmp(); const file = path.join(cwd, 'a.txt'); fs.writeFileSync(file, 'one\r\ntwo\r\nthree\r\n');
  const r = await runFileTool(cwd, 'Edit', { file_path: 'a.txt', old_string: 'one\ntwo', new_string: 'one\nand a half\ntwo' });
  assert.equal(r.isError, false, r.text);
  assert.equal(fs.readFileSync(file, 'utf8'), 'one\r\nand a half\r\ntwo\r\nthree\r\n');
});

test('grok: a file that is not UTF-8 is refused, not damaged', async () => {
  const cwd = tmp(); const file = path.join(cwd, 'a.txt'); const bytes = Buffer.from('caf\xe9 = 1\n', 'latin1'); fs.writeFileSync(file, bytes);
  const r = await runFileTool(cwd, 'Edit', { file_path: 'a.txt', old_string: '= 1', new_string: '= 2' });
  assert.equal(r.isError, true); assert.match(r.text, /not UTF-8/);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('grok: new lines added to a file with Windows line endings get the same endings', async () => {
  const cwd = tmp(); const file = path.join(cwd, 'a.txt'); fs.writeFileSync(file, 'one\r\ntwo\r\n');
  await runFileTool(cwd, 'Edit', { file_path: 'a.txt', old_string: 'one', new_string: 'one\nand a half' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'one\r\nand a half\r\ntwo\r\n');
});

test('undo: a record that can\'t be written doesn\'t end the run it is about', () => {
  const dir = path.join(tmp(), 'undo'); const store = new UndoStore({ dir }); const run = crypto.randomUUID();
  const file = path.join(tmp(), 'a.txt'); fs.writeFileSync(file, 'old');
  store.save(run, file);
  fs.writeFileSync(path.join(dir, run, 'files.json'), 'not json');
  assert.doesNotThrow(() => store.seal(run, file));
});

test('two terminal runs started in the same second get a transcript each', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-same-'));
  const files = new Set();
  for (let i = 0; i < 3; i++) { const f = Transcript.defaultFile(dir); files.add(f); fs.writeFileSync(f, ''); }
  assert.equal(files.size, 3);
});
