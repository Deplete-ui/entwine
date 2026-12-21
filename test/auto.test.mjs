// Auto, undo, whole drives, the cap and pauses, as the agent manager runs them: a scripted agent
// makes real edits in a real folder and asks through the same door as the lanes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentManager } from '../src/agents/manager.mjs';
import { Budget } from '../src/budget.mjs';
import { Engine } from '../src/engine.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { startServer } from '../src/server.mjs';
import { Workspace } from '../src/workspace.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-auto-'));

/** `script(use, opts)`: `use(name, input)` asks, edits for real when allowed, and reports like a lane. */
function lane(script, over = {}) {
  const seen = { opts: [], stops: 0 };
  const runTask = (opts) => {
    seen.opts.push(opts);
    const q = []; let wake = () => {}; let stopped = false; let id = 0;
    const put = (e) => { q.push(e); wake(); };
    const use = async (name, input) => {
      if (stopped) return null;
      const toolUseId = `t${++id}`;
      put({ type: 'tool:call', toolUseId, name, input });
      const d = await opts.ask(name, input, toolUseId);
      if (d.behavior === 'allow' && name === 'Write') fs.writeFileSync(path.resolve(opts.cwd, input.file_path), input.content);
      put({ type: 'tool:result', toolUseId, isError: d.behavior !== 'allow', text: d.behavior });
      await new Promise((r) => setTimeout(r, 2));
      return d;
    };
    put({ type: 'init', billed: true });
    (async () => { await script(use, opts); put({ type: 'turn:end', costUsd: 0, billed: true, numTurns: 1 }); put({ type: 'exit', code: 0, stderr: '' }); })();
    async function* events() { for (;;) { while (!q.length) await new Promise((r) => { wake = r; }); const e = q.shift(); yield e; if (e.type === 'exit') return; } }
    return { events: events(), stop: async () => { seen.stops++; stopped = true; } };
  };
  return { seen, entry: { id: 'claude', label: 'Claude', shell: 'sh', keepsFolder: true, capsAtStart: true, available: () => null, runTask, ...over } };
}

function setup(script, { maxUsd = Infinity, folder = tmp(), auto = true } = {}) {
  const ws = new Workspace({ home: tmp() });
  const p = ws.createProject({ name: 'App', folder }).id;
  if (!auto) ws.setAuto(p, false);
  const l = lane(script);
  const budget = new Budget({ maxUsd });
  const m = new AgentManager({ workspace: ws, budget, lanes: new Map([['claude', l.entry]]), approveUrl: 'http://127.0.0.1:1/x' });
  const thread = ws.newWorkThread(p).threadId;
  const of = (type) => m.transcript(p, thread).events.filter((e) => e.meta?.type === type);
  const run = async (text = 'go') => { await m.send(p, thread, text); await m.whenIdle(p, thread); };
  return { ws, p, m, thread, folder, of, run, budget, seen: l.seen };
}
const until = async (fn) => { for (let i = 0; i < 300; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 5)); } throw new Error('timed out'); };

test('auto is on for a new project: edits and ordinary commands run without a card, and a delete asks and says why', async () => {
  const s = setup(async (use) => { await use('Write', { file_path: 'a.txt', content: 'new' }); await use('Bash', { command: 'ls' }); await use('Bash', { command: 'git clean -fd' }); });
  assert.equal(s.ws.listProjects().find((x) => x.id === s.p).auto, true);
  await s.m.send(s.p, s.thread, 'go');
  const [card] = await until(() => s.m.pendingApprovals().length && s.m.pendingApprovals());
  assert.equal(card.input.command, 'git clean -fd');
  assert.match(card.why, /delete/);
  assert.equal(fs.readFileSync(path.join(s.folder, 'a.txt'), 'utf8'), 'new');
  s.m.answer(card.id, 'deny');
  await s.m.whenIdle(s.p, s.thread);
  assert.equal(s.of('approval:auto').length, 2);
  assert.equal(s.of('approval:request').length, 1);
});

test('auto off: an edit asks, and an edit the user allowed can be undone too', async () => {
  const s = setup(async (use) => { await use('Write', { file_path: 'a.txt', content: 'new' }); }, { auto: false });
  fs.writeFileSync(path.join(s.folder, 'a.txt'), 'old');
  await s.m.send(s.p, s.thread, 'go');
  const [card] = await until(() => s.m.pendingApprovals().length && s.m.pendingApprovals());
  assert.equal(card.why, undefined);
  s.m.answer(card.id, 'allow');
  await s.m.whenIdle(s.p, s.thread);
  s.m.undo(s.p, s.thread, s.of('undo:ready')[0].meta.run);
  assert.equal(fs.readFileSync(path.join(s.folder, 'a.txt'), 'utf8'), 'old');
});

test('undo: puts a run\'s files back once, is refused while an agent works there, and the agent is told next time', async () => {
  let hold = null;
  const s = setup(async (use) => { if (hold) { await hold; return; } await use('Write', { file_path: 'a.txt', content: 'agent' }); await use('Write', { file_path: 'b.txt', content: 'made' }); });
  fs.writeFileSync(path.join(s.folder, 'a.txt'), 'mine');
  await s.run();
  const { run, files } = s.of('undo:ready')[0].meta;
  assert.equal(files.length, 2);
  let release; hold = new Promise((r) => { release = r; });
  await s.m.send(s.p, s.thread, 'wait');
  assert.throws(() => s.m.undo(s.p, s.thread, run), (e) => e.status === 409);
  release(); await s.m.whenIdle(s.p, s.thread);
  const r = s.m.undo(s.p, s.thread, run);
  assert.deepEqual([r.restored.length, r.removed.length, r.skipped.length], [1, 1, 0]);
  assert.equal(fs.readFileSync(path.join(s.folder, 'a.txt'), 'utf8'), 'mine');
  assert.equal(fs.existsSync(path.join(s.folder, 'b.txt')), false);
  assert.throws(() => s.m.undo(s.p, s.thread, run), (e) => e.status === 409, 'only once');
  assert.throws(() => s.m.undo(s.p, s.thread, '../../x'), (e) => e.status === 404);
  await s.run('next');
  assert.match(s.seen.opts.at(-1).prompt, /the user undid your earlier changes to .*a\.txt/);
  assert.match(s.seen.opts.at(-1).prompt, /next$/);
  await s.run('after');
  assert.equal(s.seen.opts.at(-1).prompt, 'after', 'told once');
});

test('the edit hook keeps a copy even when Claude\'s own settings allow the edit, so it can still be undone', async () => {
  const s = setup(async (use, opts) => {
    const key = s.m.authorize(opts.approve.token); const file = path.join(opts.cwd, 'a.txt');
    assert.deepEqual(s.m.beforeEdit(key, { input: { file_path: file, notebook_path: '' } }), { behavior: 'allow' });
  });
  fs.writeFileSync(path.join(s.folder, 'a.txt'), 'old');
  await s.run();
  assert.equal(s.of('undo:ready').length, 0, 'nothing changed, so nothing to undo');
  assert.equal(s.m.beforeEdit('gone', {}).behavior, 'deny');
});

test('the edit hook sends an edit Claude\'s own settings would allow back to the user when entwine would ask about it', async () => {
  for (const auto of [true, false]) {
    const got = [];
    const s = setup(async (use, opts) => {
      const key = s.m.authorize(opts.approve.token);
      for (const f of [path.join(opts.cwd, 'a.txt'), path.join(opts.cwd, '.git', 'hooks', 'x'), path.join(opts.cwd, '..', 'x')]) got.push(s.m.beforeEdit(key, { input: { file_path: f } }).behavior);
    }, { auto });
    await s.run();
    assert.deepEqual(got, auto ? ['allow', 'ask', 'ask'] : ['ask', 'ask', 'ask']);
  }
});

test('a whole drive: edits are refused with how to fix it, by the hook too; every command asks; reads run', async () => {
  const root = path.parse(os.tmpdir()).root; const got = [];
  const s = setup(async (use, opts) => {
    got.push(s.m.beforeEdit(s.m.authorize(opts.approve.token), { input: { file_path: path.join(root, 'x.txt') } }));
    got.push(await opts.ask('Edit', { file_path: path.join(root, 'entwine-never.txt') }));
    got.push(await opts.ask('Read', { file_path: path.join(root, 'a.txt') }));
    got.push(await opts.ask('Bash', { command: 'ls' }));
  }, { folder: root });
  await s.m.send(s.p, s.thread, 'go');
  const [card] = await until(() => s.m.pendingApprovals().length && s.m.pendingApprovals());
  assert.match(card.why, /whole drive/);
  s.m.answer(card.id, 'deny');
  await s.m.whenIdle(s.p, s.thread);
  assert.deepEqual(got.map((d) => d.behavior), ['deny', 'deny', 'allow', 'deny']);
  assert.match(got[1].message, /pick a folder/);
});

test('the same call over and over pauses the run with a Continue that carries on, not the task again', async () => {
  const s = setup(async (use) => { for (let i = 0; i < 10; i++) await use('Bash', { command: 'npm test' }); });
  await s.run('fix it');
  const st = s.of('agent:status').at(-1).meta;
  assert.deepEqual([st.status, st.kind], ['paused', 'check']);
  assert.match(st.reason, /same Bash call 4 times/);
  assert.match(st.task, /where you stopped/);
  assert.equal(s.seen.stops, 1);
  assert.ok(s.of('tool:call').length < 8, 'it stopped early');
  assert.equal(s.m.activity()[0].kind, 'check');
});

test('a lane that takes its limit at the start gets what is left of the cap; no cap, or run anyway, gives none', async () => {
  const s = setup(async () => {}, { maxUsd: 2 });
  s.budget.record('claude', { costUsd: 0.5, billed: true });
  await s.run();
  assert.equal(s.seen.opts[0].budget.maxUsd, 1.5);
  await s.m.send(s.p, s.thread, 'x', { overCapOnce: true }); await s.m.whenIdle(s.p, s.thread);
  assert.equal(s.seen.opts[1].budget.maxUsd, null);
  const free = setup(async () => {}); await free.run();
  assert.equal(free.seen.opts[0].budget.maxUsd, null);
});

test('server: the Auto switch, undo and file routes need the token; the hook answers at once with a run\'s own token', async (t) => {
  let done; const held = new Promise((r) => { done = r; });
  const l = lane(async () => { await held; });
  const e = new Engine({ home: tmp(), providers: { claude: new MockProvider('claude'), grok: new MockProvider('grok') }, lanes: new Map([['claude', l.entry]]) });
  const srv = await startServer({ engine: e });
  t.after(() => { done(); return srv.close(); });
  const folder = tmp(); fs.writeFileSync(path.join(folder, 'app.js'), '1'); fs.writeFileSync(path.join(folder, '.env'), 'X=1');
  e.createProject({ name: 'Site', folder });
  const call = async (p, body, token = srv.token) => { const r = await fetch(srv.origin + p, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  for (const p of ['/api/project/auto', '/api/work/undo']) assert.equal((await call(p, {}, 'bad')).status, 401);
  assert.equal((await call('/api/files?project=site&q=', null, 'bad')).status, 401);
  assert.deepEqual((await call('/api/files?project=site&q=')).body, { files: ['app.js'] }, 'secret files are not offered');
  assert.equal((await call('/api/project/auto', { project: 'site', on: 'yes' })).status, 400);
  assert.deepEqual((await call('/api/project/auto', { project: 'site', on: false })).body, { id: 'site', auto: false });
  assert.equal(e.projects().find((p) => p.id === 'site').auto, false);
  const { thread } = e.newWorkThread('site');
  assert.equal((await call('/api/work/undo', { project: 'site', thread, run: 'x' })).status, 404);
  await e.work('go');
  const { token } = (await until(() => l.seen.opts[0])).approve;
  e.setProjectAuto({ project: 'site', on: true });
  const hook = { hook: 'before_edit', input: { file_path: path.join(folder, 'app.js') } };
  assert.equal((await call('/agent/approve', hook)).status, 401, 'not with the page\'s token');
  assert.deepEqual((await call('/agent/approve', hook, token)).body, { behavior: 'allow' });
});

test('keychain: a usable backend is asked for once, since the page needs it on every thread change; a missing one is asked again', async () => {
  const { Keychain } = await import('../src/keychain.mjs');
  let calls = 0; let missing = true;
  const k = new Keychain({ platform: 'win32', run: () => { calls++; return missing ? { error: { code: 'ENOENT' } } : { status: 0 }; } });
  assert.match(k.unavailable(), /not found/);
  missing = false; // installed meanwhile
  assert.equal(k.unavailable(), null);
  assert.equal(k.unavailable(), null);
  assert.equal(calls, 2);
});

test('cards: Auto, undo and pauses say what they do, show project paths, and escape what came from an agent', async () => {
  const { autoHtml, whyHtml, undoHtml, undoneHtml, pausedHtml } = await import('../ui/cards.js');
  assert.match(autoHtml({ auto: true }), /aria-pressed="true".*Auto: on/);
  assert.match(autoHtml({ auto: false }), /Every edit and command asks/);
  assert.match(autoHtml({ auto: true, wholeDrive: true }), /whole drive/);
  assert.match(autoHtml({ auto: true }), /class="autowarn"[^]*Not a sandbox[^]*Undo covers edits, not commands/);
  assert.doesNotMatch(autoHtml({ auto: false }), /autowarn/);
  assert.match(autoHtml({ auto: true, wholeDrive: true }), /autowarn/); // edits are refused there, but commands still run
  assert.equal(whyHtml(null), '');
  const ready = { author: 'claude', meta: { run: '"><b>', files: ['a'] } };
  assert.match(undoHtml(ready), /changed 1 file<[^]*Undo these changes/);
  assert.doesNotMatch(undoHtml(ready), /"><b>/);
  assert.doesNotMatch(undoHtml(ready, { done: true }), /<button/);
  const done = undoneHtml({ meta: { agent: 'grok', restored: ['C:\\p\\src\\a.js'], removed: ['D:\\else\\b.js'], skipped: [{ path: 'C:\\p\\<i>', why: 'it changed since' }] } }, { folder: 'C:\\p' });
  assert.match(done, /Put back: <code>src\\a\.js<\/code>/);
  assert.match(done, /<code>D:\\else\\b\.js<\/code>/);
  assert.match(done, /<code>&lt;i(>|&gt;)<\/code>, it changed since/);
  assert.match(pausedHtml({ kind: 'check', reason: 'same call', task: 'go on' }), /id="resumeRun" data-task="go on"/);
  assert.match(pausedHtml({ reason: 'cap', task: 't', to: ['grok'] }), /id="runOnce" data-task="t" data-to="grok"/);
});
