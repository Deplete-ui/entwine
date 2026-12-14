import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { parseSSE } from '../src/sse.mjs';
import { parseInput } from '../src/router.mjs';
import { Transcript, projectMessages, projectPrompt } from '../src/transcript.mjs';
import { Renderer } from '../src/render.mjs';
import { Orchestrator } from '../src/orchestrator.mjs';
import { MockProvider } from '../src/providers/mock.mjs';

const enc = new TextEncoder();
async function* chunks(...parts) { for (const p of parts) yield enc.encode(p); }
const sink = () => { const s = new Writable({ write(c, _e, cb) { s.text += c; cb(); } }); s.text = ''; return s; };

test('SSE parser survives arbitrary chunk boundaries and CRLF', async () => {
  const out = [];
  for await (const d of parseSSE(chunks('data: {"a"', ':1}\r\n\r\nda', 'ta: two\n\ndata: [DONE]\n\n'))) out.push(d);
  assert.deepEqual(out, ['{"a":1}', 'two', '[DONE]']);
});

test('router: mentions, default targets, commands', () => {
  assert.deepEqual(parseInput('@grok hi').targets, ['grok']);
  assert.deepEqual(parseInput('@both: hi').targets, ['claude', 'grok']);
  assert.deepEqual(parseInput('hi', ['claude']).targets, ['claude']);
  assert.equal(parseInput('/debate 3 x y').name, 'debate');
  assert.equal(parseInput('   ').kind, 'noop');
  assert.equal(parseInput('@grokker hi').targets.length, 2, 'no false-positive mention');
});

test('projection: own turns are assistant, others merged into tagged user turns', () => {
  const t = new Transcript();
  t.append('user', 'q');
  t.append('claude', 'c1');
  t.append('grok', 'g1');
  const m = projectMessages(t.events, 'grok');
  assert.equal(m[0].role, 'system');
  assert.deepEqual(m.slice(1).map((x) => x.role), ['user', 'assistant']);
  assert.match(m[1].content, /\[user\]: q\n\n\[claude\]: c1/);
  assert.match(projectPrompt(t.events, 'claude'), /\[grok\]: g1/);
});

test('renderer never interleaves concurrent lanes', () => {
  const out = sink();
  const r = new Renderer(out, { colors: false });
  const a = r.lane('claude'), b = r.lane('grok');
  a.write('A1 '); b.write('B1 '); a.write('A2'); b.write('B2'); b.end(); a.end();
  const i = out.text.indexOf('A2'), j = out.text.indexOf('B1');
  assert.ok(i !== -1 && j !== -1 && i < j, out.text);
  assert.match(out.text, /── grok ──\nB1 B2/);
});

test('@both: same snapshot, deterministic commit order, failure isolated', async () => {
  const bad = new MockProvider('grok');
  bad.stream = async function* () { throw new Error('boom'); };
  const t = new Transcript();
  const o = new Orchestrator({ providers: { claude: new MockProvider('claude'), grok: bad }, transcript: t, out: sink() });
  const ok = await o.say('hello', ['claude', 'grok']);
  assert.deepEqual(ok, ['claude']);
  assert.deepEqual(t.events.map((e) => e.author), ['user', 'claude']);
});

test('debate alternates and ends in a synthesis', async () => {
  const t = new Transcript();
  const o = new Orchestrator({ providers: { claude: new MockProvider('claude'), grok: new MockProvider('grok') }, transcript: t, out: sink() });
  await o.debate('topic', 2);
  const speakers = t.events.filter((e) => e.author !== 'directive').map((e) => e.author);
  assert.deepEqual(speakers, ['user', 'claude', 'grok', 'claude', 'grok', 'claude']);
  assert.equal(t.events.at(-2).meta.directive, 'synthesis');
});

test('abort cancels without committing partial text', async () => {
  const t = new Transcript();
  const slow = new MockProvider('claude', { delayMs: 50, reply: () => 'a b c d e f g h' });
  const o = new Orchestrator({ providers: { claude: slow, grok: new MockProvider('grok') }, transcript: t, out: sink() });
  const p = o.say('x', ['claude']);
  setTimeout(() => o.abort(), 80);
  assert.deepEqual(await p, []);
  assert.deepEqual(t.events.map((e) => e.author), ['user']);
});

test('claude child env never carries the xAI key', async () => {
  const { childEnv } = await import('../src/providers/claude-code.mjs');
  const env = childEnv({ PATH: '/bin', XAI_API_KEY: 'xai-secret', DUET_GROK_MODEL: 'x', HOME: '/h' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h' });
});
