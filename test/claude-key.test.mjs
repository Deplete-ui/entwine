// Step 7, Task 1: Claude runs on an Anthropic Console API key, never on a subscription login.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { ClaudeCodeProvider, childEnv, KEY_SOURCE, claudeErrorText } from '../src/providers/claude-code.mjs';
import { runAgentTask, parseAgentLine } from '../src/agents/claude-agent.mjs';
import { agentLanes } from '../src/agents/lanes.mjs';
import { validateKey, findPlaintextKeys, KEYS } from '../src/keychain.mjs';
import { Engine } from '../src/engine.mjs';
import { MockProvider } from '../src/providers/mock.mjs';

const KEY = 'sk-ant-api03-test-key';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-agent');
const fixtureLines = (name) => fs.readFileSync(path.join(FIX, `${name}.jsonl`), 'utf8').split(/\r?\n/).filter(Boolean);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-key-'));

/** A fake `claude` process: writes `lines` (objects or JSON strings) once its stdin closes, then exits (or, with hold, runs until killed). */
function fakeSpawn(lines, calls = [], { hold = false } = {}) {
  const spawnFn = (command, args, opts) => {
    const child = new EventEmitter();
    child.pid = 77;
    child.exitCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const close = (c) => { if (child.exitCode !== null) return; child.exitCode = c; child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit('close', c)); };
    child.kill = (sig) => { calls.push({ kill: sig }); close(null); return true; };
    child.stdin = new Writable({ write(_c, _e, cb) { cb(); }, final(cb) { cb(); for (const l of lines) child.stdout.write(`${typeof l === 'string' ? l : JSON.stringify(l)}\n`); if (!hold) close(0); } });
    if (command === 'taskkill') { setImmediate(() => { for (const c of calls) c.child?.kill('TREE'); child.emit('close', 0); }); child.stdin.end(); return child; }
    calls.push({ command, args, opts, child });
    return child;
  };
  return { spawnFn, calls };
}
const init = (apiKeySource) => ({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: 'claude-test', claude_code_version: '2.1.227', apiKeySource });
const delta = (text) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const result = { type: 'result', result: 'ok', usage: { input_tokens: 10, output_tokens: 2 }, total_cost_usd: 0.002 };
async function drain(it) { const out = []; for await (const x of it) out.push(x); return out; }

// ---- the child's environment -----------------------------------------------------------------

test('keys: the Claude child gets the key and none of the auth overrides or other secrets', () => {
  const env = childEnv({
    PATH: '/bin', HOME: '/h', XAI_API_KEY: 'xai-x', ENTWINE_UI_TOKEN: 't',
    ANTHROPIC_API_KEY: 'sk-ant-api03-from-shell', ANTHROPIC_AUTH_TOKEN: 'tok', ANTHROPIC_BASE_URL: 'https://proxy.example',
    CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3',
    CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1',
  }, { apiKey: KEY });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' });
});

test('keys: without a key the child gets no ANTHROPIC_API_KEY at all, not even one from the shell', () => {
  const env = childEnv({ PATH: '/bin', ANTHROPIC_API_KEY: 'sk-ant-api03-shell' }, { apiKey: null });
  assert.ok(!('ANTHROPIC_API_KEY' in env));
});

// ---- the chat lane -----------------------------------------------------------------------------

test('claude lane: no key → check() names the fix and stream() refuses before spawning', async () => {
  const { spawnFn, calls } = fakeSpawn([init(KEY_SOURCE), delta('hi'), result]);
  const p = new ClaudeCodeProvider({ spawnFn, apiKey: null });
  assert.match(p.check(), /Anthropic API key.*Settings/);
  await assert.rejects(drain(p.stream([])), /Anthropic API key/);
  assert.equal(calls.length, 0, 'claude was never started');
});

test('claude: only the pinned apiKeySource runs; a login or any other source is refused and the process stopped', async () => {
  assert.equal(KEY_SOURCE, 'ANTHROPIC_API_KEY');
  for (const source of ['none', '/login managed key', 'apiKeyHelper', undefined]) {
    const { spawnFn } = fakeSpawn([init(source), delta('should not show'), result]);
    const p = new ClaudeCodeProvider({ spawnFn, apiKey: KEY });
    const seen = [];
    await assert.rejects(async () => { for await (const d of p.stream([])) seen.push(d); }, /subscription login|API key/, String(source));
    assert.ok(!seen.some((d) => d.type === 'text'), `no text for ${source}`);
  }
  const { spawnFn, calls } = fakeSpawn([init(KEY_SOURCE), delta('hi'), result]);
  const p = new ClaudeCodeProvider({ spawnFn, apiKey: KEY });
  const out = await drain(p.stream([]));
  assert.deepEqual(out.filter((d) => d.type === 'text').map((d) => d.text), ['hi']);
  assert.equal(out.find((d) => d.type === 'usage').billed, true);
  assert.equal(calls[0].opts.env.ANTHROPIC_API_KEY, KEY);
  assert.equal(calls[0].opts.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
});

test('claude: "credit balance is too low" and an invalid key become plain messages', async () => {
  assert.match(claudeErrorText('Credit balance is too low'), /no credit.*console\.anthropic\.com/i);
  assert.match(claudeErrorText('Invalid API key · Fix external API key'), /refused the API key.*Settings/);
  assert.match(claudeErrorText('authentication_error: invalid x-api-key'), /refused the API key/);
  assert.equal(claudeErrorText('something else'), 'something else');
  const { spawnFn } = fakeSpawn([init(KEY_SOURCE), { type: 'result', is_error: true, result: 'Credit balance is too low' }]);
  await assert.rejects(drain(new ClaudeCodeProvider({ spawnFn, apiKey: KEY }).stream([])), /no credit/);
});

// ---- the agent lane ----------------------------------------------------------------------------

test('claude agent: init from a login becomes auth:refused; from the key, a billed init', () => {
  const refused = parseAgentLine(init('none'), {});
  assert.equal(refused.length, 1);
  assert.equal(refused[0].type, 'auth:refused');
  assert.match(refused[0].reason, /subscription login.*Anthropic API key/);
  const ok = parseAgentLine(init(KEY_SOURCE), {});
  assert.equal(ok[0].type, 'init');
  assert.equal(ok[0].billed, true);
});

test('claude agent: a failed turn says what to do about credit', () => {
  const state = {};
  parseAgentLine(init(KEY_SOURCE), state);
  const [end] = parseAgentLine({ type: 'result', is_error: true, result: 'Credit balance is too low', total_cost_usd: 0 }, state);
  assert.match(end.result, /no credit/);
});

const approve = { url: 'http://127.0.0.1:9/agent/approve', token: 'agent-token' };
const launch = { command: 'claude', prefix: [], env: {} };

test('claude agent: a run on a subscription login is stopped at init; the key and the scrub flag reach the child', async () => {
  const { spawnFn, calls } = fakeSpawn(fixtureLines('login'), [], { hold: true });
  const run = runAgentTask({ cwd: tmp(), sessionId: 'S', resume: false, prompt: 'p', approve, spawnFn, launch, apiKey: KEY, platform: 'linux' });
  const ev = await drain(run.events);
  assert.ok(ev.some((e) => e.type === 'auth:refused'));
  assert.ok(!ev.some((e) => e.type === 'tool:call' || e.type === 'text'), 'nothing after the refusal');
  assert.ok(calls.some((c) => c.kill), 'the process was stopped');
  assert.equal(calls[0].opts.env.ANTHROPIC_API_KEY, KEY);
  assert.equal(calls[0].opts.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
});

test('claude agent: without a key the run refuses and claude is never started', async () => {
  const { spawnFn, calls } = fakeSpawn(fixtureLines('allow'));
  const run = runAgentTask({ cwd: tmp(), sessionId: 'S', resume: false, prompt: 'p', approve, spawnFn, launch, apiKey: null });
  const ev = await drain(run.events);
  assert.equal(calls.length, 0);
  assert.equal(ev[0].type, 'auth:refused');
  assert.equal(ev.at(-1).type, 'exit');
});

test('claude lane: no key → unavailable, "add an Anthropic API key in Settings"; with one, the run gets it', () => {
  let key = null;
  const seen = [];
  const lanes = agentLanes({ keyFor: (n) => (n === 'anthropic' ? key : null), runClaude: (o) => { seen.push(o); return {}; } });
  assert.match(lanes.get('claude').available(), /Anthropic API key.*Settings/);
  key = KEY;
  assert.equal(lanes.get('claude').available(), null);
  lanes.get('claude').runTask({ prompt: 'x' });
  assert.equal(seen[0].apiKey, KEY);
});

// ---- pasting a key -----------------------------------------------------------------------------

test('settings: keys are trimmed and checked for the right kind', () => {
  assert.equal(KEYS.anthropic, 'ANTHROPIC_API_KEY');
  assert.deepEqual(validateKey('anthropic', `  ${KEY}\n`), { value: KEY });
  assert.match(validateKey('anthropic', 'sk-ant-oat01-abc').error, /subscription token.*Console API key/);
  assert.match(validateKey('anthropic', 'sk-ant-admin01-abc').error, /admin key/);
  assert.match(validateKey('anthropic', 'xai-abc').error, /xAI key/);
  assert.match(validateKey('anthropic', 'hello').error, /sk-ant-/);
  assert.match(validateKey('xai', KEY).error, /Anthropic key/);
  assert.match(validateKey('xai', '1b2c3d4e-0000-4000-8000-123456789abc').error, /key ID/);
  assert.deepEqual(validateKey('xai', ' xai-abc '), { value: 'xai-abc' });
  assert.match(validateKey('xai', '   ').error, /empty/);
  assert.match(validateKey('nope', 'x').error, /unknown/);
});

function fakeKeychain() {
  const store = new Map();
  return { backend: 'fake', store, unavailable: () => null, get: (n) => store.get(n) ?? null, set: (n, v) => store.set(n, v), delete: (n) => store.delete(n) };
}
const engineWith = (fetchFn) => new Engine({ home: tmp(), keychain: fakeKeychain(), providers: { claude: new ClaudeCodeProvider({ apiKey: null, spawnFn: () => { throw new Error('no spawn'); } }), grok: new MockProvider('grok') }, fetchFn });

test('keys: an Anthropic key is picked out of the snippet it was copied in', () => {
  for (const text of [`export ANTHROPIC_API_KEY="${KEY}"`, `ANTHROPIC_API_KEY=${KEY}`, `setx ANTHROPIC_API_KEY ${KEY}`, `curl https://api.anthropic.com/v1/messages -H "x-api-key: ${KEY}" -d '{"model":"m"}'`, `{"apiKey":"${KEY}"}`]) {
    assert.deepEqual(validateKey('anthropic', text), { value: KEY }, text);
  }
  assert.deepEqual(validateKey('anthropic', 'sk-ant-new01-some-later-kind'), { value: 'sk-ant-new01-some-later-kind' }, 'only Anthropic can judge a kind entwine does not know');
  assert.match(validateKey('anthropic', 'export ANTHROPIC_AUTH_TOKEN="sk-ant-oat01-abc"').error, /subscription token/);
});

test('keys: pasted text with no usable Anthropic key says what is wrong with it, and never repeats it', () => {
  for (const text of ['sk-ant-...', 'sk-ant-api03-AbC...wXyZ', 'sk-ant-api03-AbC…wXyZ', 'sk-ant-api03-AbC****']) assert.match(validateKey('anthropic', text).error, /shortened/, text);
  assert.match(validateKey('anthropic', 'curl https://api.anthropic.com/v1/messages -H "x-api-key: $ANTHROPIC_API_KEY"').error, /command or code/);
  assert.doesNotMatch(validateKey('anthropic', 'hunter2').error, /hunter2/);
});

test('settings: a key for a whole organization (no workspace) is refused with what to change, not stored', async () => {
  const e = engineWith(async () => ({ ok: false, status: 400, json: async () => ({ error: { type: 'invalid_request_error', message: 'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header' } }) }));
  await assert.rejects(e.setKey({ provider: 'anthropic', value: KEY }), (err) => err.status === 400 && /Scope/.test(err.message));
  assert.equal(e.keychain.store.size, 0);
  const other = engineWith(async () => ({ ok: false, status: 400, json: async () => { throw new Error('not JSON'); } }));
  assert.match((await other.setKey({ provider: 'anthropic', value: KEY })).warning, /HTTP 400/);
});

test('settings: a saved Anthropic key is checked with a free GET /v1/models before it is stored', async () => {
  const seen = [];
  const e = engineWith(async (url, opts) => { seen.push({ url, opts }); return { ok: true, status: 200 }; });
  assert.match(e.lanes.get('claude').available(), /Anthropic API key/);
  const r = await e.setKey({ provider: 'anthropic', value: ` ${KEY} ` });
  assert.equal(r.stored, 'fake');
  assert.equal(seen[0].url, 'https://api.anthropic.com/v1/models');
  assert.equal(seen[0].opts.headers['x-api-key'], KEY);
  assert.ok(seen[0].opts.headers['anthropic-version']);
  assert.equal(e.keychain.store.get('anthropic'), KEY);
  assert.equal(e.lanes.get('claude').available(), null, 'Claude works without a restart');
  assert.equal(e.providers.claude.check(), null);
});

test('settings: a key Anthropic rejects is not stored; an unreachable check stores it with a warning', async () => {
  const bad = engineWith(async () => ({ ok: false, status: 401 }));
  await assert.rejects(bad.setKey({ provider: 'anthropic', value: KEY }), (err) => err.status === 400 && /Anthropic says this key is not valid/.test(err.message));
  assert.equal(bad.keychain.store.size, 0);
  const off = engineWith(async () => { throw new Error('ENOTFOUND'); });
  const r = await off.setKey({ provider: 'anthropic', value: KEY });
  assert.match(r.warning, /could not check/);
  assert.equal(off.keychain.store.get('anthropic'), KEY);
  await assert.rejects(off.setKey({ provider: 'anthropic', value: 'sk-ant-oat01-x' }), (err) => err.status === 400 && /subscription token/.test(err.message));
});

test('settings: a plaintext ANTHROPIC_API_KEY in a dotfile is found', () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, '.bashrc'), 'export ANTHROPIC_API_KEY=sk-ant-api03-plain\n');
  assert.ok(findPlaintextKeys({ home, cwd: tmp() }).some((f) => f.endsWith('.bashrc')));
});
