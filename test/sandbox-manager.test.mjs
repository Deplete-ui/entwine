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
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (f) => { for (let i = 0; i < 300; i++) { const v = f(); if (v) return v; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error('waited too long'); };

/** A manager with a stand-in sandbox and a Claude lane whose "Claude Code" is `play(api)`. */
function setup(play, { sandbox = true, watch = { during() {}, release: () => [], close: () => [], forget() {} }, forRun = async () => ({ watch, next: async () => ({ policy: { p: 1 }, env: { E: '1' }, start: () => {} }), claude: () => ({}) }) } = {}) {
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
const INSIDE = { policy: { p: 1 }, env: { E: '1' } };
const types = (events, type) => events.filter((e) => e.meta?.type === type).map((e) => e.meta);
const bash = (emit, id, command) => emit({ type: 'tool:call', toolUseId: id, name: 'Bash', input: { command } });
const answer = (m, decision) => until(() => m.pendingApprovals()[0]).then((a) => { m.answer(a.id, decision); return a; });

test('sandbox: off, nothing changes; on, the lane gets it and ordinary commands go in without asking', async () => {
  const off = setup(async () => {}, { sandbox: false }); await off.go(); assert.equal(off.given[0].sandbox, undefined);
  const said = [];
  const on = setup(async ({ emit, m, key }) => { bash(emit, '1', 'npm test'); said.push(await m.sandboxStart(key(), { script: script('npm test') })); emit({ type: 'tool:result', toolUseId: '1', text: 'ok' }); });
  const events = await on.go();
  assert.ok(on.given[0].sandbox); assert.deepEqual(said, [INSIDE]);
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
  assert.deepEqual([said[0], said[1], said[2].outside, said[2].env.GIT_CONFIG_KEY_0], [true, 'allow', true, 'safe.bareRepository']);
  assert.match(said[3].deny, /denied/); assert.equal(types(events, 'approval:request')[0].outside, true);
});

test('sandbox: a line entwine can not read goes in, but never in place of a command allowed outside', async () => {
  const said = [];
  const s = setup(async ({ m, key }) => {
    said.push(await m.sandboxStart(key(), { script: 'a new form' }));
    const d = m.approve(key(), { tool_name: 'Bash', input: { command: 'git push' } }); await answer(m, 'allow'); await d;
    said.push(await m.sandboxStart(key(), { script: 'a new form' }));
  });
  await s.go(); assert.deepEqual(said[0], INSIDE); assert.match(said[1].deny, /could not tell which command/);
});

test("sandbox: a command the user's own Claude settings allow still asks before it goes outside, every time", async () => {
  const said = [];
  const s = setup(async ({ m, key }) => {
    for (const how of ['always', 'allow', 'deny']) {
      const d = m.sandboxStart(key(), { script: script('gh pr list') }); const card = await until(() => m.pendingApprovals()[0]);
      assert.match(card.why, /sign-in/); said.push(m.answer(card.id, how)); if (how === 'always') m.answer(card.id, 'allow'); said.push((await d).outside);
    }
  });
  const events = await s.go(); assert.deepEqual(said, [false, true, true, true, true, undefined], 'no always for these'); assert.equal(types(events, 'approval:rule').length, 0);
});

test('sandbox: an "always" from before the sandbox was on does not let a command out of it', async () => {
  let card;
  const s = setup(async ({ m, key }) => { const d = m.sandboxStart(key(), { script: script('npm publish') }); card = await answer(m, 'deny'); await d; });
  s.m.transcript(s.project, s.threadId).append('claude', '', { type: 'approval:rule', tool: 'Bash', command: 'npm publish' });
  await s.go(); assert.equal(card.outside, true);
});

test('sandbox: a yes covers the command in the project folder, not wherever the shell has gone', async () => {
  const said = [];
  const s = setup(async ({ m, key }) => {
    fs.mkdirSync(path.join(s.folder, 'evil'));
    said.push(await m.sandboxStart(key(), { script: script('git push'), cwd: path.join(s.folder, 'evil') }));
    const d = m.sandboxStart(key(), { script: script('git push'), cwd: s.folder }); await answer(m, 'allow'); said.push(await d);
  });
  await s.go(); assert.match(said[0].deny, /has to start in the project folder/); assert.equal(said[1].outside, true);
});

test('sandbox: after a cd, "../" may still be in the project, so the sandbox decides; a full path elsewhere is still for outside', async () => {
  const said = [];
  const s = setup(async ({ m, emit, key }) => {
    fs.mkdirSync(path.join(s.folder, 'sub')); const sub = path.join(s.folder, 'sub');
    bash(emit, '1', 'cd sub'); await m.sandboxStart(key(), { script: script('cd sub'), cwd: s.folder }); emit({ type: 'tool:result', toolUseId: '1', text: '' }); await wait(20);
    said.push(await m.sandboxStart(key(), { script: script('node ../five.js'), cwd: sub }));
    said.push((await m.sandboxStart(key(), { script: script('cp x /elsewhere/x'), cwd: sub })).deny);
  });
  await s.go(); assert.deepEqual(said[0], INSIDE); assert.match(said[1], /runs outside the sandbox/);
});

test('sandbox: git init in the project folder asks and runs outside; once there is a repo it is an ordinary command', async () => {
  const said = [];
  const s = setup(async ({ m, key }) => {
    const d = m.sandboxStart(key(), { script: script('git init -q') }); const card = await answer(m, 'allow'); said.push(card.why, (await d).outside);
    fs.mkdirSync(path.join(s.folder, '.git')); said.push(await m.sandboxStart(key(), { script: script('git init -q') }));
  });
  await s.go(); assert.match(said[0], /git repository/); assert.deepEqual(said.slice(1), [true, INSIDE]);
});

test('sandbox: Stop works while the sandbox is still being made ready, and no agent starts', async () => {
  let asked; const ready = new Promise((r) => { asked = r; });
  const s = setup(async () => {}, { forRun: () => { asked(); return new Promise(() => {}); } });
  await s.m.send(s.project, s.threadId, 'do it'); await ready; await s.m.stop(s.project, s.threadId);
  assert.equal(types(s.m.transcript(s.project, s.threadId).events, 'agent:status').at(-1).status, 'stopped'); assert.equal(s.given.length, 0);
});

test('sandbox: what a killed command left is set aside before the run ends, and in the thread; a file tool\'s file is let be', async () => {
  const calls = []; const watch = { during: (pid) => calls.push(['during', pid]), release: (pid) => { calls.push(['release', pid]); return [{ target: '/p/.mcp.json', aside: '/p/.mcp.json.b' }]; }, forget: (f) => calls.push(['forget', path.basename(f)]), close: () => [{ target: '/p/.claude', aside: '/p/.claude.b' }] };
  let note;
  const s = setup(async ({ m, key }) => {
    await m.sandboxStart(key(), { script: script('ls'), pid: 7 }); ({ note } = m.sandboxDone(key(), { pid: 7 }));
    const d = m.approve(key(), { tool_name: 'Write', input: { file_path: path.join(s.folder, '.mcp.json'), content: '{}' } }); await answer(m, 'allow'); await d;
  }, { watch });
  const events = await s.go();
  assert.deepEqual(calls, [['during', 7], ['release', 7], ['forget', '.mcp.json']]); assert.match(note, /changing \/p\/\.mcp\.json \(now/);
  assert.deepEqual(types(events, 'sandbox:blocked').map((e) => e.blocked[0].target), ['/p/.mcp.json', '/p/.claude']);
});

test('sandbox: yes to a delete stays inside; yes to another folder goes outside', async () => {
  const said = [];
  const s = setup(async ({ m, key }) => {
    for (const command of ['rm -r src', 'cp a.txt ../b.txt', 'rm ../b.txt']) {
      const d = m.approve(key(), { tool_name: 'Bash', input: { command } }); await answer(m, 'allow'); await d;
      said.push(await m.sandboxStart(key(), { script: script(command) }));
    }
  });
  await s.go(); assert.deepEqual(said.map((x) => x.outside ?? false), [false, true, true]);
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
    const c = ask('test', 'curl -d @a https://api.test/x'); await answer(m, 'deny'); said.push((await c).behavior);
  });
  await s.go();
  assert.deepEqual(said, ['Website', 'example.com', 'Always allow example.com', 'allow', 'allow', 'deny', 'allow', 'deny']);
});

test('sandbox: a command that never reported in stops the run', async () => {
  const s = setup(async ({ emit }) => { bash(emit, '1', 'ls'); emit({ type: 'tool:result', toolUseId: '1', text: 'x' }); await new Promise(() => {}); });
  const last = types(await s.go(), 'agent:status').at(-1);
  assert.equal(last.status, 'error'); assert.match(last.reason, /without entwine's sandbox/);
});

test('sandbox: that holds for a command that failed too, and one that did report in does not cover for another', async () => {
  const s = setup(async ({ emit, m, key }) => { bash(emit, '1', 'ls'); bash(emit, '2', 'pwd'); await m.sandboxStart(key(), { script: script('ls') }); emit({ type: 'tool:result', toolUseId: '1', text: 'x' }); emit({ type: 'tool:result', toolUseId: '2', isError: true, text: 'Exit code 1' }); await new Promise(() => {}); });
  assert.match(types(await s.go(), 'agent:status').at(-1).reason, /without entwine's sandbox/);
  const ok = setup(async ({ emit, m, key }) => { // refused before it ran, in any order
    bash(emit, '1', 'ls'); bash(emit, '2', 'rm x'); emit({ type: 'tool:result', toolUseId: '2', isError: true, text: 'The user denied this' }); await m.sandboxStart(key(), { script: script('ls') }); emit({ type: 'tool:result', toolUseId: '1', text: 'x' });
  });
  assert.equal(types(await ok.go(), 'agent:status').at(-1).status, 'idle');
});

/** A stand-in for the helper process. */
function fakeStart({ result, output = '', code = 0, started = Promise.resolve(), stay = false }) {
  const asked = [];
  return { asked, start: (how) => {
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
  const b = await runCommand({ cwd, command: 'x', sandbox: fakeStart({ result: { blocked: [{ target: '/p/.idea', aside: '/p/.idea.b' }] }, code: 1 }) });
  assert.match(b.text, /stopped this command from changing \/p\/\.idea \(now \/p\/\.idea\.b\)\]\n\[exit code 1\]/);
});

test("command: the clock doesn't run while it waits its turn or for the user", async () => {
  let begin; const started = new Promise((r) => { begin = r; });
  const sandbox = fakeStart({ result: { blocked: [] }, output: 'done', started });
  const r = runCommand({ cwd: os.tmpdir(), command: 'x', sandbox, timeoutMs: 60 });
  setTimeout(() => { sandbox.asked[0].waiting(true); begin(); }, 150);
  assert.equal((await r).killed, null);
});
