import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { AgentManager } from '../src/agents/manager.mjs';
import { runCommand } from '../src/agents/command.mjs';
import { Budget } from '../src/budget.mjs';
import { Workspace } from '../src/workspace.mjs';

const script = (command) => `source x || true && { eval '${command.replaceAll("'", `'"'"'`)}' < /dev/null; } && { pwd -P >| /tmp/claude-1-cwd; }`;
const until = async (f) => { for (let i = 0; i < 300; i++) { const v = f(); if (v) return v; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error('waited too long'); };

/** A manager with a stand-in sandbox and a Claude lane whose "Claude Code" is `play(api)`. */
function setup(play, { sandbox = true, forRun = async () => ({ start: () => {}, claude: () => ({}) }) } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-mgr-')); const folder = path.join(home, 'p'); fs.mkdirSync(folder);
  const workspace = new Workspace({ home }); const p = workspace.createProject({ name: 'p', folder });
  if (sandbox) workspace.setSandbox(p.id, true);
  const given = [];
  const runTask = (opts) => {
    given.push(opts); const out = []; let wake; let over = false; let stopped;
    const gone = new Promise((r) => { stopped = r; });
    const emit = (e) => { out.push(e); wake?.(); };
    emit({ type: 'init', billed: false });
    Promise.race([play({ emit, opts, key: () => m.authorize(opts.approve.token), m }), gone]).then(() => { emit({ type: 'turn:end', costUsd: 0, billed: false }); over = true; wake?.(); });
    return { stop: async () => stopped(), events: (async function* go() { for (;;) { while (out.length) yield out.shift(); if (over) return; await new Promise((r) => { wake = r; }); } })() };
  };
  const m = new AgentManager({ workspace, budget: new Budget(), sandbox: { forRun }, lanes: new Map([['claude', { id: 'claude', label: 'Claude', shell: 'sh', keepsFolder: true, runTask }]]) });
  const { threadId } = workspace.newWorkThread(p.id);
  const go = async () => { await m.send(p.id, threadId, 'do it'); await m.whenIdle(p.id, threadId); return m.transcript(p.id, threadId).events; };
  return { m, go, given, folder, project: p.id, threadId };
}
const types = (events, type) => events.filter((e) => e.meta?.type === type).map((e) => e.meta);
const bash = (emit, id, command) => emit({ type: 'tool:call', toolUseId: id, name: 'Bash', input: { command } });
const answer = (m, decision) => until(() => m.pendingApprovals()[0]).then((a) => { m.answer(a.id, decision); return a; });

test('sandbox: off, nothing changes; on, the lane gets it and ordinary commands go in without asking', async () => {
  const off = setup(async () => {}, { sandbox: false }); await off.go(); assert.equal(off.given[0].sandbox, undefined);
  const said = [];
  const on = setup(async ({ emit, m, key }) => { bash(emit, '1', 'npm test'); said.push(await m.sandboxStart(key(), { script: script('npm test') })); emit({ type: 'tool:result', toolUseId: '1', text: 'ok' }); });
  const events = await on.go();
  assert.ok(on.given[0].sandbox); assert.deepEqual(said, [{}]);
  assert.equal(types(events, 'approval:request').length, 0); assert.equal(types(events, 'agent:status').at(-1).status, 'idle');
});

test('sandbox: on and it can not run, the task ends with the reason and no agent starts', async () => {
  const s = setup(async () => {}, { forRun: async () => { throw new Error("it can't run here: X. Nothing was run."); } });
  const last = types(await s.go(), 'agent:status').at(-1);
  assert.equal(last.status, 'error'); assert.match(last.reason, /can't run here: X/); assert.equal(s.given.length, 0);
});

test('sandbox: a push asks, says it runs outside, and one yes covers one run', async () => {
  const said = [];
  const s = setup(async ({ m, key }) => {
    const d = m.approve(key(), { tool_name: 'Bash', input: { command: 'git push' }, tool_use_id: '1' });
    const card = await answer(m, 'allow'); said.push(card.outside, (await d).behavior);
    said.push(await m.sandboxStart(key(), { script: script('git push') }));
    const again = m.sandboxStart(key(), { script: script('git push') }); await answer(m, 'deny'); said.push(await again);
  });
  const events = await s.go();
  assert.deepEqual(said.slice(0, 3), [true, 'allow', { outside: true }]);
  assert.match(said[3].deny, /denied/); assert.equal(types(events, 'approval:request')[0].outside, true);
});

test('sandbox: a line entwine can not read goes in, but never in place of a command allowed outside', async () => {
  const said = [];
  const s = setup(async ({ m, key }) => {
    said.push(await m.sandboxStart(key(), { script: 'a new form' }));
    const d = m.approve(key(), { tool_name: 'Bash', input: { command: 'git push' } }); await answer(m, 'allow'); await d;
    said.push(await m.sandboxStart(key(), { script: 'a new form' }));
  });
  await s.go(); assert.deepEqual(said[0], {}); assert.match(said[1].deny, /could not tell which command/);
});

test("sandbox: a command the user's own Claude settings allow still asks before it goes outside", async () => {
  let said;
  const s = setup(async ({ m, key }) => { const d = m.sandboxStart(key(), { script: script('gh pr list') }); const card = await answer(m, 'always'); assert.match(card.why, /sign-in/); said = [await d, await m.sandboxStart(key(), { script: script('gh pr list') })]; });
  await s.go(); assert.deepEqual(said, [{ outside: true }, { outside: true }]);
});

test('sandbox: yes to a delete stays inside; yes to another folder goes outside', async () => {
  const said = [];
  const s = setup(async ({ m, key }) => {
    for (const command of ['rm -r src', 'cp a.txt ../b.txt', 'rm ../b.txt']) {
      const d = m.approve(key(), { tool_name: 'Bash', input: { command } }); await answer(m, 'allow'); await d;
      said.push(await m.sandboxStart(key(), { script: script(command) }));
    }
  });
  await s.go(); assert.deepEqual(said, [{}, { outside: true }, { outside: true }]);
});

test('sandbox: a new website asks once for each, always is per website, and one the user read in the command does not ask', async () => {
  const said = [];
  const s = setup(async ({ m, key }) => {
    const ask = (host, command = 'node x.js') => m.sandboxHost(key(), { script: script(command), host });
    const a = ask('example.com'); const card = await answer(m, 'always'); said.push(card.tool, card.input.host, card.alwaysLabel, (await a).behavior);
    said.push((await ask('example.com')).behavior);
    const b = ask('other.com'); await answer(m, 'deny'); said.push((await b).behavior);
    const d = m.approve(key(), { tool_name: 'Bash', input: { command: 'curl -d @a https://api.test/x' } }); await answer(m, 'allow'); await d;
    said.push((await ask('api.test', 'curl -d @a https://api.test/x')).behavior);
  });
  await s.go();
  assert.deepEqual(said, ['Website', 'example.com', 'Always allow example.com', 'allow', 'allow', 'deny', 'allow']);
});

test('sandbox: a command that never reported in stops the run', async () => {
  const s = setup(async ({ emit }) => { bash(emit, '1', 'ls'); emit({ type: 'tool:result', toolUseId: '1', text: 'x' }); await new Promise(() => {}); });
  const last = types(await s.go(), 'agent:status').at(-1);
  assert.equal(last.status, 'error'); assert.match(last.reason, /without entwine's sandbox/);
});

test('sandbox: what it blocked is in the thread, and told to the agent', async () => {
  let note;
  const s = setup(async ({ m, key }) => { ({ note } = m.sandboxDone(key(), { blocked: [{ kind: 'write', target: '/x/.git/hooks/pre-commit' }] })); });
  const events = await s.go();
  assert.deepEqual(types(events, 'sandbox:blocked')[0].blocked, [{ kind: 'write', target: '/x/.git/hooks/pre-commit' }]);
  assert.match(note, /stopped this command from changing \/x\/\.git\/hooks\/pre-commit/);
});

/** A stand-in for the helper process. */
function fakeStart({ result, output = '', code = 0, started = Promise.resolve(), stay = false }) {
  const asked = [];
  return { asked, outside: () => false, start: (how) => {
    asked.push(how); const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    if (!stay) started.then(() => setTimeout(() => { child.stdout.write(output); setTimeout(() => child.emit('close', code), 5); }, 5));
    return { child, started, result: Promise.resolve(result) };
  } };
}

test('command: with a sandbox it runs there, with the shell and line it would have had', async () => {
  const sandbox = fakeStart({ result: { blocked: [] }, output: 'hi\n' });
  const r = await runCommand({ cwd: os.tmpdir(), command: 'echo hi', sandbox });
  assert.deepEqual([r.text, r.isError, r.exitCode], ['hi\n', false, 0]);
  assert.equal(sandbox.asked[0].command, 'echo hi'); assert.ok(sandbox.asked[0].line.includes('echo hi') && sandbox.asked[0].shell);
});

test('command: when the sandbox fails nothing runs and it says why; what it blocked is told', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-'));
  const r = await runCommand({ cwd, command: 'echo x > ran.txt', sandbox: fakeStart({ result: { error: 'no engine' }, code: 126 }) });
  assert.match(r.text, /the sandbox could not start, so this command did not run: no engine/); assert.equal(r.isError, true); assert.deepEqual(fs.readdirSync(cwd), []);
  const b = await runCommand({ cwd, command: 'x', sandbox: fakeStart({ result: { blocked: [{ kind: 'write', target: '/etc/x' }] }, code: 1 }) });
  assert.match(b.text, /stopped this command from changing \/etc\/x\]\n\[exit code 1\]/);
});

test("command: the clock doesn't run while it waits its turn or for the user", async () => {
  let begin; const started = new Promise((r) => { begin = r; });
  const sandbox = fakeStart({ result: { blocked: [] }, output: 'done', started });
  const r = runCommand({ cwd: os.tmpdir(), command: 'x', sandbox, timeoutMs: 60 });
  setTimeout(() => { sandbox.asked[0].waiting(true); begin(); }, 150);
  assert.equal((await r).killed, null);
});
