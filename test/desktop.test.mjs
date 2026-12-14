// The engine seam, the local server and Claude launch resolution: what the desktop app stands on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Transcript } from '../src/transcript.mjs';
import { Orchestrator } from '../src/orchestrator.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { Engine } from '../src/engine.mjs';
import { startServer } from '../src/server.mjs';
import { resolveClaude, shimTarget } from '../src/providers/claude-bin.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'duet-desk-'));
const mocks = () => ({ claude: new MockProvider('claude', { delayMs: 1 }), grok: new MockProvider('grok', { delayMs: 1 }) });
const fakeKeychain = (problem = null) => ({ backend: 'fake', v: null, unavailable: () => problem, set(_n, v) { this.v = v; }, get() { return this.v; } });
const engine = (o = {}) => new Engine({ providers: mocks(), home: tmp(), keychain: fakeKeychain(), ...o });
const idle = (e) => new Promise((r) => { const f = (t, d) => { if (t === 'busy' && !d.busy) { e.off('event', f); r(); } }; e.on('event', f); });

// ---- engine seam ------------------------------------------------------------------------------

test('headless orchestrator (out: null) emits lane events in order and draws nothing', async () => {
  const t = new Transcript();
  const o = new Orchestrator({ providers: mocks(), transcript: t, out: null });
  const seen = [];
  for (const ev of ['lanes:start', 'lane:delta', 'lane:end', 'lanes:end']) o.on(ev, (d) => seen.push([ev, d.name ?? '']));
  t.on('append', (e) => seen.push(['append', e.author]));
  await o.say('hi', ['claude', 'grok']);
  const kinds = seen.map(([k]) => k);
  assert.equal(kinds[0], 'append'); // the user's message
  assert.equal(kinds[1], 'lanes:start');
  assert.ok(kinds.includes('lane:delta'));
  assert.ok(kinds.indexOf('lanes:end') > kinds.lastIndexOf('lane:end'));
  // committed turns arrive after the lanes close, in fixed order
  assert.deepEqual(seen.filter(([k]) => k === 'append').map(([, a]) => a), ['user', 'claude', 'grok']);
  assert.equal(o.view, null);
});

test('engine: ask streams events, refuses a second command while busy, then accepts again', async () => {
  const e = engine();
  const types = [];
  e.on('event', (t) => types.push(t));
  const done = idle(e);
  assert.deepEqual(e.ask('hello', 'both'), { started: 'ask' });
  assert.throws(() => e.ask('again'), (err) => err.status === 409);
  await done;
  assert.ok(types.includes('lane:delta') && types.includes('append'));
  assert.equal(e.transcript.events.filter((x) => x.author !== 'user').length, 2);
  assert.ok(fs.existsSync(e.transcript.file), 'session is saved to disk');
  const d2 = idle(e);
  e.ask('one', 'grok');
  await d2;
  assert.equal(e.transcript.events.at(-1).author, 'grok');
});

test('engine: input is validated before anything runs', () => {
  const e = engine();
  assert.throws(() => e.ask('x', 'gemini'), (err) => err.status === 400);
  assert.throws(() => e.ask('   '), (err) => err.status === 400);
  assert.throws(() => e.collab('t', 9), (err) => err.status === 400);
  assert.throws(() => e.collab('t', 1.5), (err) => err.status === 400);
  assert.equal(e.busy, false);
});

test('engine: failures arrive as a failure event and the engine goes idle', async () => {
  const p = mocks();
  p.claude.stream = async function* () { throw new Error('claude exploded'); }; // eslint-disable-line require-yield
  p.grok.stream = p.claude.stream;
  const e = new Engine({ providers: p, home: tmp(), keychain: fakeKeychain() });
  const fails = [];
  e.on('event', (t, d) => { if (t === 'lane:error') fails.push(d.message); });
  const done = idle(e);
  e.ask('hi');
  await done;
  assert.equal(e.busy, false);
  assert.ok(fails.some((m) => /claude exploded/.test(m)));
});

test('engine: sessions list, reopen by name, and refuse paths outside the sessions folder', async () => {
  const e = engine();
  const done = idle(e);
  e.ask('first question here');
  await done;
  const name = path.basename(e.transcript.file);
  e.open(null);
  const list = e.sessions();
  assert.equal(list[0].name, name);
  assert.equal(list[0].title, 'first question here');
  assert.equal(list[0].turns, 2);
  e.open(name);
  assert.equal(e.transcript.events.length, 3);
  for (const bad of ['../x.jsonl', '..\\x.jsonl', '/etc/passwd', 'a/b.jsonl', 'x.txt']) assert.throws(() => e.open(bad), (err) => err.status === 400, bad);
  assert.throws(() => e.open('nope.jsonl'), (err) => err.status === 404);
});

test('engine: keys go to the keychain only; key IDs and keychain-less machines are refused', () => {
  const kc = fakeKeychain();
  const e = engine({ keychain: kc });
  assert.throws(() => e.setKey('1b2c3d4e-0000-4000-8000-123456789abc'), /key ID/);
  assert.equal(kc.v, null);
  assert.equal(e.setKey('xai-secret').stored, 'fake');
  assert.equal(kc.v, 'xai-secret');
  assert.ok(!fs.existsSync(e.configFile) || !fs.readFileSync(e.configFile, 'utf8').includes('xai-secret'), 'never written to a file');
  const e2 = engine({ keychain: fakeKeychain('no secret service') });
  assert.throws(() => e2.setKey('xai-secret'), (err) => err.status === 503 && /plaintext/.test(err.message));
});

test('engine: settings persist to config.json (no secrets) and apply to the budget and models', () => {
  const home = tmp();
  const e = engine({ home });
  e.setSettings({ vault: '/vault', maxUsd: '0.5', grokModel: 'grok-x', claudeModel: 'some-model' });
  assert.equal(e.budget.maxUsd, 0.5);
  assert.equal(e.providers.grok.model, 'grok-x');
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(saved, { vault: '/vault', maxUsd: 0.5, grokModel: 'grok-x', claudeModel: 'some-model' });
  e.setSettings({ maxUsd: null, claudeModel: '' });
  assert.equal(e.budget.maxUsd, Infinity);
  assert.equal(e.providers.claude.model, null);
  assert.throws(() => e.setSettings({ maxUsd: -1 }), (err) => err.status === 400);
  const again = new Engine({ providers: mocks(), home, keychain: fakeKeychain() });
  assert.equal(again.config.vault, '/vault');
});

// ---- server -----------------------------------------------------------------------------------

function req(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (body !== undefined) r.write(typeof body === 'string' ? body : JSON.stringify(body));
    r.end();
  });
}

test('server: token gate, cookie handoff, host and origin checks, JSON only', async (t) => {
  const s = await startServer({ engine: engine() });
  t.after(() => s.close());
  const auth = { authorization: `Bearer ${s.token}` };
  assert.equal((await req(s.port)).status, 401);
  assert.equal((await req(s.port, { path: '/api/state' })).status, 401);
  assert.equal((await req(s.port, { path: '/app?k=wrong' })).status, 401);
  const handoff = await req(s.port, { path: `/app?k=${s.token}` });
  assert.equal(handoff.status, 302);
  assert.match(handoff.headers['set-cookie'][0], /duet_token=.+; HttpOnly; SameSite=Strict/);
  const cookie = handoff.headers['set-cookie'][0].split(';')[0];
  const page = await req(s.port, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  assert.doesNotMatch(page.body, /<script>(?!<\/)/, 'no inline script');
  assert.equal((await req(s.port, { path: '/api/state', headers: auth })).status, 200);
  // DNS rebinding: right token, wrong Host
  assert.equal((await req(s.port, { path: '/api/state', headers: { ...auth, host: 'attacker.example:80' } })).status, 421);
  // cross-site POST
  const post = (h, body = { text: 'hi' }) => req(s.port, { method: 'POST', path: '/api/ask', headers: { ...auth, 'content-type': 'application/json', ...h }, body });
  assert.equal((await post({ origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post({}, '{bad')).status, 400);
  assert.equal((await post({}, { text: 'x'.repeat(1.1 * (1 << 20)) })).status, 413);
  assert.equal((await post({ origin: `http://127.0.0.1:${s.port}` })).status, 200);
});

test('server: the event stream carries state, then a run live', async (t) => {
  const e = engine();
  const s = await startServer({ engine: e });
  t.after(() => s.close());
  const got = [];
  await new Promise((resolve, reject) => {
    const r = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { host: `127.0.0.1:${s.port}`, authorization: `Bearer ${s.token}` } }, (res) => {
      let buf = '';
      res.on('data', async (c) => {
        buf += c;
        for (const m of buf.matchAll(/^event: (\S+)$/gm)) if (!got.includes(m[1])) got.push(m[1]);
        if (got.length === 1) {
          const done = idle(e);
          await req(s.port, { method: 'POST', path: '/api/ask', headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/json' }, body: { text: 'hi', to: 'claude' } });
          await done;
          setTimeout(() => { r.destroy(); resolve(); }, 20);
        }
      });
    });
    r.on('error', (err) => (err.code === 'ECONNRESET' ? resolve() : reject(err)));
  });
  assert.equal(got[0], 'state');
  for (const k of ['busy', 'lanes:start', 'lane:delta', 'lane:end', 'lanes:end', 'append']) assert.ok(got.includes(k), k);
});

// ---- finding claude ---------------------------------------------------------------------------

const NPM_SHIM = `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n`;

test('shimTarget reads the real program out of an npm .cmd shim', () => {
  assert.equal(shimTarget(NPM_SHIM, 'C:\\Users\\me\\AppData\\Roaming\\npm'), 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js');
  assert.equal(shimTarget('@"%~dp0\\node_modules\\x\\claude.exe" %*', 'C:\\n'), 'C:\\n\\node_modules\\x\\claude.exe');
  assert.equal(shimTarget('echo nothing here', 'C:\\n'), null);
});

test('resolveClaude: Windows .exe on PATH runs directly', () => {
  const files = new Set(['C:\\Tools\\claude.exe']);
  const r = resolveClaude({ platform: 'win32', env: { PATH: 'C:\\Windows;C:\\Tools' }, home: 'C:\\Users\\me', exists: (f) => files.has(f) });
  assert.deepEqual([r.command, r.prefix], ['C:\\Tools\\claude.exe', []]);
});

test('resolveClaude: Windows npm .cmd shim runs its cli.js with Node, or with Electron as Node', () => {
  const shim = 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd';
  const base = { platform: 'win32', env: { PATH: 'C:\\Users\\me\\AppData\\Roaming\\npm' }, home: 'C:\\Users\\me', exists: (f) => f === shim, read: () => NPM_SHIM };
  const cli = resolveClaude({ ...base, execPath: 'C:\\node\\node.exe', electron: false });
  assert.equal(cli.command, 'C:\\node\\node.exe');
  assert.match(cli.prefix[0], /claude-code\\cli\.js$/);
  assert.deepEqual(cli.env, {});
  const app = resolveClaude({ ...base, execPath: 'C:\\Program Files\\duet\\duet.exe', electron: true });
  assert.equal(app.command, 'C:\\Program Files\\duet\\duet.exe');
  assert.deepEqual(app.env, { ELECTRON_RUN_AS_NODE: '1' });
  // found via %APPDATA% even with an empty PATH (Start-menu launch)
  const gui = resolveClaude({ ...base, env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' } });
  assert.equal(gui.via, shim);
});

test('resolveClaude: a desktop app with a bare PATH still finds the native installer location', () => {
  const r = resolveClaude({ platform: 'darwin', env: { PATH: '/usr/bin:/bin' }, home: '/Users/me', exists: (f) => f === '/Users/me/.local/bin/claude' });
  assert.equal(r.command, '/Users/me/.local/bin/claude');
  assert.equal(r.source, 'known location');
});

test('resolveClaude: DUET_CLAUDE_BIN wins; nothing found falls back to "claude" and says so', () => {
  assert.equal(resolveClaude({ platform: 'linux', env: { DUET_CLAUDE_BIN: 'my-claude', PATH: '/x' }, exists: () => false }).command, 'my-claude');
  const none = resolveClaude({ platform: 'linux', env: { PATH: '/x' }, home: '/h', exists: () => false });
  assert.equal(none.command, 'claude');
  assert.equal(none.missing, true);
});

// ---- hub step 1: projects and threads ---------------------------------------------------------

const projectDir = () => { const d = path.join(tmp(), 'proj é'); fs.mkdirSync(d); return d; };

test('engine: a project thread writes under projects/<id>/threads and reports its project', async () => {
  const home = tmp();
  const e = engine({ home });
  e.createProject({ name: 'My App', folder: projectDir() });
  e.openThread('my-app', null);
  const done = idle(e);
  e.ask('hello project');
  await done;
  assert.equal(path.dirname(e.transcript.file), path.join(home, 'projects', 'my-app', 'threads'));
  assert.equal(e.state().project, 'my-app');
  assert.equal(e.state().thread, path.basename(e.transcript.file, '.jsonl'));
  assert.equal(e.threads('my-app')[0].title, 'hello project');
});

test('engine: open(null) still starts a Chats thread in sessions/, and launching creates no empty file', async () => {
  const home = tmp();
  const e = engine({ home });
  assert.equal(e.state().project, 'chats');
  assert.equal(fs.existsSync(path.join(home, 'sessions')) ? fs.readdirSync(path.join(home, 'sessions')).length : 0, 0);
  const done = idle(e);
  e.ask('legacy style');
  await done;
  assert.equal(path.dirname(e.transcript.file), path.join(home, 'sessions'));
});

test('engine: switching threads while a turn runs is refused with 409', async () => {
  const e = engine();
  e.createProject({ name: 'p', folder: projectDir() });
  const done = idle(e);
  e.ask('busy now');
  assert.throws(() => e.openThread('p', null), (err) => err.status === 409);
  await done;
});

test('engine: a thread with a torn last line still opens', () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, 'sessions', '2026-01-01T00-00-00.jsonl'), JSON.stringify({ author: 'user', text: 'q' }) + '\n{"author":"cla');
  const e = engine({ home });
  e.openThread('chats', '2026-01-01T00-00-00');
  assert.equal(e.transcript.events.length, 1);
});

test('server: project and thread routes, with unsafe ids refused and the token required', async (t) => {
  const e = engine();
  const s = await startServer({ engine: e });
  t.after(() => s.close());
  const auth = { authorization: `Bearer ${s.token}` };
  const json = { ...auth, 'content-type': 'application/json' };
  assert.equal((await req(s.port, { path: '/api/projects' })).status, 401);
  const made = await req(s.port, { method: 'POST', path: '/api/projects', headers: json, body: { name: 'Site', folder: projectDir() } });
  assert.equal(made.status, 200);
  assert.equal(JSON.parse(made.body).id, 'site');
  assert.deepEqual(JSON.parse((await req(s.port, { path: '/api/projects', headers: auth })).body).map((p) => p.id), ['chats', 'site']);
  assert.equal((await req(s.port, { method: 'POST', path: '/api/projects', headers: json, body: { name: 'x', folder: 'rel' } })).status, 400);
  assert.equal((await req(s.port, { path: '/api/threads?project=..%2Fx', headers: auth })).status, 400);
  assert.equal((await req(s.port, { path: '/api/threads?project=site', headers: auth })).status, 200);
  const opened = await req(s.port, { method: 'POST', path: '/api/thread/open', headers: json, body: { project: 'site', thread: null } });
  assert.equal(opened.status, 200);
  assert.equal(JSON.parse(opened.body).project, 'site');
  assert.equal((await req(s.port, { method: 'POST', path: '/api/thread/open', headers: json, body: { project: 'site', thread: '../../x' } })).status, 400);
  const av = await req(s.port, { path: '/avatars.js', headers: auth });
  assert.equal(av.status, 200);
  assert.match(av.headers['content-type'], /javascript/);
  assert.match(av.headers['content-security-policy'], /script-src 'self'/);
});

test('ui: the page loads the avatars and app modules, with no inline style or script (CSP)', async (t) => {
  const s = await startServer({ engine: engine() });
  t.after(() => s.close());
  const page = await req(s.port, { headers: { authorization: `Bearer ${s.token}` } });
  assert.match(page.body, /<script type="module" src="\/app\.js"><\/script>/);
  assert.match(page.body, /href="\/avatars\.js"/);
  assert.doesNotMatch(page.body, /\sstyle=/, 'inline style attributes are blocked by the CSP');
  assert.doesNotMatch(page.body, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline script');
  const app = await req(s.port, { path: '/app.js', headers: { authorization: `Bearer ${s.token}` } });
  assert.match(app.body, /import \{ createAvatar \} from '\/avatars\.js'/);
});

test('ui: Enter in the New project dialog creates the project (Create is the form\'s default button)', async (t) => {
  const s = await startServer({ engine: engine() });
  t.after(() => s.close());
  const page = (await req(s.port, { headers: { authorization: `Bearer ${s.token}` } })).body;
  const dlg = page.slice(page.indexOf('<dialog id="projectDlg">'), page.indexOf('</dialog>', page.indexOf('<dialog id="projectDlg">')));
  const firstSubmit = dlg.match(/<button(?![^>]*type="button")[^>]*>/)?.[0] ?? '';
  assert.match(firstSubmit, /id="createProject"/);
});
