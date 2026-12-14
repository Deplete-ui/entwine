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
  assert.deepEqual(list.result.tools.map((x) => x.name), ['approve']);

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

test('approve-mcp: a hub that answers after 2 s is waited for', async (t) => {
  const hub = await fakeHub({ delayMs: 2000, reply: (body) => ({ behavior: 'allow', updatedInput: body.input }) });
  const b = bridge({ HUB_APPROVE_URL: hub.url, HUB_APPROVE_TOKEN: 'tok' });
  t.after(async () => { b.stop(); await hub.close(); });
  await b.call(1, 'initialize', { protocolVersion: '2025-06-18' });
  const d = decisionOf(await b.call(2, 'tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'x' } } }));
  assert.deepEqual(d, { behavior: 'allow', updatedInput: { command: 'x' } });
});
