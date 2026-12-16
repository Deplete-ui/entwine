// Live contract for the Claude agent lane (hub step 2): the real `claude` CLI, the real approval
// bridge, and a stand-in hub. Not part of `npm test`; needs an Anthropic API key (entwine key set anthropic, or ANTHROPIC_API_KEY)
// and bills it. Run: npm run test:live
// Each test is one `claude -p` process, as the hub runs them. Raw stream-json lines are saved
// (sanitised) to test/fixtures/claude-agent/ so the parser is tested against what the CLI really sends.
// ENTWINE_LIVE_CLAUDE_MODEL picks the model (default: sonnet).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveClaude } from '../src/providers/claude-bin.mjs';
import { childEnv, KEY_SOURCE } from '../src/providers/claude-code.mjs';
import { resolveKey } from '../src/keychain.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(ROOT, 'src', 'agents', 'approve-mcp.mjs');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'claude-agent');
const MODEL = process.env.ENTWINE_LIVE_CLAUDE_MODEL || 'sonnet';
const T = { timeout: 300_000 };

const apiKey = resolveKey('anthropic').value;
const skip = apiKey ? false : 'no Anthropic API key: run `entwine key set anthropic` (or set ANTHROPIC_API_KEY), then npm run test:live';

const sessionId = crypto.randomUUID();
let cwd; let hub;

/** A stand-in hub: records each approval request and answers with `hub.policy(body)` (a decision, or null to hold forever). */
async function startHub() {
  const h = { requests: [], policy: () => ({ behavior: 'deny', message: 'live test' }), token: crypto.randomBytes(24).toString('base64url'), held: [] };
  h.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${h.token}`) { res.writeHead(401); res.end(); return; }
      const parsed = JSON.parse(body);
      h.requests.push(parsed);
      const d = h.policy(parsed);
      if (!d) { h.held.push(res); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(d.behavior === 'allow' ? { behavior: 'allow', updatedInput: parsed.input } : d));
    });
  });
  await new Promise((r) => h.server.listen(0, '127.0.0.1', r));
  h.url = `http://127.0.0.1:${h.server.address().port}/agent/approve`;
  return h;
}

function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGTERM');
}

/** One agent run: a fresh `claude -p` in `cwd`, prompt over stdin. `onLine(json, child)` sees each stream line. */
async function runClaude({ resume, prompt, onLine = () => {}, session = sessionId }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-mcp-'));
  const config = path.join(dir, 'mcp.json');
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { hub: { command: process.execPath, args: [BRIDGE], env: { HUB_APPROVE_URL: hub.url, HUB_APPROVE_TOKEN: hub.token } } } }), { mode: 0o600 });
  const launch = resolveClaude();
  const args = ['-p', '--output-format', 'stream-json', '--verbose', ...(resume ? ['--resume', session] : ['--session-id', session]),
    '--mcp-config', config, '--permission-prompt-tool', 'mcp__hub__approve', '--permission-mode', 'default', '--max-turns', '40', '--model', MODEL];
  const child = spawn(launch.command, [...launch.prefix, ...args], { cwd, env: { ...childEnv(process.env, { apiKey }), ...launch.env, MCP_TOOL_TIMEOUT: '86400000' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((r) => child.on('close', (code) => r(code)));
  child.stdin.end(prompt);
  const lines = [];
  for await (const raw of readline.createInterface({ input: child.stdout })) {
    lines.push(raw);
    let j; try { j = JSON.parse(raw); } catch { continue; }
    onLine(j, child);
  }
  const code = await exited;
  fs.rmSync(dir, { recursive: true, force: true });
  const json = lines.flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  return { lines, json, code, stderr };
}

/**
 * Keep the user's own setup out of committed fixtures: their other MCP servers, plugins, skills,
 * slash commands and memory paths, and anything their hooks printed. Only the shapes stay.
 */
function redactLine(raw) {
  let j;
  try { j = JSON.parse(raw); } catch { return raw; }
  if (j.type === 'system' && j.subtype === 'init') {
    j.tools = (j.tools ?? []).filter((t) => !t.startsWith('mcp__') || t.startsWith('mcp__hub__'));
    j.mcp_servers = (j.mcp_servers ?? []).filter((s) => s.name === 'hub');
    for (const k of ['slash_commands', 'agents', 'skills', 'plugins', 'memory_paths', 'output_style']) if (k in j) j[k] = Array.isArray(j[k]) ? [] : 'REDACTED';
  }
  if (j.type === 'system' && /^hook_/.test(j.subtype ?? '')) {
    for (const k of ['output', 'stdout', 'stderr', 'hook_name']) if (k in j) j[k] = 'REDACTED';
  }
  const redactHookText = (b) => (b?.type === 'tool_result' && typeof b.content === 'string' && /Fact-Forcing Gate|hook/i.test(b.content) ? { ...b, content: 'REDACTED (a user hook blocked this call)' } : b);
  if (j.type === 'user' && Array.isArray(j.message?.content)) j.message.content = j.message.content.map(redactHookText);
  if (j.tool_use_result && typeof j.tool_use_result === 'string' && /Fact-Forcing Gate|hook/i.test(j.tool_use_result)) j.tool_use_result = 'REDACTED';
  return JSON.stringify(j);
}

/** Save raw lines with the session id, paths, user name and private setup replaced, so fixtures hold nothing personal. */
function saveFixture(name, lines, extra = null) {
  // Never pin a run that wasn't on the key: those fixtures would teach the parser a login.
  for (const l of lines) { let j; try { j = JSON.parse(l); } catch { continue; } if (j.type === 'system' && j.subtype === 'init') assert.equal(j.apiKeySource, KEY_SOURCE, 'this run was not authenticated by the API key'); }
  fs.mkdirSync(FIXTURES, { recursive: true });
  const home = os.homedir();
  const swaps = [[sessionId, 'SESSION'], [cwd, 'CWD'], [home, 'HOME'], [os.tmpdir(), 'TMP'], [os.userInfo().username, 'USER']];
  const clean = (s) => swaps.reduce((acc, [from, to]) => {
    const forms = [from, from.replace(/\\/g, '\\\\'), from.replace(/\\/g, '/')];
    return forms.reduce((x, f) => (f ? x.split(f).join(to) : x), acc);
  }, s);
  fs.writeFileSync(path.join(FIXTURES, `${name}.jsonl`), `${lines.map((l) => clean(redactLine(l))).join('\n')}\n`);
  if (extra) fs.writeFileSync(path.join(FIXTURES, `${name}.extra.json`), `${clean(JSON.stringify(extra, null, 2))}\n`);
}

const init = (json) => json.find((j) => j.type === 'system' && j.subtype === 'init');
const result = (json) => json.find((j) => j.type === 'result');
const toolUses = (json) => json.filter((j) => j.type === 'assistant').flatMap((j) => j.message?.content ?? []).filter((b) => b.type === 'tool_use');
const toolResults = (json) => json.filter((j) => j.type === 'user').flatMap((j) => (Array.isArray(j.message?.content) ? j.message.content : [])).filter((b) => b.type === 'tool_result');

before(async () => {
  if (skip) return;
  cwd = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-live-')), 'live hub é');
  fs.mkdirSync(cwd);
  hub = await startHub();
});
after(async () => {
  for (const res of hub?.held ?? []) res.destroy();
  await new Promise((r) => (hub ? hub.server.close(r) : r()));
});

test('live agent: init lists the hub server as connected, and hides the approval tool from the model', { ...T, skip }, async () => {
  const r = await runClaude({ resume: false, prompt: 'Reply with the single word READY. Do not use any tools.' });
  saveFixture('init', r.lines, { code: r.code });
  assert.equal(r.code, 0, r.stderr);
  const i = init(r.json);
  assert.ok(i, 'an init line');
  assert.equal(i.session_id, sessionId);
  assert.deepEqual(i.mcp_servers.find((s) => s.name === 'hub'), { name: 'hub', status: 'connected' });
  assert.ok(!i.tools.includes('mcp__hub__approve'), 'the permission prompt tool is reserved for Claude Code, not offered to the model');
  assert.match(result(r.json).result, /READY/);
});

test('live agent: a write asks the hub; deny leaves no file and the run ends with exit 0', { ...T, skip }, async (t) => {
  hub.requests.length = 0;
  hub.policy = () => ({ behavior: 'deny', message: 'Denied in the entwine hub (live test).' });
  const r = await runClaude({ resume: true, prompt: 'Create the file made.txt containing exactly hub-ok. Use the Write tool. If it is denied, stop and say DENIED.' });
  saveFixture('deny', r.lines, { code: r.code, approveRequests: hub.requests });
  assert.equal(r.code, 0, r.stderr);
  if (!hub.requests.length) { t.diagnostic('no approval was asked: the user\'s own rules allow Write here'); return; }
  assert.equal(hub.requests[0].tool_name, 'Write');
  assert.ok(hub.requests[0].input?.file_path, 'the request carries the tool input');
  assert.equal(fs.existsSync(path.join(cwd, 'made.txt')), false);
  assert.ok(toolResults(r.json).some((b) => b.is_error), 'the denied call comes back as an error tool_result');
});

test('live agent: allow writes the file, and the tool call and its result both appear in the stream', { ...T, skip }, async () => {
  hub.requests.length = 0;
  hub.policy = () => ({ behavior: 'allow' });
  const r = await runClaude({ resume: true, prompt: 'Create the file made.txt containing exactly hub-ok. Use the Write tool.' });
  saveFixture('allow', r.lines, { code: r.code, approveRequests: hub.requests });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(cwd, 'made.txt'), 'utf8').trim(), 'hub-ok');
  const write = toolUses(r.json).find((b) => b.name === 'Write');
  assert.ok(write, 'a Write tool_use in the stream');
  assert.ok(toolResults(r.json).some((b) => b.tool_use_id === write.id && !b.is_error), 'its tool_result follows');
});

test('live agent: a second process with --resume <same id> remembers the first', { ...T, skip }, async () => {
  const r = await runClaude({ resume: true, prompt: 'What file did you create in this conversation? Reply with the file name only.' });
  saveFixture('resume', r.lines, { code: r.code });
  assert.equal(r.code, 0, r.stderr);
  assert.match(result(r.json).result, /made\.txt/);
});

test('live agent: a run killed mid-approval can still be resumed', { ...T, skip }, async () => {
  hub.requests.length = 0;
  hub.policy = () => null; // hold: the user never answers
  let killed = false;
  const r = await runClaude({
    resume: true,
    prompt: 'Create the file kill.txt containing x. Use the Write tool.',
    onLine: (_j, child) => {
      if (killed) return;
      const poll = setInterval(() => { if (hub.requests.length && !killed) { killed = true; clearInterval(poll); killTree(child); } }, 200);
      setTimeout(() => clearInterval(poll), 120_000);
    },
  });
  saveFixture('killed', r.lines, { code: r.code, approveRequests: hub.requests });
  assert.ok(killed, 'an approval was requested and the run was killed while it waited');
  assert.equal(fs.existsSync(path.join(cwd, 'kill.txt')), false);
  hub.policy = () => ({ behavior: 'deny', message: 'no' });
  const again = await runClaude({ resume: true, prompt: 'Reply with the single word OK. Do not use any tools.' });
  saveFixture('after-kill', again.lines, { code: again.code });
  assert.equal(again.code, 0, again.stderr);
  assert.match(result(again.json).result, /OK/);
});

test('live agent: --resume with an unknown session id fails in a recognizable way', { ...T, skip }, async () => {
  const r = await runClaude({ resume: true, session: crypto.randomUUID(), prompt: 'Reply OK.' });
  saveFixture('resume-failed', r.lines, { code: r.code, stderr: r.stderr.slice(0, 2000) });
  assert.notEqual(r.code, 0, 'a missing session is not a success');
  assert.equal(init(r.json), undefined, 'it fails before init');
  assert.match(r.stderr, /No conversation found with session ID/);
  assert.equal(result(r.json)?.is_error, true);
});

// Opt-in (about 7 minutes): ENTWINE_LIVE_LONG=1. Proves Claude Code waits past the MCP SDK's default
// tool timeout for the permission prompt when MCP_TOOL_TIMEOUT is set, and that the bridge waits too.
const LONG_MS = 6 * 60_000;
test('live agent: an approval answered after 6 minutes still lands', { timeout: LONG_MS + 300_000, skip: skip || (process.env.ENTWINE_LIVE_LONG ? false : 'set ENTWINE_LIVE_LONG=1 to run the 6-minute wait') }, async () => {
  hub.requests.length = 0;
  hub.policy = () => null; // hold
  const started = Date.now();
  let answered = false;
  const timer = setInterval(() => {
    if (answered || !hub.requests.length || Date.now() - started < LONG_MS) return;
    answered = true;
    const res = hub.held.at(-1);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ behavior: 'allow', updatedInput: hub.requests.at(-1).input }));
  }, 1000);
  try {
    const r = await runClaude({ resume: false, session: crypto.randomUUID(), prompt: 'Create the file late.txt containing exactly late-ok. Use the Write tool. If a hook blocks it, follow the hook\'s instructions and retry.' });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(answered, 'the approval was held for 6 minutes');
    assert.equal(fs.readFileSync(path.join(cwd, 'late.txt'), 'utf8').trim(), 'late-ok');
  } finally { clearInterval(timer); }
});
