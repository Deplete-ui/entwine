import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Approvals } from '../src/agents/approvals.mjs';

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'agents', 'approve-mcp.mjs');

// ---- Approvals --------------------------------------------------------------------------------

test('approvals: a request stays pending until answered, then resolves with allow and the original input', async () => {
  const a = new Approvals();
  const input = { command: 'npm test' };
  const { id, decision } = a.request({ agentKey: 'p/t', tool: 'Bash', input, toolUseId: 'u1' });
  assert.equal(a.pending().length, 1);
  assert.equal(a.pending()[0].tool, 'Bash');
  assert.equal(a.answer(id, 'allow'), true);
  assert.deepEqual(await decision, { behavior: 'allow', updatedInput: input });
  assert.equal(a.pending().length, 0);
});

test('approvals: a second answer and an unknown id return false', async () => {
  const a = new Approvals();
  const { id, decision } = a.request({ agentKey: 'p/t', tool: 'Write', input: {} });
  assert.equal(a.answer(id, 'deny'), true);
  assert.equal((await decision).behavior, 'deny');
  assert.equal(a.answer(id, 'allow'), false);
  assert.equal(a.answer('nope', 'allow'), false);
});

test("approvals: denyAll settles only that agent's requests, with the message", async () => {
  const a = new Approvals();
  const one = a.request({ agentKey: 'p/one', tool: 'Bash', input: {} });
  const two = a.request({ agentKey: 'p/two', tool: 'Bash', input: {} });
  a.denyAll('p/one', 'the app closed');
  assert.deepEqual(await one.decision, { behavior: 'deny', message: 'the app closed' });
  assert.deepEqual(a.pending().map((p) => p.agentKey), ['p/two']);
  a.answer(two.id, 'allow');
});

// ---- the MCP bridge -----------------------------------------------------------------------------

/** A stand-in hub: answers each approve POST with `reply(body, req)` after `delayMs`. */
async function fakeHub({ status = 200, reply = () => ({ behavior: 'deny', message: 'no' }), delayMs = 0, raw = null } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, type: req.headers['content-type'], body: JSON.parse(body) });
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(raw ?? JSON.stringify(reply(JSON.parse(body))));
      }, delayMs);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/agent/approve`, seen, close: () => new Promise((r) => server.close(r)) };
}

/** Run the bridge, send JSON-RPC lines, and collect replies by id. */
function bridge(env) {
  const child = spawn(process.execPath, [BRIDGE], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  const waiters = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (l) => {
    lines.push(l);
    const m = JSON.parse(l);
    waiters.get(m.id)?.(m);
  });
  const call = (id, method, params = {}) => new Promise((resolve) => {
    waiters.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  return { call, notify, lines, stop: () => { child.stdin.end(); child.kill(); } };
}

const decisionOf = (m) => JSON.parse(m.result.content[0].text);

test('approve-mcp: speaks MCP over stdio, echoes request ids, and forwards approve calls to the hub', async (t) => {
  const hub = await fakeHub();
  const b = bridge({ HUB_APPROVE_URL: hub.url, HUB_APPROVE_TOKEN: 'agent-token-1' });
  t.after(async () => { b.stop(); await hub.close(); });

  const init = await b.call(7, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } });
  assert.equal(init.id, 7);
  assert.equal(init.result.serverInfo.name, 'hub');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  b.notify('notifications/initialized');

  const list = await b.call(8, 'tools/list');
  assert.deepEqual(list.result.tools.map((x) => x.name), ['approve', 'before_edit']);

  const args = { tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 't1' };
  const res = await b.call(9, 'tools/call', { name: 'approve', arguments: args });
  assert.deepEqual(decisionOf(res), { behavior: 'deny', message: 'no' });
  assert.equal(hub.seen[0].auth, 'Bearer agent-token-1');
  assert.match(hub.seen[0].type, /^application\/json/);
  assert.deepEqual(hub.seen[0].body, args);
  for (const l of b.lines) assert.equal(JSON.parse(l).jsonrpc, '2.0', 'stdout carries JSON-RPC only');
});

test('approve-mcp: an unreachable hub, a 401 and a non-JSON body each become a deny, never an allow', async (t) => {
  const args = { tool_name: 'Write', input: { file_path: 'x' }, tool_use_id: 't2' };
  const cases = [
    { url: 'http://127.0.0.1:1/agent/approve' },
    { hub: await fakeHub({ status: 401, reply: () => ({ behavior: 'allow', updatedInput: {} }) }) },
    { hub: await fakeHub({ raw: 'not json' }) },
    { hub: await fakeHub({ reply: () => ({ behavior: 'maybe' }) }) },
  ];
  for (const [i, c] of cases.entries()) {
    const b = bridge({ HUB_APPROVE_URL: c.url ?? c.hub.url, HUB_APPROVE_TOKEN: 'tok' });
    t.after(async () => { b.stop(); await c.hub?.close(); });
    await b.call(1, 'initialize', { protocolVersion: '2025-06-18' });
    const d = decisionOf(await b.call(2, 'tools/call', { name: 'approve', arguments: args }));
    assert.equal(d.behavior, 'deny', `case ${i}`);
    assert.ok(d.message, `case ${i} explains the deny`);
  }
});

test('approve-mcp: the edit hook passes on "ask" and "deny", and says nothing for "allow" so Claude Code decides as usual', async (t) => {
  for (const [behavior, decision] of [['allow', undefined], ['ask', 'ask'], ['deny', 'deny'], ['maybe', 'deny']]) {
    const hub = await fakeHub({ reply: () => ({ behavior, message: 'why' }) });
    const b = bridge({ HUB_APPROVE_URL: hub.url, HUB_APPROVE_TOKEN: 'tok' });
    t.after(async () => { b.stop(); await hub.close(); });
    await b.call(1, 'initialize', { protocolVersion: '2025-06-18' });
    const out = decisionOf(await b.call(2, 'tools/call', { name: 'before_edit', arguments: { file_path: 'x' } }));
    assert.equal(out.hookSpecificOutput?.permissionDecision, decision, behavior);
    assert.deepEqual(hub.seen[0].body, { hook: 'before_edit', input: { file_path: 'x' } });
  }
});

test('approve-mcp: a hub that answers after 2 s is waited for', async (t) => {
  const hub = await fakeHub({ delayMs: 2000, reply: (body) => ({ behavior: 'allow', updatedInput: body.input }) });
  const b = bridge({ HUB_APPROVE_URL: hub.url, HUB_APPROVE_TOKEN: 'tok' });
  t.after(async () => { b.stop(); await hub.close(); });
  await b.call(1, 'initialize', { protocolVersion: '2025-06-18' });
  const d = decisionOf(await b.call(2, 'tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'x' } } }));
  assert.deepEqual(d, { behavior: 'allow', updatedInput: { command: 'x' } });
});

// ---- the Claude agent run (Task 3), tested against the live fixtures ----------------------------
import fs from 'node:fs';
import os from 'node:os';
import { PassThrough, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { runAgentTask, agentArgs, parseAgentLine, MAX_TURNS, TOOL_RESULT_CAP } from '../src/agents/claude-agent.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-agent');
const fixtureLines = (name) => fs.readFileSync(path.join(FIX, `${name}.jsonl`), 'utf8').split(/\r?\n/).filter(Boolean);
const parseAll = (lines) => { const state = {}; return lines.flatMap((l) => { let j; try { j = JSON.parse(l); } catch { return []; } return parseAgentLine(j, state); }); };

/** A fake child: on stdin end it replays `lines` on stdout, writes `stderr`, then closes with `code` (unless held). */
function fakeSpawn({ lines = [], code = 0, stderr = '', hold = false } = {}) {
  const calls = [];
  const spawnFn = (command, args, opts) => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.exitCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let input = '';
    child.stdin = new Writable({ write(c, _e, cb) { input += c; cb(); }, final(cb) { cb(); finish(); } });
    const close = (c) => { if (child.exitCode !== null) return; child.exitCode = c; child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit('close', c)); };
    child.kill = (sig) => { calls.push({ kill: sig }); close(null); return true; };
    const finish = () => {
      if (hold) return;
      for (const l of lines) child.stdout.write(`${l}\n`);
      if (stderr) child.stderr.write(stderr);
      close(code);
    };
    const call = { command, args, opts, child, get input() { return input; } };
    if (command === 'taskkill') { calls.push(call); setImmediate(() => { for (const c of calls) if (c.child && c.command !== 'taskkill') c.child.kill('TREE'); child.emit('close', 0); }); child.stdin.end(); return child; }
    calls.push(call);
    return child;
  };
  return { spawnFn, calls };
}
const launch = { command: 'claude', prefix: [], env: {} };
const TEST_KEY = 'sk-ant-api03-test';
const approve = { url: 'http://127.0.0.1:9/agent/approve', token: 'agent-token' };
async function collect(run) { const out = []; for await (const e of run.events) out.push(e); return out; }

test('agent run: args are headless stream-json with the hub approval tool, the step cap and the session', () => {
  const a = agentArgs({ sessionId: 'S', resume: false, model: null, mcpConfigFile: 'F' });
  const after = (flag) => a[a.indexOf(flag) + 1];
  assert.equal(a[0], '-p');
  assert.equal(after('--output-format'), 'stream-json');
  assert.ok(a.includes('--verbose'));
  assert.equal(after('--session-id'), 'S');
  assert.ok(!a.includes('--resume'));
  assert.equal(after('--mcp-config'), 'F');
  assert.equal(after('--permission-prompt-tool'), 'mcp__hub__approve');
  assert.equal(after('--permission-mode'), 'default');
  assert.equal(after('--max-turns'), String(MAX_TURNS));
  assert.ok(MAX_TURNS >= 200, 'long tasks are not cut short');
  assert.ok(!a.includes('--max-budget-usd') && !a.includes('--settings'));
  const c = agentArgs({ sessionId: 'S', resume: false, mcpConfigFile: 'F', settingsFile: 'H', maxUsd: 1.5 });
  assert.equal(c[c.indexOf('--max-budget-usd') + 1], '1.5');
  assert.equal(c[c.indexOf('--settings') + 1], 'H');
  for (const banned of ['--tools', '--strict-mcp-config', '--setting-sources', '--input-format', '--model']) assert.ok(!a.includes(banned), banned);
  const r = agentArgs({ sessionId: 'S', resume: true, model: 'opus', mcpConfigFile: 'F' });
  assert.equal(r[r.indexOf('--resume') + 1], 'S');
  assert.ok(!r.includes('--session-id'));
  assert.equal(r[r.indexOf('--model') + 1], 'opus');
});

test('agent run: the fixtures parse into init, hook, text, tool:call, tool:result and turn:end, in stream order', () => {
  const ev = parseAll(fixtureLines('allow'));
  const types = ev.map((e) => e.type);
  assert.ok(types.includes('hook'));
  const order = ['init', 'tool:call', 'tool:result', 'text', 'turn:end'].map((t) => types.indexOf(t));
  assert.ok(order.every((i) => i >= 0), `all present: ${types.join(',')}`);
  assert.deepEqual([...order].sort((x, y) => x - y), order, 'in stream order');
  const init = ev.find((e) => e.type === 'init');
  assert.equal(init.sessionId, 'SESSION');
  assert.equal(init.billed, true, 'an API key: billed');
  assert.ok(init.mcpServers.some((s) => s.name === 'hub' && s.status === 'connected'));
  const call = ev.find((e) => e.type === 'tool:call');
  assert.equal(call.name, 'Write');
  assert.equal(call.input.content, 'hub-ok');
  const res = ev.find((e) => e.type === 'tool:result');
  assert.equal(res.toolUseId, call.toolUseId);
  assert.equal(res.isError, false);
  const end = ev.at(-1);
  assert.equal(end.type, 'turn:end');
  assert.equal(end.billed, true);
  assert.ok(end.costUsd > 0 && end.numTurns >= 1);
  assert.ok(parseAll(fixtureLines('deny')).some((e) => e.type === 'tool:result' && e.isError), 'a denied call is an error result');
});

test('agent run: block-array and oversized tool results become capped text; junk lines are skipped', () => {
  const state = {};
  const big = 'x'.repeat(9000);
  const [r] = parseAgentLine({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: [{ type: 'text', text: big }, { type: 'image' }] }] } }, state);
  assert.equal(r.isError, true);
  assert.ok(r.text.length <= TOOL_RESULT_CAP + 20);
  assert.ok(r.text.endsWith('…[truncated]'));
  assert.deepEqual(parseAgentLine({ type: 'something_new', x: 1 }, state), []);
  assert.deepEqual(parseAgentLine({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }] } }, state), []);
});

test('agent run: the child gets a scrubbed env with MCP_TOOL_TIMEOUT, runs in cwd, and the MCP config file carries only the approve URL and agent token', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agent run é '));
  const { spawnFn, calls } = fakeSpawn({ lines: fixtureLines('allow') });
  process.env.XAI_API_KEY = 'xai-should-not-leak';
  t.after(() => { delete process.env.XAI_API_KEY; });
  let config = null;
  const run = runAgentTask({ cwd, sessionId: 'S', resume: false, prompt: 'make it', approve, apiKey: TEST_KEY, spawnFn, launch });
  const c = calls[0];
  const file = c.args[c.args.indexOf('--mcp-config') + 1];
  config = JSON.parse(fs.readFileSync(file, 'utf8'));
  await collect(run);
  assert.equal(c.opts.cwd, cwd);
  assert.equal(c.opts.env.MCP_TOOL_TIMEOUT, '86400000');
  assert.ok(!Object.keys(c.opts.env).some((k) => k.startsWith('XAI_')));
  assert.equal(c.input, 'make it', 'the prompt goes over stdin');
  assert.ok(!c.args.includes('make it'), 'never argv');
  assert.deepEqual(Object.keys(config.mcpServers), ['hub']);
  assert.deepEqual(config.mcpServers.hub.env, { HUB_APPROVE_URL: approve.url, HUB_APPROVE_TOKEN: approve.token });
  assert.equal(config.mcpServers.hub.command, process.execPath);
  assert.equal(fs.existsSync(file), false, 'the config file is removed after the run');
});

test('agent run: stop() kills the whole tree (taskkill /T /F on Windows, SIGTERM elsewhere)', async () => {
  for (const platform of ['win32', 'linux']) {
    const { spawnFn, calls } = fakeSpawn({ hold: true });
    const run = runAgentTask({ cwd: os.tmpdir(), sessionId: 'S', resume: true, prompt: 'p', approve, apiKey: TEST_KEY, spawnFn, launch, platform });
    const done = collect(run);
    await run.stop();
    const events = await done;
    if (platform === 'win32') {
      const tk = calls.find((c) => c.command === 'taskkill');
      assert.deepEqual(tk.args, ['/pid', '4242', '/T', '/F']);
    } else {
      assert.ok(calls.some((c) => c.kill === 'SIGTERM'));
    }
    assert.equal(events.at(-1).type, 'exit');
  }
});

test('agent run: a non-zero exit with no turn:end ends with an exit event carrying the code and stderr', async () => {
  const { spawnFn } = fakeSpawn({ code: 2, stderr: 'boom' });
  const ev = await collect(runAgentTask({ cwd: os.tmpdir(), sessionId: 'S', resume: false, prompt: 'p', approve, apiKey: TEST_KEY, spawnFn, launch }));
  assert.deepEqual(ev.at(-1), { type: 'exit', code: 2, stderr: 'boom' });
});

test('agent run: a --resume that fails before init emits resume:failed', async () => {
  const extra = JSON.parse(fs.readFileSync(path.join(FIX, 'resume-failed.extra.json'), 'utf8'));
  const { spawnFn } = fakeSpawn({ lines: fixtureLines('resume-failed'), code: extra.code, stderr: extra.stderr });
  const ev = await collect(runAgentTask({ cwd: os.tmpdir(), sessionId: 'S', resume: true, prompt: 'p', approve, apiKey: TEST_KEY, spawnFn, launch }));
  const types = ev.map((e) => e.type);
  assert.ok(types.includes('resume:failed'), types.join(','));
  assert.ok(!types.includes('turn:end'), 'the error result is not reported as a finished turn');
  assert.equal(ev.at(-1).type, 'exit');
});

test('agent run: inside Electron the bridge runs as Node (ELECTRON_RUN_AS_NODE), and under Node it does not', async () => {
  const configFor = async (electron) => {
    const { spawnFn, calls } = fakeSpawn({ lines: fixtureLines('init') });
    const run = runAgentTask({ cwd: os.tmpdir(), sessionId: 'S', resume: false, prompt: 'p', approve, apiKey: TEST_KEY, spawnFn, launch, electron });
    const c = calls[0];
    const config = JSON.parse(fs.readFileSync(c.args[c.args.indexOf('--mcp-config') + 1], 'utf8'));
    await collect(run);
    return config.mcpServers.hub;
  };
  const inElectron = await configFor(true);
  assert.equal(inElectron.env.ELECTRON_RUN_AS_NODE, '1', 'process.execPath is electron.exe in the desktop app');
  assert.equal(inElectron.env.HUB_APPROVE_TOKEN, approve.token);
  assert.equal((await configFor(false)).env.ELECTRON_RUN_AS_NODE, undefined);
});

test('ruleFor: read tools by name, Bash by exact command, nothing else', async () => {
  const { ruleFor } = await import('../src/agents/always-rules.mjs');
  const cwd = path.resolve('/proj');
  assert.deepEqual(ruleFor('Read', { file_path: path.resolve('/other/dir/x.txt') }, cwd), { tool: 'Read', under: path.resolve('/other/dir') }, 'a read rule is scoped to the file\'s folder');
  assert.deepEqual(ruleFor('Read', { file_path: 'sub/x.txt' }, cwd), { tool: 'Read', under: path.join(cwd, 'sub') });
  assert.deepEqual(ruleFor('Grep', { pattern: 'k', path: path.resolve('/other') }, cwd), { tool: 'Grep', under: path.resolve('/other') });
  assert.equal(ruleFor('Glob', { pattern: 'C:/**/*', path: path.resolve('/other') }, cwd), null, 'an absolute glob can reach anywhere');
  assert.equal(ruleFor('Glob', { pattern: '../**', path: path.resolve('/other') }, cwd), null);
  assert.equal(ruleFor('Read', {}, cwd), null, 'no path, no scope');
  assert.deepEqual(ruleFor('Bash', { command: 'npm test' }), { tool: 'Bash', command: 'npm test' });
  for (const [tool, input] of [['Bash', { command: '  ' }], ['Bash', {}], ['Write', { file_path: 'x' }], ['Edit', {}], ['MultiEdit', {}], ['NotebookEdit', {}], ['WebFetch', { url: 'u' }], ['mcp__x__y', {}]]) {
    assert.equal(ruleFor(tool, input), null, tool);
  }
});
