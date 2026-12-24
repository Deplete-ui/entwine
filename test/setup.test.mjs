// Step 7, Task 7: first-run setup. What's missing, how to fix it, and when entwine is ready.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { evaluateSetup, DEFAULT_CAP_USD, LINKS } from '../src/setup.mjs';
import { Engine } from '../src/engine.mjs';
import { startServer } from '../src/server.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { folderHint, setupHtml, setupBannerHtml } from '../ui/setup.js';
import { updateBannerHtml } from '../ui/update.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-setup-'));
const fakeKeychain = () => ({ backend: 'fake', v: null, unavailable: () => null, set(_n, v) { this.v = v; }, get() { return this.v; } });
const HELP = 'Options:\n  --tools <tools...>  tools\n  --setting-sources <sources>  sources\n';
const TOOLS_OK = { git: { ok: true, version: '2.47.0' }, claude: { found: true, version: '2.1.227', help: HELP } };
const NO_TOOLS = { git: { ok: false, version: null }, claude: { found: false, version: null, help: '' } };
const GIT_ONLY = { ...TOOLS_OK, claude: NO_TOOLS.claude };
const base = { tools: TOOLS_OK, claudeKeyProblem: null, grok: { key: true }, maxUsd: 5, project: { name: 'site', folder: 'C:\\site', why: null }, done: false };
/** Mock lanes whose key problems are set per test. */
const lanes = ({ claude = null, grok = null } = {}) => {
  const c = new MockProvider('claude', { delayMs: 1 }); c.check = () => claude;
  const g = new MockProvider('grok', { delayMs: 1 }); g.check = () => grok;
  return { claude: c, grok: g };
};
const engine = (o = {}) => new Engine({ providers: lanes(), home: tmp(), keychain: fakeKeychain(), probeTools: async () => TOOLS_OK, ...o });
const gitRepo = () => {
  const d = tmp();
  const g = (...a) => execFileSync('git', ['-C', d, ...a], { stdio: 'ignore' });
  g('init', '-q'); fs.writeFileSync(path.join(d, 'a.txt'), 'a'); g('add', '.'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'first');
  return d;
};

test('setup: each missing piece says how to fix it, with an https link', () => {
  const s = evaluateSetup({ ...base, tools: NO_TOOLS, claudeKeyProblem: 'no key', grok: {}, maxUsd: null, project: null });
  for (const [part, link] of [['git', LINKS.git], ['claudeCli', LINKS.claudeCode], ['anthropicKey', LINKS.anthropicKeys]]) {
    assert.equal(s[part].ok, false, part);
    assert.match(s[part].fix, /\S/, `${part} explains its fix`);
    assert.equal(s[part].link, link, `${part} links to its fix`);
    assert.match(s[part].link, /^https:\/\//);
  }
  assert.equal(s.ready, false);
});

test('setup: the Claude CLI must have --tools and --setting-sources; an older one is told to update', () => {
  const old = evaluateSetup({ ...base, tools: { ...TOOLS_OK, claude: { found: true, version: '1.0.3', help: 'Options:\n  --print\n' } } });
  assert.equal(old.claudeCli.ok, false);
  assert.deepEqual(old.claudeCli.missingFlags, ['--tools', '--setting-sources']);
  assert.match(old.claudeCli.fix, /update/i);
  assert.match(old.claudeCli.fix, /1\.0\.3/);
  const now = evaluateSetup(base);
  assert.equal(now.claudeCli.ok, true);
  assert.equal(now.claudeCli.version, '2.1.227');
});

test('setup: ready needs git, a cap and a project, plus Claude (CLI and key) or a Grok key', () => {
  const ready = (o) => evaluateSetup({ ...base, ...o }).ready;
  assert.equal(ready({}), true, 'everything');
  assert.equal(ready({ claudeKeyProblem: 'no key' }), true, 'Grok alone is enough');
  assert.equal(ready({ grok: {} }), true, 'Claude alone is enough');
  assert.equal(ready({ tools: GIT_ONLY, grok: {} }), false, 'a Claude key without the CLI is not Claude');
  assert.equal(ready({ tools: GIT_ONLY }), true, 'no CLI is fine for a Grok-only setup');
  assert.equal(ready({ claudeKeyProblem: 'no key', grok: {} }), false, 'no agent');
  assert.equal(ready({ tools: { ...TOOLS_OK, git: { ok: false, version: null } } }), false, 'no git');
  assert.equal(ready({ maxUsd: null }), false, 'no cap');
  assert.equal(ready({ maxUsd: null, claudeKeyProblem: 'no key', grok: { plan: true } }), true, 'only Grok on a plan: nothing is billed, so no cap is needed');
  assert.equal(ready({ maxUsd: null, grok: { plan: true } }), false, 'Claude is billed all the same');
  assert.equal(ready({ project: null }), false, 'no project');
});

test(`setup: the cap is suggested at $${DEFAULT_CAP_USD}, and a set cap counts`, () => {
  assert.equal(DEFAULT_CAP_USD, 5);
  const none = evaluateSetup({ ...base, maxUsd: null });
  assert.deepEqual([none.cap.ok, none.cap.maxUsd, none.cap.suggested], [false, null, 5]);
  const set = evaluateSetup({ ...base, maxUsd: 12 });
  assert.deepEqual([set.cap.ok, set.cap.maxUsd], [true, 12]);
});

test('setup: a project folder that is not a git repo with a commit is explained (agents take turns there)', () => {
  for (const why of ['not-repo', 'no-commit', 'untracked']) {
    const s = evaluateSetup({ ...base, project: { name: 'site', folder: 'C:\\site', why } });
    assert.equal(s.project.ok, true, 'still a usable project');
    assert.equal(s.project.isGitRepo, false);
    assert.match(s.project.note, /take turns/);
  }
  const repo = evaluateSetup(base);
  assert.equal(repo.project.isGitRepo, true);
  assert.equal(repo.project.note, null);
});

test('setup: the engine reads keys, the cap and the first project; a real git repo counts as one', async () => {
  const folder = gitRepo();
  const e = engine({ providers: lanes({ grok: 'XAI_API_KEY is not set' }) });
  let s = await e.setupState();
  assert.deepEqual([s.anthropicKey.ok, s.grok.ok, s.cap.ok, s.project.ok, s.ready], [true, false, false, false, false]);
  e.setSettings({ maxUsd: 5 });
  e.createProject({ name: 'site', folder });
  s = await e.setupState();
  assert.deepEqual([s.cap.maxUsd, s.project.name, s.project.isGitRepo, s.ready], [5, 'site', true, true]);
  const plain = tmp();
  const e2 = engine();
  e2.createProject({ name: 'notes', folder: plain });
  assert.equal((await e2.setupState()).project.isGitRepo, false);
});

test('setup: shows on first launch only; later breakage is a banner, not the setup screen', async () => {
  const home = tmp();
  const e = engine({ home });
  assert.equal((await e.setupState()).show, true);
  await assert.rejects(e.finishSetup(), (err) => err.status === 409 && /not ready/i.test(err.message), 'cannot finish while not ready');
  e.setSettings({ maxUsd: 5 });
  e.createProject({ name: 'site', folder: gitRepo() });
  await e.finishSetup();
  assert.equal((await e.setupState()).show, false);
  // next launch, and the Grok key is gone and Claude never had one: not ready, but no setup screen
  const later = engine({ home, providers: lanes({ claude: 'no key', grok: 'no key' }) });
  const s = await later.setupState();
  assert.deepEqual([s.show, s.ready], [false, false]);
  const banner = setupBannerHtml(s);
  assert.match(banner, /Neither Claude nor Grok can run/);
  assert.match(banner, /data-open-setup/);
  assert.equal(setupBannerHtml(await e.setupState()), '', 'no banner when ready');
});

test('setup: the screen shows each check with its fix and link, all escaped, and Done only when ready', () => {
  const s = evaluateSetup({ ...base, tools: NO_TOOLS, claudeKeyProblem: 'no key', grok: {}, maxUsd: null, project: { name: '<b>x</b>', folder: 'C:\\x', why: 'no-commit' } });
  const html = setupHtml(s, { canPickFolder: false });
  for (const link of Object.values(LINKS)) assert.ok(html.includes(`href="${link}"`), link);
  assert.match(html, /target="_blank"/);
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>x<\/b>/);
  assert.match(html, /value="5"/, 'the cap field starts at $5');
  assert.match(html, /<button[^>]*id="setupDone"[^>]*disabled/);
  const noProject = evaluateSetup({ ...base, project: null });
  assert.doesNotMatch(setupHtml(noProject, { canPickFolder: false }), /id="pickFolder"/);
  assert.match(setupHtml(noProject, { canPickFolder: true }), /id="pickFolder"/);
  assert.match(setupHtml(noProject), /placeholder="C:\\Users\\you\\code\\my-site"/);
  assert.match(setupHtml(noProject, { folder: folderHint('/home/you') }), /placeholder="\/home\/you\/code\/my-site"/);
  const ok = setupHtml(evaluateSetup(base), { canPickFolder: false });
  assert.doesNotMatch(ok.match(/<button[^>]*id="setupDone"[^>]*>/)[0], /disabled/);
});

// ---- the server ------------------------------------------------------------------------------
function call(port, token, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}`, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => { let body = t; try { body = JSON.parse(t); } catch { /* plain text */ } resolve({ status: res.statusCode, body }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('setup: /api/pick-folder exists only with the desktop folder-picker hook; /api/setup says which', async () => {
  const plain = await startServer({ engine: engine() });
  try {
    assert.equal((await call(plain.port, plain.token, 'POST', '/api/pick-folder', {})).status, 404);
    const s = await call(plain.port, plain.token, 'GET', '/api/setup');
    assert.deepEqual([s.status, s.body.canPickFolder, typeof s.body.ready], [200, false, 'boolean']);
  } finally { await plain.close(); }
  const desk = await startServer({ engine: engine(), pickFolder: async () => 'C:\\picked' });
  try {
    assert.deepEqual((await call(desk.port, desk.token, 'POST', '/api/pick-folder', {})).body, { folder: 'C:\\picked' });
    assert.equal((await call(desk.port, desk.token, 'GET', '/api/setup')).body.canPickFolder, true);
  } finally { await desk.close(); }
});

test('setup: POST /api/setup/done finishes setup only when ready', async () => {
  const e = engine();
  const srv = await startServer({ engine: e });
  try {
    assert.equal((await call(srv.port, srv.token, 'POST', '/api/setup/done', {})).status, 409);
    e.setSettings({ maxUsd: 5 });
    e.createProject({ name: 'site', folder: gitRepo() });
    const r = await call(srv.port, srv.token, 'POST', '/api/setup/done', {});
    assert.deepEqual([r.status, r.body.show], [200, false]);
  } finally { await srv.close(); }
});

test('setup: git and the Claude CLI are probed once per launch; Check again probes them afresh', async () => {
  let n = 0;
  const e = engine({ probeTools: async () => { n += 1; return TOOLS_OK; } });
  await e.setupState(); await e.setupState();
  assert.equal(n, 1, 'banner refreshes reuse the first probe');
  await e.setupState({ fresh: true });
  assert.equal(n, 2);
});

test('setup: someone already using entwine is not sent through setup; a cap from ENTWINE_MAX_USD counts', async () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ theme: 'dark' }));
  assert.equal((await engine({ home }).setupState()).show, false, 'an existing config means an existing user');
  const prev = process.env.ENTWINE_MAX_USD;
  process.env.ENTWINE_MAX_USD = '7';
  try {
    const s = await engine().setupState();
    assert.deepEqual([s.cap.ok, s.cap.maxUsd], [true, 7]);
  } finally { if (prev === undefined) delete process.env.ENTWINE_MAX_USD; else process.env.ENTWINE_MAX_USD = prev; }
});

test('setup: the banner is for what broke (agents, git), not a chat-only user with no project, or one who set no cap', () => {
  for (const s of [evaluateSetup({ ...base, project: null, done: true }), evaluateSetup({ ...base, maxUsd: null, done: true })]) {
    assert.equal(s.ready, false);
    assert.equal(setupBannerHtml(s), '');
  }
});

test('setup: Check again looks for the Claude CLI afresh, so one installed after launch is found', async () => {
  const { ClaudeCodeProvider } = await import('../src/providers/claude-code.mjs');
  const claude = new ClaudeCodeProvider({ apiKey: null });
  claude.launch = { command: 'claude', prefix: [], env: {}, path: 'claude', source: 'default', missing: true };
  const seen = [];
  const e = engine({ providers: { claude, grok: lanes().grok }, probeTools: async () => { seen.push(claude.launch); return TOOLS_OK; } });
  const prev = process.env.ENTWINE_CLAUDE_BIN;
  process.env.ENTWINE_CLAUDE_BIN = 'claude-installed-just-now';
  try {
    await e.setupState({ fresh: true });
    assert.equal(seen.at(-1).command, 'claude-installed-just-now');
    assert.equal(claude.launch.missing, undefined, 'the provider runs the CLI it found');
  } finally { if (prev === undefined) delete process.env.ENTWINE_CLAUDE_BIN; else process.env.ENTWINE_CLAUDE_BIN = prev; }
});

test('update: /api/update is "off" without the desktop hook; with it, state and restart go through the hook', async () => {
  const plain = await startServer({ engine: engine() });
  try {
    assert.deepEqual((await call(plain.port, plain.token, 'GET', '/api/update')).body, { status: 'off' });
    assert.equal((await call(plain.port, plain.token, 'POST', '/api/update/restart', {})).status, 404);
  } finally { await plain.close(); }
  let restarts = 0;
  const updates = { state: () => ({ status: 'ready', version: '0.2.0' }), restart: () => { restarts++; } };
  const desk = await startServer({ engine: engine(), updates });
  try {
    assert.deepEqual((await call(desk.port, desk.token, 'GET', '/api/update')).body, { status: 'ready', version: '0.2.0' });
    assert.equal((await call(desk.port, desk.token, 'POST', '/api/update/restart', {})).status, 200);
    assert.equal(restarts, 1);
  } finally { await desk.close(); }
});

test('update: the banner offers a restart when ready, says it waits for the agents, and links a manual download (https only)', () => {
  for (const status of ['off', 'idle', 'downloading']) assert.equal(updateBannerHtml({ status }), '');
  assert.match(updateBannerHtml({ status: 'ready', version: '0.2.0' }), /0\.2\.0[\s\S]*data-update-restart[^>]*>Restart to update</);
  assert.match(updateBannerHtml({ status: 'waiting', version: '0.2.0' }), /when the agents finish/);
  assert.doesNotMatch(updateBannerHtml({ status: 'waiting', version: '0.2.0' }), /data-update-restart/);
  const manual = updateBannerHtml({ status: 'manual', version: '0.2.0', url: 'https://github.com/Deplete-ui/entwine/releases/tag/v0.2.0' });
  assert.match(manual, /New version 0\.2\.0[\s\S]*href="https:\/\/github\.com\/Deplete-ui\/entwine\/releases\/tag\/v0\.2\.0"[^>]*>Download</);
  assert.doesNotMatch(updateBannerHtml({ status: 'manual', version: '1', url: 'javascript:alert(1)' }), /javascript:/);
  assert.doesNotMatch(updateBannerHtml({ status: 'ready', version: '<img src=x>' }), /<img/);
});

const UI = (f) => fs.readFileSync(new URL(`../ui/${f}`, import.meta.url), 'utf8');

test('setup and Settings: each key field has a place right under it for why a key was refused', () => {
  const html = setupHtml({ git: { ok: true }, claudeCli: { ok: true }, anthropicKey: { ok: false }, grok: { ok: false }, cap: {}, project: {}, agents: {} });
  assert.match(html, /do normal work there by themselves[^]*not a sandbox/);
  for (const p of ['anthropic', 'xai']) assert.match(html, new RegExp(`data-key="${p}"[\\s\\S]{0,60}<p class="fix" id="setup-${p}-err" role="alert"></p>`));
  for (const id of ['anthropicKeyErr', 'keyErr']) assert.match(UI('index.html'), new RegExp(`id="${id}" role="alert"`));
});

test('messages: the toast is in the top layer, so neither setup nor the Settings dialog covers it', () => {
  assert.match(UI('index.html'), /<div id="toast" popover="manual"/);
  assert.match(UI('app.js'), /t\.hidePopover\(\);[\s\S]{0,80}t\.showPopover\(\)/); // re-opened each time: the latest opened is on top
});

test('setup: a chosen folder can be changed, and a whole drive is warned about instead of told to git init', () => {
  const s = evaluateSetup({ ...base, project: { id: 'site', name: 'site', folder: 'D:\\', wholeDrive: true, why: 'not-repo' } });
  assert.match(s.project.note, /whole drive/);
  assert.doesNotMatch(s.project.note, /git init/);
  assert.match(setupHtml(s), /data-change-folder="site"/);
});

test('projects: POST /api/project/folder points a project at another folder', async () => {
  const e = engine(); const to = tmp();
  e.createProject({ name: 'site', folder: tmp() });
  const srv = await startServer({ engine: e });
  try {
    const r = await call(srv.port, srv.token, 'POST', '/api/project/folder', { project: 'site', folder: to });
    assert.deepEqual([r.status, r.body.folder], [200, to]);
    assert.equal((await e.setupState()).project.folder, to);
    assert.equal((await call(srv.port, srv.token, 'POST', '/api/project/folder', { project: 'site', folder: 'nope' })).status, 400);
  } finally { await srv.close(); }
});

test('projects: the Name box really hides while changing a folder (label has its own display)', () => {
  assert.match(UI('style.css'), /dialog \[hidden\]\{display:none\}/);
});

test('setup: says what is still needed; with one agent set up, the other is optional, not a failure', () => {
  const fresh = setupHtml(evaluateSetup({ ...base, claudeKeyProblem: 'no key', grok: {}, maxUsd: null, project: null }));
  assert.match(fresh, /Still needed: Claude or Grok, a spending cap, a project folder\./);
  assert.match(fresh, />Set up later</);
  const one = setupHtml(evaluateSetup({ ...base, claudeKeyProblem: 'no key', project: null }));
  assert.match(one, /Still needed: a project folder\./);
  assert.match(one, />Just chat for now</, 'an agent works: chatting needs no project');
  assert.match(one, /<li class="step"><span class="mark opt" aria-label="optional">/);
  assert.doesNotMatch(setupHtml(evaluateSetup(base)), /Still needed/);
});
