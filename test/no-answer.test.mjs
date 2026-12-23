// A model that finishes without an answer (Grok 4.7 now and then thinks for minutes, then sends
// no text) is asked once more; when that fails too, the thread says why instead of nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transcript } from '../src/transcript.mjs';
import { Orchestrator } from '../src/orchestrator.mjs';
import { Budget } from '../src/budget.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { XaiProvider } from '../src/providers/xai.mjs';
import { runGrokTask } from '../src/agents/grok-agent.mjs';
import { chatHtml } from '../ui/thread.js';
import { fakeXai, chunks, MODEL } from './fixtures/fake-xai.mjs';

const KEY = 'xai-TESTKEY-0123456789abcdef';
const THOUGHT = { prompt_tokens: 1000, completion_tokens: 0, completion_tokens_details: { reasoning_tokens: 9000 } }; // $0.092
const blank = { chunks: chunks({ usage: THOUGHT }) };
const says = (text) => ({ chunks: chunks({ text }) }); // $0.003

/** An orchestrator whose Grok talks to a scripted fake xAI, and everything it reported. */
async function chat(script, act, { budget, claude = new MockProvider('claude', { delayMs: 1 }) } = {}) {
  const xai = await fakeXai(script);
  const transcript = new Transcript();
  const providers = { claude, grok: new XaiProvider({ apiKey: KEY, model: MODEL, baseUrl: xai.url }) };
  const o = new Orchestrator({ providers, transcript, out: null, ...(budget ? { budget } : {}) });
  const seen = { notes: [], errors: [], retries: [], ends: [] };
  o.on('note', (d) => seen.notes.push(d.text));
  o.on('lane:error', (d) => seen.errors.push(d));
  o.on('lane:retry', (d) => seen.retries.push(d));
  o.on('lane:end', (d) => seen.ends.push(d));
  try { return { ok: await act(o), o, transcript, seen, requests: xai.requests }; } finally { await xai.close(); }
}
const by = (t, author) => t.events.filter((e) => e.author === author);
const missing = (t) => t.events.filter((e) => e.meta?.kind === 'no-answer');

test('no answer: a blank reply is asked for once more, and both calls are paid for', async () => {
  const { ok, transcript, seen, requests, o } = await chat([blank, says('here it is')], (c) => c.say('q', ['grok']));
  assert.deepEqual(ok, ['grok']);
  assert.equal(by(transcript, 'grok')[0].text, 'here it is');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body, requests[0].body, 'the same question again');
  assert.equal(seen.retries.length, 1);
  assert.match(seen.retries[0].message, /thought for 9,000 tokens, then sent no answer/);
  assert.equal(o.budget.spent.toFixed(4), '0.0950');
  assert.equal(by(transcript, 'grok')[0].meta.costUsd.toFixed(4), '0.0950', 'the answer shows what it really cost');
  assert.equal(missing(transcript).length, 0);
});

test('no answer: two blank replies leave the reason in the thread, hidden from the models', async () => {
  const { ok, transcript, seen, o } = await chat([blank, blank], (c) => c.say('q', ['claude', 'grok']));
  assert.deepEqual(ok, ['claude']);
  assert.match(seen.errors[0].message, /^\[grok error\] it thought for 9,000 tokens, then sent no answer \(asked twice\)$/);
  const [n] = missing(transcript);
  assert.equal(n.meta.agent, 'grok');
  assert.match(n.text, /then sent no answer/);
  assert.equal(transcript.contextEvents().includes(n), false);
  assert.equal(n.meta.costUsd.toFixed(4), '0.1840', 'what it cost stays with the thread');
  assert.equal(n.meta.billed, true);
  assert.equal(o.budget.spent.toFixed(4), '0.1840', 'both blank calls were billed');
});

test('no answer: Collaborate goes on after one blank reply, and says why when it stops', async () => {
  const synth = says('text');
  const on = await chat([says('one'), blank, says('two\n### Positions\n- DISAGREE: none'), synth], (c) => c.collab('q', 2), { claude: new MockProvider('claude', { delayMs: 1, reply: () => 'x\n### Positions\n- DISAGREE: none' }) });
  assert.equal(by(on.transcript, 'grok').length, 3);
  assert.ok(!on.seen.notes.some((t) => /paused/.test(t)), on.seen.notes.join('\n'));

  const off = await chat([says('one'), blank, blank], (c) => c.collab('q', 2));
  assert.match(off.seen.notes.find((t) => /paused/.test(t)), /round 2: grok didn't finish.*sent no answer/s);
});

test('no answer: no second call when it could pass the spending cap', async () => {
  const { ok, seen, requests } = await chat([blank, says('never asked')], (c) => c.say('q', ['grok']), { budget: new Budget({ maxUsd: 0.15 }) });
  assert.deepEqual(ok, []);
  assert.equal(requests.length, 1);
  assert.match(seen.errors[0].message, /spending cap/);
});

test('no answer: a reply that only spoke for its teammate counts as blank', async () => {
  const { ok, transcript, seen } = await chat([says('[claude]: I agree'), says('mine')], (c) => c.say('q', ['grok']));
  assert.deepEqual(ok, ['grok']);
  assert.equal(by(transcript, 'grok')[0].text, 'mine');
  assert.match(seen.retries[0].message, /wrote someone else's part/);
});

test('no answer: an error or a cut in the middle of a reply is tried again, then reported', async () => {
  const cut = { chunks: chunks({ text: 'half a th', usage: null }).slice(0, 1) };
  const broke = { chunks: [{ error: { message: `overloaded for ${KEY}` } }] };
  const fine = await chat([cut, says('whole')], (c) => c.say('q', ['grok']));
  assert.equal(by(fine.transcript, 'grok')[0].text, 'whole');
  const bad = await chat([cut, broke], (c) => c.say('q', ['grok']));
  assert.deepEqual(bad.ok, []);
  assert.match(missing(bad.transcript)[0].text, /overloaded/);
  assert.ok(!JSON.stringify([bad.transcript.events, bad.seen]).includes(KEY), 'a key an error echoes is never kept');
});

test('no answer: an HTTP error is reported at once and stays in the thread', async () => {
  const { transcript, requests } = await chat([{ status: 401, body: 'bad key' }], (c) => c.say('q', ['grok']));
  assert.equal(requests.length, 1);
  assert.match(missing(transcript)[0].text, /xAI 401/);
});

test('no answer: Stop during the second try ends the turn without an error', async () => {
  const { ok, transcript, seen } = await chat([blank, { hold: true }], (c) => { c.on('lane:retry', () => setTimeout(() => c.abort(), 30)); return c.say('q', ['grok']); });
  assert.deepEqual(ok, []);
  assert.equal(seen.errors.length, 0);
  assert.equal(seen.ends[0].aborted, true);
  assert.equal(missing(transcript).length, 0);
});

test('no answer: Stop while entwine checks the cap makes no second call', async () => {
  let calls = 0;
  const claude = { name: 'claude', check: () => null, billed: true, async* stream() { calls++; yield { type: 'usage', inputTokens: 1, outputTokens: 0 }; } };
  const o = new Orchestrator({ providers: { claude, grok: new MockProvider('grok') }, transcript: new Transcript(), out: null, budget: new Budget({ maxUsd: 1 }) });
  claude.estimate = async () => { if (calls) o.abort(); return 0; };
  assert.deepEqual(await o.say('q', ['claude']), []);
  assert.equal(calls, 1);
  assert.equal(missing(o.transcript).length, 0);
});

test('no answer: a blind judge that has none says why in the thread', async () => {
  const xai = await fakeXai([blank, blank]);
  const transcript = new Transcript();
  const grok = new XaiProvider({ apiKey: KEY, model: MODEL, baseUrl: xai.url });
  const o = new Orchestrator({ providers: { claude: grok, grok }, transcript, out: null });
  transcript.append('user', 'q'); transcript.append('claude', 'a'); transcript.append('grok', 'b');
  try { assert.deepEqual(await o.judge(), []); } finally { await xai.close(); }
  assert.match(missing(transcript)[0].text, /claude didn't answer: .*sent no answer/);
});

test('no answer: a key of any shape is kept out of a saved error', async () => {
  const xai = await fakeXai([{ status: 401, body: 'no such key: plainproxykey42' }]);
  const transcript = new Transcript();
  const o = new Orchestrator({ providers: { claude: new MockProvider('claude'), grok: new XaiProvider({ apiKey: 'plainproxykey42', model: MODEL, baseUrl: xai.url }) }, transcript, out: null });
  try { await o.say('q', ['grok']); } finally { await xai.close(); }
  assert.match(missing(transcript)[0].text, /no such key/);
  assert.ok(!missing(transcript)[0].text.includes('plainproxykey42'));
});

test('no answer: the window shows the reason in the thread', () => {
  const html = chatHtml({ events: [{ author: 'notice', text: 'grok sent <nothing>', meta: { kind: 'no-answer', agent: 'grok', hidden: true } }] });
  assert.match(html, /class="small fail"/);
  assert.match(html, /grok sent &lt;nothing&gt;/);
});

async function task(script) {
  const xai = await fakeXai(script);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-blank-'));
  const events = [];
  try {
    for await (const e of runGrokTask({ cwd, prompt: 'p', ask: async () => ({ behavior: 'allow' }), apiKey: KEY, model: MODEL, baseUrl: xai.url }).events) events.push(e);
  } finally { await xai.close(); }
  return { end: events.find((e) => e.type === 'turn:end'), requests: xai.requests };
}

test('no answer: a Grok task asks once more after a blank reply, and fails with a reason after two', async () => {
  const fine = await task([blank, says('done')]);
  assert.deepEqual([fine.end.isError, fine.end.result], [false, 'done']);
  assert.equal(fine.end.costUsd.toFixed(4), '0.0950');
  assert.ok(!fine.requests[1].body.messages.some((m) => m.role === 'assistant'), 'the blank reply is not sent back');
  const bad = await task([blank, blank]);
  assert.equal(bad.end.isError, true);
  assert.match(bad.end.result, /blank reply twice/);
});
