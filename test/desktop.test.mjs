// The engine seam, the local server and Claude launch resolution: what the desktop app stands on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { Transcript } from '../src/transcript.mjs';
import { Orchestrator } from '../src/orchestrator.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { Engine } from '../src/engine.mjs';
import { startServer } from '../src/server.mjs';
import { resolveClaude, shimTarget } from '../src/providers/claude-bin.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-desk-'));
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

test('engine: keys go to the keychain only; key IDs and keychain-less machines are refused', async () => {
  const kc = fakeKeychain();
  const e = engine({ keychain: kc });
  await assert.rejects(e.setKey({ value: '1b2c3d4e-0000-4000-8000-123456789abc' }), /key ID/);
  assert.equal(kc.v, null);
  assert.equal((await e.setKey({ value: 'xai-secret' })).stored, 'fake');
  assert.equal(kc.v, 'xai-secret');
  assert.ok(!fs.existsSync(e.configFile) || !fs.readFileSync(e.configFile, 'utf8').includes('xai-secret'), 'never written to a file');
  const e2 = engine({ keychain: fakeKeychain('no secret service') });
  await assert.rejects(e2.setKey({ value: 'xai-secret' }), (err) => err.status === 503 && /plaintext/.test(err.message));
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
  assert.equal(e.providers.claude.model, 'mock-claude', 'back to what it was before the user chose');
  assert.throws(() => e.setSettings({ maxUsd: -1 }), (err) => err.status === 400);
  const again = new Engine({ providers: mocks(), home, keychain: fakeKeychain() });
  assert.equal(again.config.vault, '/vault');
});

test('engine: the theme setting is system, light or dark, saved to config.json', () => {
  const home = tmp();
  const e = engine({ home });
  assert.equal(e.state().settings.theme, 'system');
  e.setSettings({ theme: 'dark' });
  assert.equal(e.state().settings.theme, 'dark');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).theme, 'dark');
  e.setSettings({ theme: 'system' });
  assert.equal(e.config.theme, undefined, 'system is the default, so nothing is stored');
  assert.throws(() => e.setSettings({ theme: 'neon' }), (err) => err.status === 400);
});

// ---- server -----------------------------------------------------------------------------------

function req(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => { chunks.push(c); });
      res.on('end', () => { const bytes = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: res.headers, body: bytes.toString('utf8'), bytes }); });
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
  assert.match(handoff.headers['set-cookie'][0], /entwine_token=.+; HttpOnly; SameSite=Strict/);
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
  const app = resolveClaude({ ...base, execPath: 'C:\\Program Files\\entwine\\entwine.exe', electron: true });
  assert.equal(app.command, 'C:\\Program Files\\entwine\\entwine.exe');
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

test('resolveClaude: ENTWINE_CLAUDE_BIN wins; nothing found falls back to "claude" and says so', () => {
  assert.equal(resolveClaude({ platform: 'linux', env: { ENTWINE_CLAUDE_BIN: 'my-claude', PATH: '/x' }, exists: () => false }).command, 'my-claude');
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

test('engine: switching threads while a turn runs lets it finish in its own thread', async () => {
  const e = engine();
  e.createProject({ name: 'p', folder: projectDir() });
  const done = idle(e);
  e.ask('busy now');
  const { file } = e.transcript;
  assert.equal(e.openThread('p', null).busy, true);
  await new Promise(setImmediate); // the question is written
  assert.deepEqual(e.threads('chats').map((x) => [x.title, x.status]), [['busy now', 'running']], 'still in the sidebar before its first answer');
  await done;
  assert.deepEqual(e.transcript.events, [], 'nothing lands in the thread that is open now');
  assert.deepEqual(Transcript.open(file).events.map((x) => x.author), ['user', 'claude', 'grok']);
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

test('ui: the page opens in the saved theme (no flash), and follows the system when none is saved', async (t) => {
  const e = engine();
  const s = await startServer({ engine: e });
  t.after(() => s.close());
  const auth = { authorization: `Bearer ${s.token}` };
  assert.match((await req(s.port, { headers: auth })).body, /<html lang="en">/);
  e.setSettings({ theme: 'light' });
  assert.match((await req(s.port, { headers: auth })).body, /<html lang="en" data-theme="light">/);
  assert.match(fs.readFileSync(new URL('../ui/style.css', import.meta.url), 'utf8'), /\[data-theme=light\]\{color-scheme:light\}/);
});

test('ui: the Geist fonts are served byte for byte and used by the stylesheet', async (t) => {
  const s = await startServer({ engine: engine() });
  t.after(() => s.close());
  for (const name of ['Geist', 'GeistMono']) {
    const r = await req(s.port, { path: `/fonts/${name}.woff2`, headers: { authorization: `Bearer ${s.token}` } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'font/woff2');
    assert.ok(r.bytes.equals(fs.readFileSync(new URL(`../ui/fonts/${name}.woff2`, import.meta.url))), `${name} arrives intact`);
  }
  const css = fs.readFileSync(new URL('../ui/style.css', import.meta.url), 'utf8');
  assert.match(css, /@font-face\{font-family:Geist;src:url\(\/fonts\/Geist\.woff2\)/);
  assert.match(css, /--sans:Geist,/);
  assert.match(css, /body\{[^}]*font:[^;]*var\(--sans\)/);
});

test('ui: the theme button cycles System, Light, Dark and is wired into the page', async (t) => {
  const { nextTheme, themeLabel } = await import('../ui/theme.js');
  assert.deepEqual(['system', 'light', 'dark', 'junk'].map(nextTheme), ['light', 'dark', 'system', 'light']);
  assert.equal(themeLabel('system'), 'Theme: System');
  const s = await startServer({ engine: engine() });
  t.after(() => s.close());
  const auth = { authorization: `Bearer ${s.token}` };
  assert.match((await req(s.port, { headers: auth })).body, /<button id="themeBtn"/);
  assert.match((await req(s.port, { path: '/app.js', headers: auth })).body, /from '\/theme\.js'/);
  assert.equal((await req(s.port, { path: '/theme.js', headers: auth })).status, 200);
});

// ---- work threads: the agent lane behind the server (hub step 2) ------------------------------

/** A runTask that starts, reports init, and holds until stopped. `runs` keeps each run's options. */
function holdingRuns() {
  const runs = [];
  const runTask = (opts) => {
    let stopped; const gone = new Promise((r) => { stopped = r; });
    const run = { opts, stopCalls: 0 };
    runs.push(run);
    async function* events() {
      yield { type: 'init', sessionId: opts.sessionId, model: 'm', tools: [], mcpServers: [], billed: false };
      await gone;
      yield { type: 'exit', code: null, stderr: '' };
    }
    return { events: events(), stop: async () => { run.stopCalls++; stopped(); } };
  };
  return { runs, runTask };
}
const waitFor = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); }
};

async function workServer(t) {
  const fake = holdingRuns();
  const e = engine({ runTask: fake.runTask });
  const s = await startServer({ engine: e });
  t.after(() => s.close());
  const json = { authorization: `Bearer ${s.token}`, 'content-type': 'application/json' };
  const post = (p, body, headers = json) => req(s.port, { method: 'POST', path: p, headers, body });
  e.createProject({ name: 'Site', folder: projectDir() });
  e.setProjectAuto({ project: 'site', on: false }); // these tests are about the approvals
  return { e, s, json, post, fake };
}

test('server: /agent/approve refuses no token, the UI token, a wrong token, and any request with an Origin; a running agent\'s token waits for the user\'s answer', async (t) => {
  const { e, s, post, fake } = await workServer(t);
  const opened = await post('/api/thread/new-work', { project: 'site' });
  assert.equal(opened.status, 200);
  assert.equal(JSON.parse(opened.body).kind, 'work');
  assert.equal((await post('/api/work', { text: 'make a file' })).status, 200);
  const token = (await waitFor(() => fake.runs[0])).opts.approve.token;
  assert.equal(fake.runs[0].opts.approve.url, `${s.origin}/agent/approve`);
  const ask = { tool_name: 'Write', input: { file_path: 'a.txt', content: 'hi' }, tool_use_id: 't1' };
  const approve = (headers) => post('/agent/approve', ask, { 'content-type': 'application/json', ...headers });
  assert.equal((await approve({})).status, 401);
  assert.equal((await approve({ authorization: `Bearer ${s.token}` })).status, 401, 'the UI token is not an agent token');
  assert.equal((await approve({ authorization: `Bearer ${'x'.repeat(token.length)}` })).status, 401);
  assert.equal((await approve({ authorization: `Bearer ${token}`, origin: `http://127.0.0.1:${s.port}` })).status, 403);
  const held = approve({ authorization: `Bearer ${token}` });
  const pending = await waitFor(() => e.state().agent?.pending?.[0]);
  assert.equal(pending.tool, 'Write');
  assert.equal(e.state().agent.status, 'waiting');
  assert.equal((await post('/api/approval', { id: 'nope', decision: 'allow' })).status, 404);
  assert.equal((await post('/api/approval', { id: pending.id, decision: 'maybe' })).status, 400);
  assert.equal((await post('/api/approval', { id: pending.id, decision: 'allow' })).status, 200);
  const answered = await held;
  assert.equal(answered.status, 200);
  assert.deepEqual(JSON.parse(answered.body), { behavior: 'allow', updatedInput: ask.input });
});

test('server: work routes need the UI token; /api/work on a chat thread is 409; a work thread on a folder-missing project is 409', async (t) => {
  const { e, s, post } = await workServer(t);
  const bare = { 'content-type': 'application/json' };
  for (const p of ['/api/thread/new-work', '/api/work', '/api/agent/stop', '/api/approval']) assert.equal((await post(p, {}, bare)).status, 401, p);
  assert.equal(e.state().kind, 'chat');
  assert.equal((await post('/api/work', { text: 'x' })).status, 409);
  const gone = projectDir();
  e.createProject({ name: 'Gone', folder: gone });
  fs.rmSync(gone, { recursive: true });
  assert.equal((await post('/api/thread/new-work', { project: 'gone' })).status, 409);
  assert.equal((await post('/api/thread/new-work', { project: 'chats' })).status, 400);
  assert.equal((await post('/api/agent/stop', {})).status, 200, 'stopping nothing is fine');
  assert.ok(s.port);
});

test('server: close() waits for agents to stop and denies pending approvals', async (t) => {
  const { s, post, fake } = await workServer(t);
  await post('/api/thread/new-work', { project: 'site' });
  await post('/api/work', { text: 'go' });
  const token = (await waitFor(() => fake.runs[0])).opts.approve.token;
  const held = post('/agent/approve', { tool_name: 'Bash', input: { command: 'ls' } }, { 'content-type': 'application/json', authorization: `Bearer ${token}` });
  await new Promise((r) => setTimeout(r, 50));
  await s.close();
  assert.equal(fake.runs[0].stopCalls, 1);
  const r = await held;
  assert.deepEqual(JSON.parse(r.body), { behavior: 'deny', message: 'the app closed' });
});

test('engine: a work thread reopens as a work thread, lists with its task as the title, and chat commands are refused in it', async () => {
  const fake = holdingRuns();
  const e = engine({ runTask: fake.runTask });
  e.createProject({ name: 'Site', folder: projectDir() });
  const st = e.newWorkThread('site');
  assert.equal(st.kind, 'work');
  await e.work('fix the build');
  assert.throws(() => e.ask('hi'), (err) => err.status === 409);
  await e.stopAgent();
  assert.equal(e.state().agent.status, 'stopped');
  e.openThread('site', null);
  assert.equal(e.state().kind, 'chat');
  const listed = e.threads('site').find((x) => x.id === st.thread);
  assert.deepEqual({ kind: listed.kind, title: listed.title }, { kind: 'work', title: 'fix the build' });
  e.openThread('site', st.thread);
  assert.equal(e.state().kind, 'work');
  assert.equal(e.transcript, e.agents.transcript('site', st.thread), 'one writer per work thread');
  await e.shutdown();
});

test('ui: + Work is live and the work view has approval and pause controls', async (t) => {
  const s = await startServer({ engine: engine() });
  t.after(() => s.close());
  const auth = { authorization: `Bearer ${s.token}` };
  const page = (await req(s.port, { headers: auth })).body;
  const app = (await Promise.all(['/app.js', '/thread.js', '/cards.js'].map((p) => req(s.port, { path: p, headers: auth })))).map((r) => r.body).join('\n');
  assert.doesNotMatch(app, /Coming in the next update/, 'the old disabled placeholder is gone');
  assert.match(app, /data-work="/, '+ Work opens a work thread for its project');
  assert.doesNotMatch(app, /data-work="[^"]*"[^>]*disabled/);
  for (const route of ['/api/thread/new-work', '/api/work', '/api/approval', '/api/agent/stop']) assert.ok(app.includes(route), route);
  for (const label of ['Allow', 'Deny', 'Run anyway once', 'Raise cap', 'Paused at the spending cap', ' a task…', ' + unknown', 'costUnknown', 'memberAvatar(work)', 'cost unknown']) assert.ok(app.includes(label) || page.includes(label), label);
  for (const ev of ['agent-status', 'approval']) assert.ok(app.includes(`'${ev}'`), `listens for ${ev}`);
  assert.doesNotMatch(app, /\sstyle=/, 'no inline style in generated markup');
  assert.doesNotMatch(page, /\sstyle=/);
  assert.doesNotMatch(page, /<script(?![^>]*\bsrc=)[^>]*>/);
});

test('ui: the approval card module is served as a script with the CSP', async (t) => {
  const s = await startServer({ engine: engine() });
  t.after(() => s.close());
  const r = await req(s.port, { path: '/cards.js', headers: { authorization: `Bearer ${s.token}` } });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /javascript/);
  assert.match(r.body, /export function approvalBody/);
});

// ---- hub step 3: Activity and the approvals queue ----------------------------------------------

/** A held approval from the latest run (the bridge's side, without HTTP). */
async function holdApproval(e, fake, tool, input) {
  const run = await waitFor(() => fake.runs.at(-1));
  const key = await waitFor(() => e.agents.authorize(run.opts.approve.token));
  const decision = e.agents.approve(key, { tool_name: tool, input, tool_use_id: 't' });
  await waitFor(() => e.agents.pendingApprovals().length);
  return decision;
}

test('engine: a tool call or file change in a thread that isn\'t open tells Activity to refresh', () => {
  const e = engine();
  e.createProject({ name: 'Site', folder: projectDir() });
  const { thread } = e.newWorkThread('site');
  e.openThread('site', null); // a chat thread is open now
  const frames = [];
  e.on('event', (type, d) => { if (type === 'agent-activity') frames.push(d); });
  const t = e.agents.transcript('site', thread);
  t.append('claude', '', { type: 'tool:call', toolUseId: 'x', name: 'Bash', input: { command: 'ls' } });
  t.append('claude', '', { type: 'file:change', path: 'a', tool: 'Write' });
  t.append('claude', 'thinking out loud', { type: 'agent:text' });
  assert.deepEqual(frames, [{ project: 'site', thread }, { project: 'site', thread }], 'tool calls and file changes only');
});

test('server: /api/activity lists rows and the approvals queue', async (t) => {
  const { e, s, json, post, fake } = await workServer(t);
  const thread = JSON.parse((await post('/api/thread/new-work', { project: 'site' })).body).thread;
  await post('/api/work', { text: 'make a file' });
  const held = holdApproval(e, fake, 'Write', { file_path: 'a.txt', content: 'hi' });
  await waitFor(() => e.agents.pendingApprovals().length);
  const a = JSON.parse((await req(s.port, { path: '/api/activity', headers: json })).body);
  assert.equal(a.rows.length, 1);
  assert.deepEqual({ project: a.rows[0].project, thread: a.rows[0].thread, status: a.rows[0].status, step: a.rows[0].step }, { project: 'site', thread, status: 'waiting', step: 'approve Write' });
  assert.equal(a.approvals.length, 1);
  assert.equal(a.approvals[0].tool, 'Write');
  assert.equal(a.approvals[0].always, false);
  assert.equal(typeof a.budget.summary, 'string');
  assert.equal(e.state().pendingTotal, 1);
  await e.shutdown();
  await held;
});

test('server: Stop from Activity stops another thread than the open one', async (t) => {
  const { e, post, fake } = await workServer(t);
  const first = JSON.parse((await post('/api/thread/new-work', { project: 'site' })).body).thread;
  await post('/api/work', { text: 'long task' });
  await waitFor(() => fake.runs[0]);
  e.createProject({ name: 'Two', folder: projectDir() });
  await post('/api/thread/new-work', { project: 'two' }); // now a different thread is open
  const r = await post('/api/agent/stop', { project: 'site', thread: first });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), { stopped: true });
  assert.equal(fake.runs[0].stopCalls, 1);
  assert.deepEqual(JSON.parse((await post('/api/agent/stop', { project: 'site', thread: first })).body), { stopped: false }, 'already ended: no error');
  assert.equal((await post('/api/agent/stop', { project: 'site', thread: 'nope' })).status, 404);
});

test('server: an approval can be answered with always, and always on a Write is a 400', async (t) => {
  const { e, post, fake } = await workServer(t);
  const thread = JSON.parse((await post('/api/thread/new-work', { project: 'site' })).body).thread;
  await post('/api/work', { text: 'test it' });
  const bash = holdApproval(e, fake, 'Bash', { command: 'npm test' });
  const [b] = await waitFor(() => e.agents.pendingApprovals().length && e.agents.pendingApprovals());
  assert.equal(e.state().agent.pending[0].always, true);
  assert.equal((await post('/api/approval', { id: b.id, decision: 'always' })).status, 200);
  assert.equal((await bash).behavior, 'allow');
  const write = holdApproval(e, fake, 'Write', { file_path: 'a.txt', content: 'x' });
  const [w] = await waitFor(() => e.agents.pendingApprovals().length && e.agents.pendingApprovals());
  assert.equal((await post('/api/approval', { id: w.id, decision: 'always' })).status, 400);
  assert.equal((await post('/api/approval', { id: w.id, decision: 'deny' })).status, 200);
  assert.equal((await write).behavior, 'deny');
  assert.equal((await post('/api/approval/rules/clear', { project: 'site', thread })).status, 200);
  await e.shutdown();
});

test('ui: the Activity view module is served and the sidebar has an Activity button', async (t) => {
  const s = await startServer({ engine: engine() });
  t.after(() => s.close());
  const auth = { authorization: `Bearer ${s.token}` };
  const page = (await req(s.port, { headers: auth })).body;
  assert.match(page, /<button id="activityBtn"/);
  assert.match(page, /<section id="activity"/);
  const mod = await req(s.port, { path: '/activity.js', headers: auth });
  assert.equal(mod.status, 200);
  assert.match(mod.headers['content-type'], /javascript/);
  assert.match((await req(s.port, { path: '/app.js', headers: auth })).body, /from '\/activity\.js'/);
});

// ---- step 4: choosing the agent for a work thread ----
test('engine: a work thread for an unknown agent is 400; for Grok without a key it is 409 and says why', async (t) => {
  const { e, post } = await workServer(t);
  assert.throws(() => e.newWorkThread('site', { agent: 'nobody' }), (err) => err.status === 400);
  assert.throws(() => e.newWorkThread('site', { agent: 'grok' }), (err) => err.status === 409 && /Grok isn't signed in/.test(err.message));
  const r = await post('/api/thread/new-work', { project: 'site', agent: 'grok' });
  assert.equal(r.status, 409);
  assert.match(r.body, /Grok isn't signed in/);
  e.providers.grok.apiKey = 'xai-set-in-this-test';
  const ok = await post('/api/thread/new-work', { project: 'site', agent: 'grok' });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).events[0].meta.agent, 'grok');
  const dflt = await post('/api/thread/new-work', { project: 'site' });
  assert.equal(JSON.parse(dflt.body).events[0].meta.agent, 'claude');
});

test('engine: state lists the agents from the registry, with no two-model branch', () => {
  const lane = (id, why = null) => [id, { id, label: id.toUpperCase(), available: () => why, runTask: () => { throw new Error('not run'); } }];
  const e = engine({ lanes: new Map([lane('claude'), lane('grok', 'Grok needs a key'), lane('gemini')]) });
  assert.deepEqual(e.state().agents, [
    { id: 'claude', label: 'CLAUDE', available: true, why: null },
    { id: 'grok', label: 'GROK', available: false, why: 'Grok needs a key' },
    { id: 'gemini', label: 'GEMINI', available: true, why: null },
  ]);
  e.createProject({ name: 'Site', folder: projectDir() });
  assert.equal(e.newWorkThread('site', { agent: 'gemini' }).events[0].meta.agent, 'gemini');
});

// ---- step 5: tandem work threads ----
test('engine: new-work takes a list of agents and refuses an unknown, duplicate or unavailable one', async (t) => {
  const { e, post } = await workServer(t);
  for (const agents of [[], ['claude', 'claude'], ['claude', 'nobody']]) {
    assert.throws(() => e.newWorkThread('site', { agents }), (err) => err.status === 400, JSON.stringify(agents));
  }
  assert.throws(() => e.newWorkThread('site', { agents: ['claude', 'grok'] }), (err) => err.status === 409 && /Grok isn't signed in/.test(err.message));
  e.providers.grok.apiKey = 'xai-set-in-this-test';
  const r = await post('/api/thread/new-work', { project: 'site', agents: ['claude', 'grok'] });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body).events[0].meta.members, ['claude', 'grok']);
  assert.equal((await post('/api/thread/new-work', { project: 'site', agents: 'claude' })).status, 400, 'agents must be a list');
  assert.equal(JSON.parse((await post('/api/thread/new-work', { project: 'site', agent: 'grok' })).body).events[0].meta.agent, 'grok', 'the old single agent still works');
});

// ---- step 5: routes for tandem diffs, merges, hand-off rules and per-agent stop ----
const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function repoDir() {
  const d = projectDir();
  gitIn(d, 'init', '-q', '-b', 'main');
  gitIn(d, 'config', 'user.name', 'Test'); gitIn(d, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(d, 'README.md'), 'hi\n');
  gitIn(d, 'add', '-A'); gitIn(d, 'commit', '-q', '-m', 'start');
  return d;
}
const qs = (o) => new URLSearchParams(o).toString();

test('server: diff and merge routes answer for an agent\'s worktree and refuse a dirty folder', async (t) => {
  const { e, s, json, post } = await workServer(t);
  e.providers.grok.apiKey = 'xai-set-in-this-test';
  const folder = repoDir();
  e.createProject({ name: 'Repo', folder });
  const thread = JSON.parse((await post('/api/thread/new-work', { project: 'repo', agents: ['claude', 'grok'] })).body).thread;
  const get = (o) => req(s.port, { path: `/api/thread/diff?${qs(o)}`, headers: json });
  assert.equal((await get({ project: 'repo', thread, agent: 'claude' })).status, 409, 'no work on its branch yet');
  assert.equal((await get({ project: 'repo', thread, agent: 'gemini' })).status, 400);
  const w = await e.agents.git.ensureWorktree({ folder, home: e.agents.home, projectId: 'repo', threadId: thread, agent: 'claude' });
  fs.writeFileSync(path.join(w.cwd, 'notes.md'), 'from claude\n');
  await e.agents.git.commitAll(w.cwd, 'Claude: notes');
  const d = await get({ project: 'repo', thread, agent: 'claude' });
  assert.equal(d.status, 200);
  assert.match(JSON.parse(d.body).diff, /\+from claude/);
  assert.equal(JSON.parse(d.body).branch, `hub/repo/${thread}/claude`);
  fs.writeFileSync(path.join(folder, 'dirty.txt'), 'x');
  const refused = await post('/api/thread/merge', { project: 'repo', thread, agent: 'claude' });
  assert.equal(refused.status, 409);
  assert.match(JSON.parse(refused.body).error, /uncommitted changes/);
  fs.rmSync(path.join(folder, 'dirty.txt'));
  const merged = await post('/api/thread/merge', { project: 'repo', thread, agent: 'claude' });
  assert.equal(merged.status, 200);
  assert.equal(fs.readFileSync(path.join(folder, 'notes.md'), 'utf8').replace(/\r/g, ''), 'from claude\n');
  const ev = e.agents.transcript('repo', thread).events.findLast((x) => x.meta?.type === 'work:merged');
  assert.deepEqual({ agent: ev.meta.agent, branch: ev.meta.branch, sha: ev.meta.sha }, { agent: 'claude', branch: `hub/repo/${thread}/claude`, sha: JSON.parse(merged.body).sha });
  const plain = JSON.parse((await post('/api/thread/new-work', { project: 'site', agents: ['claude', 'grok'] })).body).thread;
  const notGit = await get({ project: 'site', thread: plain, agent: 'claude' });
  assert.equal(notGit.status, 409);
  assert.match(JSON.parse(notGit.body).error, /not a git repository/);
  assert.equal((await req(s.port, { path: `/api/thread/diff?${qs({ project: 'repo', thread, agent: 'claude' })}` })).status, 401);
});

test('server: hand-off rule, continue and per-agent stop routes', async (t) => {
  const { e, post, fake } = await workServer(t);
  e.providers.grok.apiKey = 'xai-set-in-this-test';
  const thread = JSON.parse((await post('/api/thread/new-work', { project: 'site', agents: ['claude', 'grok'] })).body).thread;
  const rule = await post('/api/thread/handoff-rule', { project: 'site', thread, after: 'claude', to: 'grok', request: 'review it' });
  assert.equal(rule.status, 200);
  assert.deepEqual(JSON.parse(rule.body), { after: 'claude', to: 'grok', request: 'review it' });
  assert.equal((await post('/api/thread/handoff-rule', { project: 'site', thread, after: 'claude', to: 'claude' })).status, 400);
  assert.equal((await post('/api/thread/handoff-rule', { project: 'site', thread, after: 'claude', to: null })).status, 200);
  assert.equal((await post('/api/thread/handoff-continue', { project: 'site', thread })).status, 409);
  assert.equal((await post('/api/work', { text: 'x', to: 'grok' })).status, 400, 'to must be a list');
  const sent = await post('/api/work', { text: 'look at this', to: ['claude'] }); // Claude's lane is the fake runner here
  assert.equal(sent.status, 200);
  assert.deepEqual(JSON.parse(sent.body).to, ['claude']);
  await waitFor(() => fake.runs[0]);
  assert.deepEqual(JSON.parse((await post('/api/agent/stop', { project: 'site', thread, agent: 'grok' })).body), { stopped: false });
  assert.deepEqual(JSON.parse((await post('/api/agent/stop', { project: 'site', thread, agent: 'claude' })).body), { stopped: true });
  assert.equal((await post('/api/agent/stop', { project: 'site', thread, agent: 'gemini' })).status, 400);
  for (const p of ['/api/thread/merge', '/api/thread/handoff-rule', '/api/thread/handoff-continue']) assert.equal((await post(p, {}, { 'content-type': 'application/json' })).status, 401, p);
});

test('ui: app.js wires tandem work: start together, mentions, diffs, merges, hand-offs, per-member stop', async (t) => {
  const s = await startServer({ engine: engine() });
  t.after(() => s.close());
  const app = (await Promise.all(['/app.js', '/thread.js'].map((p) => req(s.port, { path: p, headers: { authorization: `Bearer ${s.token}` } })))).map((r) => r.body).join('\n');
  for (const s2 of ['/api/thread/diff', '/api/thread/merge', '/api/thread/handoff-rule', '/api/thread/handoff-continue', 'dataset.agents', 'Message the team', 'data-stop-agent']) assert.ok(app.includes(s2), s2);
  assert.doesNotMatch(app, /\sstyle=/);
});
