// Signing in to a Grok plan through Grok Build, and what then runs on it instead of an xAI key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentLanes } from '../src/agents/lanes.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { Engine } from '../src/engine.mjs';
import { GrokSignIn, grokEnv, readModels, resolveGrok } from '../src/providers/grok-bin.mjs';
import { GrokProvider } from '../src/providers/grok.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { grokHtml, setupHtml } from '../ui/setup.js';
import { evaluateSetup } from '../src/setup.mjs';
import { fakeGrok, readLog } from './fixtures/fake-grok.mjs';

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-gs-')));
const LINK = 'https://accounts.x.ai/oauth2/device?user_code=ABCD-1234';
const signIn = (plan = {}, o = {}) => new GrokSignIn({ find: () => 'grok', spawnFn: fakeGrok(plan), exists: () => false, ...o });
const until = async (ok) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => { setTimeout(r, 25); }); assert.ok(ok(), 'in time'); };
const keychain = () => ({ backend: 'fake', unavailable: () => null, set() {}, get: () => null });

test('Grok Build is found by ENTWINE_GROK_BIN alone when set, else on PATH, else where its installer puts it', () => {
  const find = (env, there) => resolveGrok({ env, platform: 'linux', home: '/home/u', exists: (f) => there.includes(f) });
  assert.equal(find({ PATH: '/a:/b' }, ['/b/grok', '/home/u/.grok/bin/grok']), '/b/grok');
  assert.equal(find({ PATH: 'bin:/a' }, ['bin/grok', '/home/u/.grok/bin/grok']), '/home/u/.grok/bin/grok', 'no relative PATH entry');
  assert.equal(find({ PATH: '/b', ENTWINE_GROK_BIN: '/x' }, ['/b/grok']), null);
  assert.equal(resolveGrok({ env: { Path: 'C:\\g' }, platform: 'win32', home: 'C:\\u', exists: (f) => f === 'C:\\g\\grok.exe' }), 'C:\\g\\grok.exe');
});

test('Grok Build never gets an API key, so the plan pays', () => {
  const env = grokEnv({ PATH: '/b', XAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', GROK_HOME: '/g', GROK_CODE_XAI_API_KEY: 'k' });
  assert.deepEqual([env.XAI_API_KEY, env.ANTHROPIC_API_KEY, env.GROK_CODE_XAI_API_KEY, env.GROK_HOME, env.PATH], [undefined, undefined, undefined, '/g', '/b']);
});

test('who is signed in, and the plan\'s models, come from Grok Build itself', async () => {
  assert.deepEqual(readModels('You are not authenticated.\nDefault model: grok-4.6'), { signedIn: false, models: [], model: 'grok-4.6' });
  const s = signIn();
  assert.equal(s.signedIn, false);
  await s.refresh();
  assert.deepEqual([s.signedIn, s.models, s.model, s.why()], [true, ['grok-4.7', 'grok-4.6'], 'grok-4.7', null]);
  const out = signIn({ signedIn: false }, { exists: () => true });
  assert.equal(out.signedIn, true, 'a first guess');
  await out.refresh();
  assert.equal(out.signedIn, false);
  assert.match(out.why(), /isn't signed in/);
});

test('a login that ran out overnight is renewed by Grok Build while it says "not authenticated": asked again', async () => {
  const dir = tmp(); const log = path.join(dir, 'log');
  const plan = { signedInFile: path.join(dir, 'in'), renews: true };
  const s = signIn(plan, { spawnFn: fakeGrok(plan, log), exists: () => true });
  await s.refresh();
  assert.deepEqual([s.signedIn, s.why()], [true, null]);
  const asked = () => readLog(log).filter((l) => l.args?.[0] === 'models').length;
  assert.equal(asked(), 2);
  await s.refresh();
  assert.equal(asked(), 3, 'asked once when signed in');
  const never = path.join(dir, 'never');
  await signIn({}, { spawnFn: fakeGrok({ signedIn: false }, never) }).refresh();
  assert.equal(readLog(never).filter((l) => l.args?.[0] === 'models').length, 1, 'no login at all: asked once');
});

test('signing in: the link and code come out, and the state follows it to its end', async () => {
  const file = path.join(tmp(), 'in');
  const s = signIn({ signedInFile: file, link: LINK, loginMs: 300 });
  let changes = 0; s.on('change', () => { changes++; });
  const [a, b] = await Promise.all([s.start(), s.start()]);
  assert.deepEqual(a, { url: LINK, code: 'ABCD-1234' });
  assert.deepEqual(b, a, 'pressed twice: one sign-in');
  assert.deepEqual(s.state().signingIn, { url: LINK, code: 'ABCD-1234' });
  await until(() => s.signedIn && !s.state().signingIn);
  assert.equal(s.state().error, null);
  assert.ok(changes >= 2);
  assert.equal(await s.start(), null, 'already signed in');
});

test('signing in: a link to anywhere but xAI is refused, and a newer Grok Build is explained', async () => {
  const s = signIn({ signedIn: false, link: 'https://accounts.x.ai.evil.example/device?user_code=A', loginMs: 5000 });
  await assert.rejects(s.start(), /signs in with another service/);
  assert.equal(s.state().signingIn, null);
  assert.match(s.state().error, /another service/);
  const two = signIn({ version: '2.3.0' });
  await two.refresh();
  assert.equal(two.signedIn, false, 'not on another service\'s account');
  await assert.rejects(two.start(), /--legacy-stable/);
});

test('signing in: given up, cancelled or too slow, it can be started again', async () => {
  const s = signIn({ signedIn: false, link: LINK, loginCode: 1 });
  await s.start();
  await until(() => s.state().error);
  assert.match(s.state().error, /wasn't finished/);
  const c = signIn({ signedIn: false, link: LINK, loginMs: 20_000 });
  await c.start();
  c.cancel();
  assert.deepEqual([c.state().signingIn, c.state().error], [null, null]);
  assert.ok((await c.start()).url);
  c.cancel();
  const quiet = signIn({ signedInFile: path.join(tmp(), 'in'), loginMs: 50 });
  assert.equal(await quiet.start(), null, 'signed in without a link to show');
  const slow = signIn({ signedIn: false, loginMs: 20_000 }, { signInMs: 200 });
  await assert.rejects(slow.start(), /too long/);
  await assert.rejects(new GrokSignIn({ find: () => null }).start(), /isn't installed/);
});

const provider = async (plan, o = {}) => {
  const log = path.join(tmp(), 'log');
  const p = new GrokProvider({ signIn: signIn(plan), spawnFn: fakeGrok(plan, log), apiKey: 'xai-key', fetchFn: () => { throw new Error('the API was called'); }, ...o });
  await p.signIn.refresh();
  return { p, log };
};
const all = async (it) => { const out = []; for await (const d of it) out.push(d); return out; };

test('chat on a plan: the answer streams, nothing is billed, and no copy is left in Grok Build', async () => {
  const { p, log } = await provider({ steps: [{ say: 'Hel' }, { say: 'lo' }] });
  assert.deepEqual([p.onPlan, p.billed, p.check(), await p.estimate(1000, 10)], [true, false, null, 0]);
  const got = await all(p.stream([{ author: 'user', text: 'hi' }], {}));
  assert.deepEqual(got.slice(0, 2), [{ type: 'text', text: 'Hel' }, { type: 'text', text: 'lo' }]);
  assert.deepEqual([got[2].type, got[2].billed, got[2].model, got[2].costUsd.toFixed(3)], ['usage', false, 'grok-4.7', '0.005']);
  await until(() => readLog(log).some((m) => m.method === 'x.ai/session/delete'));
  const made = readLog(log).find((m) => m.method === 'session/new').params;
  assert.match(made._meta.systemPromptOverride, /entwine|Claude/);
  assert.deepEqual(fs.readdirSync(made.cwd), [], 'an empty folder');
});

test('chat on a plan: Stop ends the answer at once; a failure is explained, and a lost sign-in is noticed', async () => {
  const { p, log } = await provider({ steps: [{ say: 'one' }, { hang: true }] });
  const ac = new AbortController();
  for await (const d of p.stream([{ author: 'user', text: 'hi' }], { signal: ac.signal })) { assert.equal(d.text, 'one'); ac.abort(); }
  await until(() => readLog(log).some((m) => m.method === 'session/cancel'));
  const gone = await provider({});
  gone.p.spawnFn = fakeGrok({ signedIn: false });
  await assert.rejects(all(gone.p.stream([{ author: 'user', text: 'hi' }], {})), /signed out/);
  assert.equal(gone.p.onPlan, false, 'the next one uses the key');
});

test('chat: a model the plan does not have falls back to the plan\'s own; signed out, the key is used', async () => {
  const { p, log } = await provider({ steps: [{ say: 'x' }] }, { model: 'grok-9' });
  await all(p.complete('q', { system: 's' }));
  assert.equal(readLog(log)[0].args.includes('-m'), false);
  const key = await provider({ signedIn: false });
  assert.deepEqual([key.p.onPlan, key.p.billed, key.p.check()], [false, true, null]);
  await assert.rejects(all(key.p.stream([{ author: 'user', text: 'q' }], {})), /the API was called/);
  assert.match((await provider({ signedIn: false }, { apiKey: '' })).p.check(), /sign in/);
});

test('work: Grok\'s lane runs on the plan when signed in, else on the key', async () => {
  const ran = [];
  const { p } = await provider({});
  const lane = agentLanes({ keyFor: () => 'xai-key', providers: { grok: p }, runGrok: () => ran.push('key'), runGrokPlan: (o) => ran.push(['plan', o.bin, o.model]), bash: () => '/bin/bash', home: tmp() }).get('grok');
  assert.deepEqual([lane.available(), lane.billed, lane.shell], [null, false, 'sh']);
  lane.runTask({ cwd: '/x' });
  p.signIn.lost();
  assert.equal(lane.billed, true);
  lane.runTask({ cwd: '/x' });
  assert.deepEqual(ran, [['plan', 'grok', 'grok-4.7'], 'key']);
  const none = agentLanes({ keyFor: () => null, providers: { grok: p } }).get('grok');
  assert.match(none.available(), /sign in with your Grok account/);
});

test('the app: signing in shows in the state, and is enough to be ready', async () => {
  const file = path.join(tmp(), 'in');
  const s = signIn({ signedInFile: file, link: LINK, loginMs: 100 });
  const e = new Engine({ providers: { claude: new MockProvider('claude'), grok: new GrokProvider({ signIn: s, apiKey: '' }) }, home: tmp(), keychain: keychain(), probeTools: async () => ({ git: { ok: true, version: '2' }, claude: { found: false, version: null, help: '' } }) });
  const sent = []; e.on('event', (type) => sent.push(type));
  assert.equal(e.state().grok.plan, false);
  assert.equal((await e.grokStart()).code, 'ABCD-1234');
  await until(() => e.state().grok.plan);
  assert.ok(sent.includes('state'));
  assert.deepEqual([e.state().grok.models, (await e.setupState()).agents.grok], [['grok-4.7', 'grok-4.6'], true]);
  assert.match(e.diagnostics().text, /grok build: grok; signed in/);
  await e.shutdown();
  const mock = new Engine({ mock: true, home: tmp(), keychain: keychain() });
  assert.equal(mock.state().grok, null);
  await assert.rejects(mock.grokStart(), /stand-in/);
});

test('the screens: sign in first, the key as the other way; everything shown is escaped', () => {
  assert.match(grokHtml({ installed: true }), /Sign in with Grok/);
  assert.match(grokHtml({ installed: false }), /href="https:\/\/x\.ai\/cli"/);
  assert.match(grokHtml({ installed: true, plan: true }), /nothing billed/);
  const going = grokHtml({ installed: true, signingIn: { url: 'https://accounts.x.ai/?a=1&b="', code: '<b>' } });
  assert.match(going, /&lt;b&gt;/);
  assert.match(going, /a=1&amp;b=&quot;/);
  assert.match(grokHtml({ installed: true, error: 'went <wrong>' }), /went &lt;wrong&gt;[\s\S]*Sign in with Grok/);
  assert.equal(grokHtml(null), '');
  const s = evaluateSetup({ tools: { git: { ok: true, version: '2' }, claude: { found: false, version: null, help: '' } }, claudeKeyProblem: 'x', grok: { plan: true, installed: true }, maxUsd: null, project: { id: 'p', name: 'p', folder: '/p', why: null }, done: false });
  assert.equal(s.ready, true);
  assert.match(setupHtml(s), /isn't billed per use|isn&#39;t billed per use/);
});

test('doctor: with neither a plan nor a key, it says so and asks xAI nothing', () => {
  const saved = process.env.XAI_API_KEY; delete process.env.XAI_API_KEY;
  let said = '';
  try {
    runDoctor({ grokModel: 'grok-4.7', grok: { why: () => 'not signed in', bin: null }, claude: { command: process.execPath, prefix: [], env: {}, path: 'node', source: 'test' }, out: { write: (t) => { said += t; } }, keychain: keychain() });
  } finally { if (saved !== undefined) process.env.XAI_API_KEY = saved; }
  assert.match(said, /XAI_API_KEY: not set/);
  assert.match(said, /sign in to Grok/);
  assert.doesNotMatch(said, /\/models|the key is wrong/);
});

test('doctor: signed in to the plan, no xAI key is asked for', () => {
  let said = '';
  const s = { why: () => null, bin: '/g/grok' };
  runDoctor({ grokModel: 'grok-4.7', grok: s, claude: { command: process.execPath, prefix: [], env: {}, path: 'node', source: 'test' }, out: { write: (t) => { said += t; } }, keychain: keychain() });
  assert.match(said, /signed in to your Grok plan/);
  assert.doesNotMatch(said, /XAI_API_KEY:|\/models/);
});
