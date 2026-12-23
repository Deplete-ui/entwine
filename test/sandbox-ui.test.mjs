// The sandbox's words, switch, cards and rows; and the engine calls behind them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { REASONS, Sandbox, reasonFor, sandboxBrief, sandboxText } from '../src/sandbox/sandbox.mjs';
import { approvalBody, askHtml, autoHtml } from '../ui/cards.js';
import { blockedHtml, outsideHtml, sandboxHtml, windowsSetupHtml, WINDOWS_SETUP } from '../ui/sandbox.js';

const PROMISES = /\b(secure|securely|safe|safely|isolated|protected|protects)\b/i;

test('sandbox words: every state says what is and is not covered, and none promises more than it does', () => {
  const all = [sandboxText('on'), sandboxText('off'), ...Object.values(REASONS).map((r) => sandboxText('cant', r)), sandboxBrief('on'), ...WINDOWS_SETUP, outsideHtml(true)];
  for (const t of all) assert.doesNotMatch(t, PROMISES, t);
  assert.match(sandboxText('on'), /Hooks, MCP servers and file tools aren't covered/); assert.match(sandboxText('on'), /Not a security boundary/);
  assert.match(sandboxText('off'), /anything your account can/); assert.match(sandboxText('cant', REASONS.windows), /Windows setup isn't done/);
});

test("sandbox words: the engine's own messages come down to a reason a user can act on", () => {
  assert.equal(reasonFor('bubblewrap (bwrap) not installed', 'linux'), REASONS.packages);
  assert.equal(reasonFor('bwrap: setting up uid map: Permission denied', 'linux'), REASONS.namespaces);
  assert.equal(reasonFor('sandbox user not provisioned: run windows-install', 'win32'), REASONS.windows);
  assert.equal(reasonFor('boom', 'darwin'), REASONS.failed);
});

test('switch: on, off, can not run, can not run but on, and Windows not set up', () => {
  assert.equal(sandboxHtml(null), '');
  const on = sandboxHtml({ state: 'on', on: true, text: 'Sandbox on. <x>' });
  assert.match(on, /id="sandboxBtn" aria-pressed="true".*Sandbox: on/); assert.match(on, /&lt;x&gt;/); assert.doesNotMatch(on, /sandboxCheck|sandboxSetup/);
  assert.match(sandboxHtml({ state: 'on', on: true, brief: 'Short.', text: 'Long.' }), /<span>Short\.<\/span><details><summary>What it covers<\/summary>Long\.<\/details>/);
  assert.match(sandboxHtml({ state: 'off', on: false, text: 't' }), /aria-pressed="false".*Sandbox: off/);
  const cant = sandboxHtml({ state: 'cant', on: false, text: 't' });
  assert.doesNotMatch(cant, /sandboxBtn/); assert.match(cant, /id="sandboxCheck"/);
  const stuck = sandboxHtml({ state: 'cant', on: true, text: 't' });
  assert.match(stuck, /sandboxBtn/, 'it can always be turned off'); assert.match(stuck, /agents won't start/);
  assert.match(sandboxHtml({ state: 'cant', on: false, setup: true, text: 't' }), /id="sandboxSetup"/);
  assert.match(sandboxHtml({ state: 'on', on: true, text: 't' }, { busy: 'Checking…' }), /disabled>.*Checking…/);
});

test('Auto says it is no sandbox only where commands run without one', () => {
  assert.match(autoHtml({ auto: true }), /Not a sandbox/); assert.doesNotMatch(autoHtml({ auto: true }, { boxed: true }), /Not a sandbox/);
});

test('cards: a website shows its name and the whole command; a command that leaves the sandbox says so', () => {
  assert.match(askHtml('Website'), /new website/); assert.match(askHtml('B<sh'), /B&lt;sh/);
  const body = approvalBody('Website', { host: 'x.example', command: 'node "<b>"' });
  assert.match(body, /x\.example/); assert.match(body, /node &quot;&lt;b&gt;&quot;/);
  assert.match(outsideHtml(true), /outside the sandbox/); assert.equal(outsideHtml(undefined), '');
  assert.equal((windowsSetupHtml().match(/<li>/g) ?? []).length, WINDOWS_SETUP.length);
});

test('thread: what was blocked, with paths as the user knows them and where a set-aside file went', () => {
  const html = blockedHtml({ meta: { blocked: [{ target: '/p/.mcp.json', aside: '/p/.mcp.json.blocked-1' }, { target: 'x<y', left: true }] } }, { folder: '/p' });
  assert.match(html, /changing <code>\.mcp\.json<\/code> \(what it wrote is now <code>\.mcp\.json\.blocked-1<\/code>\), <code>x&lt;y<\/code> \(it could not be moved away: delete it\)/);
  assert.equal(blockedHtml({ meta: {} }), '');
});

/** An engine whose sandbox tries as `status` says. */
function made(status, windows = null) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-ui-'));
  const sandbox = new Sandbox({ home: path.join(home, 'h'), userHome: path.join(home, 'user'), windows });
  sandbox.status = async () => { const s = status(); sandbox.works = s.ok; sandbox.reason = s.reason; return s; };
  const engine = new Engine({ home: path.join(home, 'h'), sandbox, keychain: { backend: 'test', unavailable: () => null, get: () => null } });
  const folder = path.join(home, 'user', 'p'); fs.mkdirSync(folder, { recursive: true });
  return { engine, folder };
}
const ok = () => ({ ok: true, reason: null });

test('engine: a new project gets it only once it is known to work; an older one keeps what it had', async () => {
  const { engine, folder } = made(ok);
  assert.equal(engine.createProject({ name: 'before', folder }).sandbox, false);
  await engine.trySandbox();
  assert.equal(engine.createProject({ name: 'after', folder }).sandbox, true);
  assert.deepEqual(engine.projects().filter((p) => !p.builtin).map((p) => [p.id, p.sandbox]).sort(), [['after', true], ['before', false]]);
});

test('engine: it can not be turned on where it can not run, and can always be turned off', async () => {
  let state = ok(); const { engine, folder } = made(() => state);
  const { id } = engine.createProject({ name: 'p', folder });
  assert.equal((await engine.setProjectSandbox({ project: id, on: true })).state, 'on');
  state = { ok: false, reason: REASONS.windows };
  const info = await engine.sandboxInfo({ project: id, fresh: true });
  assert.deepEqual([info.on, info.state, info.setup], [true, 'cant', true]);
  assert.equal((await engine.setProjectSandbox({ project: id, on: false })).on, false);
  await assert.rejects(engine.setProjectSandbox({ project: id, on: true }), /Windows setup isn't done/);
  await assert.rejects(engine.setProjectSandbox({ project: id, on: 'yes' }), /true or false/);
});

test('engine: the Windows setup installs, removes and says how it went', async () => {
  const did = []; const { engine } = made(ok, { install: async () => did.push('in'), uninstall: async () => did.push('out') });
  assert.deepEqual(await engine.setupSandbox({}), ok()); await engine.setupSandbox({ remove: true });
  assert.deepEqual(did, ['in', 'out']);
  await assert.rejects(made(ok).engine.setupSandbox({}), /only Windows/);
});

test("engine: the sandbox holds for the folder it was turned on for, not for one a link put in its place leads to", async () => {
  const { engine, folder } = made(ok); const sandbox = engine.sandbox; sandbox.helper = path.join(folder, '..', 'engine', 'helper.mjs');
  const { id } = engine.createProject({ name: 'p', folder }); await engine.setProjectSandbox({ project: id, on: true });
  const run = () => { const p = engine.workspace.project(id); return sandbox.forRun({ cwd: p.folder, folder: p.folder, at: p.sandboxAt, project: id, agent: 'claude' }); };
  const box = await run(); assert.ok((await box.next()).policy.allowWrite.includes(fs.realpathSync.native(folder)));
  const theirs = path.join(folder, '..', 'theirs'); fs.mkdirSync(theirs); fs.rmdirSync(folder); fs.symlinkSync(theirs, folder, 'junction');
  await assert.rejects(run(), /leads somewhere else/);
  await engine.setProjectSandbox({ project: id, on: true }); await run();
});

test('engine: checking again tells every window, a setup that fails half-way too, and a one-off failure is not kept', async () => {
  const told = []; let tries = 0;
  const { engine } = made(ok, { install: async () => { throw new Error('installed, but a folder is closed'); } });
  engine.on?.('event', (e) => told.push(e)); const send = () => engine.state().sandbox;
  await assert.rejects(engine.setupSandbox({}), /a folder is closed/); assert.equal(send().works, true, 'checked all the same');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-try-')); const { EventEmitter } = await import('node:events'); const { PassThrough } = await import('node:stream');
  const s = new Sandbox({ helper: path.join(home, 'x', 'h.mjs'), home: path.join(home, 'h'), userHome: path.join(home, 'u'), start: () => { tries++; return { child: Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() }), result: Promise.resolve({ error: 'busy' }) }; } });
  assert.equal((await s.status()).reason, REASONS.failed); await s.status(); assert.equal(tries, 2);
  s.start = () => { tries++; return { child: Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() }), result: Promise.resolve({ error: 'srt-win timed out after 30000ms' }) }; };
  tries = 0; assert.equal((await s.status()).ok, false); assert.equal(tries, 2, 'the first start of all is slow on Windows: once more by itself');
});
