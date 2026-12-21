// The Grok lane: a loop over xAI chat completions with hub-run tools, tested against a fake xAI
// server. Reads run by themselves; writes and commands ask first; Stop, the step cap and the
// spending cap end a run cleanly; API failures end it with an error, never a throw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGrokTask, MAX_TOOL_CALLS, historyFrom } from '../src/agents/grok-agent.mjs';
import { fakeXai, chunks, MODEL } from './fixtures/fake-xai.mjs';

const KEY = 'xai-TESTKEY-0123456789abcdef';
const root = () => { const d = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-grok-')), 'proj é'); fs.mkdirSync(d); return d; };
const allow = async () => ({ behavior: 'allow' });
const OPEN = { canSpend: () => true, capped: false };

/** Run a task against a scripted fake xAI; `onEvent` may act mid-run (e.g. stop). */
async function run(script, { cwd = root(), ask = allow, budget = OPEN, price, history, onEvent } = {}) {
  const xai = await fakeXai(script, price === undefined ? {} : { price });
  const asked = [];
  const handle = runGrokTask({
    cwd, prompt: 'do the thing', history, budget, apiKey: KEY, model: MODEL, baseUrl: xai.url,
    ask: async (tool, input, id) => { asked.push({ tool, input, id }); return ask(tool, input, id); },
  });
  const events = [];
  try {
    for await (const e of handle.events) { events.push(e); await onEvent?.(e, handle); }
  } finally { await xai.close(); }
  return { events, asked, requests: xai.requests, cwd, handle };
}
const types = (events) => events.map((e) => e.type);
const toolMsgIds = (req) => req.body.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
const callIds = (req) => req.body.messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);

test('grok: a scripted three-round task yields init, tool:call, tool:result, text, cost, turn:end, exit in order', async () => {
  const cwd = root();
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'hello');
  const { events, requests } = await run([
    { chunks: chunks({ calls: [{ id: 'c1', name: 'LS', input: {} }] }) },
    { chunks: chunks({ text: 'reading', calls: [{ id: 'c2', name: 'Read', input: { file_path: 'a.txt' } }] }) },
    { chunks: chunks({ text: 'done: it says hello' }) },
  ], { cwd });
  const t = types(events);
  assert.equal(t[0], 'init');
  assert.deepEqual(t.slice(-2), ['turn:end', 'exit']);
  assert.equal(t.filter((x) => x === 'cost').length, 3);
  assert.ok(t.indexOf('tool:call') < t.indexOf('tool:result'));
  assert.ok(t.lastIndexOf('tool:result') < t.lastIndexOf('text'));
  assert.equal(events[0].billed, true);
  assert.equal(events[0].model, MODEL);
  const read = events.find((e) => e.type === 'tool:result' && e.toolUseId === 'c2');
  assert.match(read.text, /1\thello/);
  assert.equal(events.filter((e) => e.type === 'text').at(-1).text, 'done: it says hello');
  const end = events.find((e) => e.type === 'turn:end');
  assert.equal(end.costUsd.toFixed(6), '0.009000');
  assert.deepEqual({ billed: end.billed, recorded: end.recorded, numTurns: end.numTurns, isError: end.isError }, { billed: true, recorded: true, numTurns: 3, isError: false });
  assert.equal(events.at(-1).code, 0);
  // every request carries the tools, the key only as a bearer header, and the user's task
  assert.equal(requests.length, 3);
  for (const r of requests) {
    assert.equal(r.auth, `Bearer ${KEY}`);
    assert.equal(r.body.tools.length, 8);
    assert.equal(r.body.stream, true);
  }
  assert.equal(requests[0].body.messages[0].role, 'system');
  assert.match(requests[0].body.messages[0].content, /proj é/);
  assert.deepEqual(requests[0].body.messages.at(-1), { role: 'user', content: 'do the thing' });
  assert.deepEqual(toolMsgIds(requests[2]), ['c1', 'c2']);
});

test('grok: tool-call arguments split across chunks are joined; invalid JSON becomes an error result', async () => {
  const cwd = root();
  fs.writeFileSync(path.join(cwd, 'long name.txt'), 'x');
  const { events, requests } = await run([
    { chunks: chunks({ calls: [{ id: 's1', name: 'Read', input: { file_path: 'long name.txt' } }], split: 4 }) },
    { chunks: chunks({ calls: [{ id: 'bad', name: 'Read', args: '{"file_path": "a.t' }] }) },
    { chunks: chunks({ text: 'ok' }) },
  ], { cwd });
  const call = events.find((e) => e.type === 'tool:call' && e.toolUseId === 's1');
  assert.deepEqual(call.input, { file_path: 'long name.txt' });
  assert.equal(events.find((e) => e.type === 'tool:result' && e.toolUseId === 's1').isError, false);
  const bad = events.find((e) => e.type === 'tool:result' && e.toolUseId === 'bad');
  assert.equal(bad.isError, true);
  assert.match(bad.text, /not valid JSON/);
  assert.deepEqual(toolMsgIds(requests[2]), callIds(requests[2]));
});

test('grok: reads run without asking; Write, Edit and Bash ask first, and a denial is an error result the model sees', async () => {
  const cwd = root();
  fs.writeFileSync(path.join(cwd, 'e.txt'), 'old');
  const deny = async (tool) => (tool === 'Bash' ? { behavior: 'deny', message: 'The user denied this in the hub.' } : { behavior: 'allow' });
  const { events, asked, requests } = await run([
    { chunks: chunks({ calls: [
      { id: 'r', name: 'Read', input: { file_path: 'e.txt' } },
      { id: 'g', name: 'Glob', input: { pattern: '*.txt' } },
      { id: 'w', name: 'Write', input: { file_path: 'new.txt', content: 'hi' } },
      { id: 'e', name: 'Edit', input: { file_path: 'e.txt', old_string: 'old', new_string: 'new' } },
      { id: 'b', name: 'Bash', input: { command: 'echo nope' } },
      { id: 'out', name: 'Write', input: { file_path: '../escape.txt', content: 'x' } },
    ] }) },
    { chunks: chunks({ text: 'done' }) },
  ], { cwd, ask: deny });
  assert.deepEqual(asked.map((a) => [a.tool, a.id]), [['Write', 'w'], ['Edit', 'e'], ['Bash', 'b']]);
  assert.equal(fs.readFileSync(path.join(cwd, 'new.txt'), 'utf8'), 'hi');
  assert.equal(fs.readFileSync(path.join(cwd, 'e.txt'), 'utf8'), 'new');
  const res = (id) => events.find((e) => e.type === 'tool:result' && e.toolUseId === id);
  assert.equal(res('b').isError, true);
  assert.match(res('b').text, /denied/);
  assert.equal(res('out').isError, true);
  assert.match(res('out').text, /outside the project folder/);
  assert.equal(fs.existsSync(path.join(path.dirname(cwd), 'escape.txt')), false);
  assert.deepEqual(toolMsgIds(requests[1]), ['r', 'g', 'w', 'e', 'b', 'out']);
  assert.match(requests[1].body.messages.find((m) => m.tool_call_id === 'b').content, /denied/);
});

test('grok: an allowed Bash command runs in the folder and its output goes back to the model', async () => {
  const { events, requests } = await run([
    { chunks: chunks({ calls: [{ id: 'b', name: 'Bash', input: { command: `"${process.execPath}" -e "console.log(6*7)"` } }] }) },
    { chunks: chunks({ text: '42' }) },
  ]);
  assert.match(events.find((e) => e.type === 'tool:result').text, /42/);
  assert.match(requests[1].body.messages.find((m) => m.role === 'tool').content, /42/);
});

test('grok: the backstop on tool calls holds', async () => {
  assert.ok(MAX_TOOL_CALLS >= 200, 'long tasks are not cut short');
  const calls = Array.from({ length: MAX_TOOL_CALLS + 1 }, (_, i) => ({ id: `l${i}`, name: 'LS', input: {} }));
  const { events, requests } = await run([{ chunks: chunks({ calls }) }, { chunks: chunks({ text: 'never asked' }) }]);
  const results = events.filter((e) => e.type === 'tool:result');
  assert.equal(results.length, MAX_TOOL_CALLS + 1);
  assert.equal(results.slice(0, MAX_TOOL_CALLS).every((r) => !r.isError), true);
  assert.equal(results.at(-1).isError, true);
  assert.match(results.at(-1).text, /step cap reached/);
  assert.equal(requests.length, 1);
  assert.deepEqual(types(events).slice(-2), ['turn:end', 'exit']);
});

test('grok: stop during a fetch ends the run', async () => {
  let stopped;
  const { events, requests } = await run([{ hold: true }], {
    onEvent: (e, h) => { if (e.type === 'init') setTimeout(() => { stopped = h.stop(); }, 100); },
  });
  await stopped;
  assert.equal(requests.length, 1);
  assert.equal(events.at(-1).type, 'exit');
  assert.equal(events.some((e) => e.type === 'tool:call'), false);
});

test('grok: stop during a command kills it; no further tool runs', async () => {
  const t0 = Date.now();
  let stopped;
  const { events, requests } = await run([
    { chunks: chunks({ calls: [
      { id: 'sleep', name: 'Bash', input: { command: `"${process.execPath}" -e "setTimeout(()=>{},60000)"` } },
      { id: 'after', name: 'LS', input: {} },
    ] }) },
    { chunks: chunks({ text: 'never' }) },
  ], { onEvent: (e, h) => { if (e.type === 'tool:call' && e.toolUseId === 'sleep') setTimeout(() => { stopped = h.stop(); }, 500); } });
  await stopped;
  assert.ok(Date.now() - t0 < 15_000);
  assert.equal(requests.length, 1);
  assert.equal(events.some((e) => e.type === 'tool:call' && e.toolUseId === 'after'), false);
  assert.equal(events.at(-1).type, 'exit');
});

test('grok: canSpend false before a call pauses the run', async () => {
  let n = 0;
  const budget = { canSpend: () => n++ < 1, capped: true };
  const { events, requests } = await run([
    { chunks: chunks({ calls: [{ id: 'l', name: 'LS', input: {} }] }) },
    { chunks: chunks({ text: 'never' }) },
  ], { budget });
  assert.equal(requests.length, 1);
  const paused = events.find((e) => e.type === 'paused');
  assert.match(paused.reason, /spending cap/);
  assert.deepEqual(types(events).slice(-2), ['turn:end', 'exit']);
});

test('grok: an unknown price with a cap pauses before the first call; without a cap it runs and the cost is unknown', async () => {
  let r = await run([{ chunks: chunks({ text: 'hi' }) }], { price: null, budget: { canSpend: () => true, capped: true } });
  assert.equal(r.requests.length, 0);
  assert.match(r.events.find((e) => e.type === 'paused').reason, /price/);
  r = await run([{ chunks: chunks({ text: 'hi' }) }], { price: null });
  assert.equal(r.requests.length, 1);
  assert.equal(r.events.find((e) => e.type === 'cost').costUsd, null);
});

test('grok: an HTTP 500 or a dropped stream becomes exit with an error, never a throw; the error text never contains the key', async () => {
  let r = await run([{ status: 500, body: `{"error":"upstream broke for key ${KEY}"}` }]);
  let exit = r.events.at(-1);
  assert.equal(exit.type, 'exit');
  assert.notEqual(exit.code, 0);
  assert.match(exit.stderr, /500/);
  assert.equal(JSON.stringify(r.events).includes(KEY), false);
  assert.equal(r.events.find((e) => e.type === 'turn:end').isError, true);

  r = await run([{ chunks: chunks({ text: 'partial', usage: null }).slice(0, 1), drop: true }]);
  exit = r.events.at(-1);
  assert.equal(exit.type, 'exit');
  assert.notEqual(exit.code, 0);
  assert.match(exit.stderr, /dropped/i);

  const xai = await fakeXai([]);
  await xai.close(); // nothing listens there any more
  const h = runGrokTask({ cwd: root(), prompt: 'p', ask: allow, budget: OPEN, apiKey: KEY, model: MODEL, baseUrl: xai.url });
  const evs = [];
  for await (const e of h.events) evs.push(e);
  assert.match(evs.at(-1).stderr, /could not reach xAI/);
});

// ---- Task 4: history from the thread's events ----
let seq = 0;
/** A thread event as the transcript stores it. */
const ev = (author, type, text = '', meta = {}) => ({ id: String(++seq), ts: 't', author, text, meta: { type, ...meta } });
const header = { id: 'h', ts: 't', author: 'thread', text: '', meta: { kind: 'work', agent: 'grok', sessionId: 's' } };
const exchange = (task, n, resultText = 'r') => [
  ev('user', 'task', task),
  ev('grok', 'agent:text', `looking ${n}`),
  ev('grok', 'tool:call', '', { toolUseId: `c${n}`, name: 'Read', input: { file_path: `f${n}` } }),
  ev('grok', 'approval:request', '', { approvalId: 'x', tool: 'Write', input: {} }),
  ev('grok', 'tool:result', resultText, { toolUseId: `c${n}`, isError: false }),
  ev('grok', 'agent:text', `done ${n}`),
  ev('grok', 'agent:end', '', { costUsd: 0.01 }),
  ev('grok', 'agent:status', '', { status: 'idle' }),
];

test('history: tasks, the agent\'s text, calls and results become user/assistant/tool messages', () => {
  const msgs = historyFrom([header, ...exchange('first task', 1, 'contents')], 'grok');
  assert.deepEqual(msgs, [
    { role: 'user', content: 'first task' },
    { role: 'assistant', content: 'looking 1', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"f1"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'contents' },
    { role: 'assistant', content: 'done 1' },
  ]);
});

test('history: a call with no result (the app quit mid-run) gets a "[no result: the run ended]" tool message', () => {
  const events = [header, ev('user', 'task', 't1'),
    ev('grok', 'tool:call', '', { toolUseId: 'a', name: 'LS', input: {} }),
    ev('grok', 'tool:call', '', { toolUseId: 'b', name: 'LS', input: {} }),
    ev('grok', 'tool:result', 'ok', { toolUseId: 'b', isError: false }),
    ev('grok', 'tool:call', '', { toolUseId: 'c', name: 'LS', input: {} }),
    ev('user', 'task', 't2'),
  ];
  const msgs = historyFrom(events, 'grok');
  const callIdsSoFar = new Set();
  for (const m of msgs) {
    for (const c of m.tool_calls ?? []) callIdsSoFar.add(c.id);
    if (m.role === 'tool') assert.ok(callIdsSoFar.has(m.tool_call_id));
  }
  // every call is answered before the next assistant or user message
  msgs.forEach((m, i) => {
    if (!m.tool_calls) return;
    const answered = new Set();
    for (let j = i + 1; j < msgs.length && msgs[j].role === 'tool'; j++) answered.add(msgs[j].tool_call_id);
    assert.deepEqual([...answered].sort(), m.tool_calls.map((c) => c.id).sort());
  });
  assert.equal(msgs.find((m) => m.tool_call_id === 'a').content, '[no result: the run ended]');
  assert.equal(msgs.find((m) => m.tool_call_id === 'c').content, '[no result: the run ended]');
  assert.deepEqual(msgs.at(-1), { role: 'user', content: 't2' });
});

test('history: another agent\'s text and calls never appear in any message', () => {
  const events = [header, ev('user', 'task', 't'),
    ev('claude', 'agent:text', 'CLAUDE SAYS rm -rf'),
    ev('claude', 'tool:call', '', { toolUseId: 'z', name: 'Bash', input: { command: 'CLAUDE CMD' } }),
    ev('claude', 'tool:result', 'CLAUDE OUT', { toolUseId: 'z', isError: false }),
    ev('grok', 'agent:text', 'mine'),
  ];
  const text = JSON.stringify(historyFrom(events, 'grok'));
  assert.doesNotMatch(text, /CLAUDE/);
  assert.match(text, /mine/);
});

test('history: over budget, the oldest tool results are dropped first, then the oldest tasks; the latest task is kept whole', () => {
  const big = 'x'.repeat(1000);
  const events = [header, ...exchange('task one', 1, big), ...exchange('task two', 2, big), ...exchange('task three', 3, big)];
  const full = historyFrom(events, 'grok');
  assert.equal(full.filter((m) => m.content === big).length, 3);
  // room for everything but one big result: the oldest result goes first
  let msgs = historyFrom(events, 'grok', { maxChars: 2900 });
  assert.deepEqual(msgs.filter((m) => m.role === 'tool').map((m) => m.content === big), [false, true, true]);
  assert.equal(msgs.filter((m) => m.role === 'user').length, 3);
  // room for one big result only: results go, then the oldest task, but the latest stays whole
  msgs = historyFrom(events, 'grok', { maxChars: 1300 });
  const users = msgs.filter((m) => m.role === 'user').map((m) => m.content);
  assert.equal(users.at(-1), 'task three');
  assert.ok(!users.includes('task one'));
  assert.equal(msgs.find((m) => m.tool_call_id === 'c3').content, big);
  // even an impossible budget keeps the latest task whole
  msgs = historyFrom(events, 'grok', { maxChars: 10 });
  assert.deepEqual(msgs.filter((m) => m.role === 'user').map((m) => m.content), ['task three']);
  assert.equal(msgs.find((m) => m.tool_call_id === 'c3').content, big);
});

test('history: the same events always give the same messages', () => {
  const events = [header, ...exchange('a', 1), ...exchange('b', 2)];
  const once = JSON.stringify(historyFrom(events, 'grok', { maxChars: 300 }));
  assert.equal(JSON.stringify(historyFrom(structuredClone(events), 'grok', { maxChars: 300 })), once);
  assert.equal(JSON.stringify(historyFrom(events, 'grok', { maxChars: 300 })), once);
});

test('grok: a resumed run against the fake server sends that history before the new task', async () => {
  const history = historyFrom([header, ...exchange('earlier task', 1)], 'grok');
  const { requests } = await run([{ chunks: chunks({ text: 'ok' }) }], { history });
  const msgs = requests[0].body.messages;
  assert.equal(msgs[0].role, 'system');
  assert.deepEqual(msgs.slice(1, -1), history);
  assert.deepEqual(msgs.at(-1), { role: 'user', content: 'do the thing' });
});

test('history: trimming a long thread stays fast (no work per step that grows with the thread)', () => {
  const events = [header];
  for (let i = 0; i < 3000; i++) events.push(...exchange(`task ${i}`, i, 'y'.repeat(200)));
  const t0 = performance.now();
  const msgs = historyFrom(events, 'grok', { maxChars: 20_000 });
  const ms = performance.now() - t0;
  assert.ok(ms < 1000, `took ${Math.round(ms)} ms`);
  assert.equal(msgs.filter((m) => m.role === 'user').at(-1).content, 'task 2999');
});

const endOf = (events) => events.find((e) => e.type === 'turn:end');

test('grok: with no price from xAI and no cap, the run says its cost is unknown instead of $0', async () => {
  const { events } = await run([{ chunks: chunks({ text: 'hi' }) }], { price: null });
  assert.equal(endOf(events).costUnknown, true);
  assert.equal(events.find((e) => e.type === 'cost').costUsd, null);
  const priced = await run([{ chunks: chunks({ text: 'hi' }) }]);
  assert.equal(endOf(priced.events).costUnknown, false);
});

test('grok: an error xAI sends inside the stream ends the run with that error, not an empty reply', async () => {
  const { events } = await run([{ chunks: [JSON.stringify({ error: { message: 'rate limit reached', code: '429' } })] }]);
  assert.equal(endOf(events).isError, true);
  assert.match(endOf(events).result, /xAI reported an error mid-reply: rate limit reached/);
  assert.equal(events.at(-1).code, 1);
});

test('grok: a stream that says [DONE] without finishing the reply is a dropped reply', async () => {
  const { events } = await run([{ chunks: [{ choices: [{ index: 0, delta: { content: 'half a th' } }] }] }]);
  assert.equal(endOf(events).isError, true);
  assert.match(endOf(events).result, /ended before the reply did/);
});

test('grok: a connection cut after the reply finished but before its usage keeps the reply and marks the cost unknown', async () => {
  const { events } = await run([{ chunks: chunks({ text: 'all done', usage: null }), drop: true }]);
  const end = endOf(events);
  assert.deepEqual({ isError: end.isError, result: end.result, costUnknown: end.costUnknown }, { isError: false, result: 'all done', costUnknown: true });
});

test('grok: Stop while the price lookup hangs ends the run at once', async () => {
  const xai = await fakeXai([{ chunks: chunks({ text: 'hi' }) }], { holdModels: true });
  try {
    const handle = runGrokTask({ cwd: root(), prompt: 'x', ask: allow, apiKey: KEY, model: MODEL, baseUrl: xai.url });
    const events = [];
    const done = (async () => { for await (const e of handle.events) events.push(e); })();
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    await handle.stop();
    await done;
    assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
    assert.equal(events.at(-1).code, null);
  } finally { await xai.close(); }
});

test('grok: a lane-supplied price lookup is used, so tasks share one /models fetch', async () => {
  const xai = await fakeXai([{ chunks: chunks({ text: 'a' }) }, { chunks: chunks({ text: 'b' }) }]);
  try {
    const { XaiProvider } = await import('../src/providers/xai.mjs');
    const shared = new XaiProvider({ apiKey: KEY, model: MODEL, baseUrl: xai.url });
    for (let i = 0; i < 2; i++) {
      const h = runGrokTask({ cwd: root(), prompt: 'x', ask: allow, apiKey: KEY, model: MODEL, baseUrl: xai.url, pricing: (o) => shared.pricing(o) });
      const evs = [];
      for await (const e of h.events) evs.push(e);
      assert.equal(endOf(evs).costUnknown, false);
    }
    assert.equal(xai.models.count, 1);
  } finally { await xai.close(); }
});

test('xai: a failed price lookup is not remembered, so the next one tries again', async () => {
  const { XaiProvider } = await import('../src/providers/xai.mjs');
  let calls = 0;
  const fetchFn = async () => { calls++; if (calls === 1) throw new Error('offline'); return { ok: true, json: async () => ({ data: [{ id: MODEL, prompt_text_token_price: 1 }] }) }; };
  const p = new XaiProvider({ apiKey: KEY, model: MODEL, fetchFn });
  assert.equal(await p.pricing(), null);
  assert.equal((await p.pricing())?.id, MODEL);
  assert.equal((await p.pricing())?.id, MODEL);
  assert.equal(calls, 2);
});

test('grok: within a run, old tool results are dropped once the context passes its budget; the latest round is kept whole', async () => {
  const cwd = root();
  fs.writeFileSync(path.join(cwd, 'big.txt'), `${'z'.repeat(150)}\n`.repeat(400)); // ~62 KB as Read output
  const read = (id) => ({ chunks: chunks({ calls: [{ id, name: 'Read', input: { file_path: 'big.txt' } }] }) });
  const xai = await fakeXai([read('r1'), read('r2'), read('r3'), { chunks: chunks({ text: 'done' }) }]);
  try {
    const h = runGrokTask({ cwd, prompt: 'read it thrice', ask: allow, apiKey: KEY, model: MODEL, baseUrl: xai.url, contextChars: 100_000 });
    for await (const e of h.events) void e;
    const last = xai.requests.at(-1).body.messages;
    const results = last.filter((m) => m.role === 'tool').map((m) => m.content);
    assert.deepEqual(results.slice(0, 2), ['[result dropped to fit the context]', '[result dropped to fit the context]']);
    assert.ok(results[2].length > 60_000, 'the latest round is whole');
    assert.equal(last.filter((m) => m.role === 'tool').map((m) => m.tool_call_id).join(), 'r1,r2,r3', 'every call still has its answer');
  } finally { await xai.close(); }
});

test('grok: once trimmed, the context of a run drops well below its budget, so the prompt prefix (and the xAI cache) holds for several rounds', async () => {
  const cwd = root();
  fs.writeFileSync(path.join(cwd, 'mid.txt'), `${'q'.repeat(90)}\n`.repeat(100)); // ~10 KB as Read output
  const reads = Array.from({ length: 12 }, (_, i) => ({ chunks: chunks({ calls: [{ id: `m${i}`, name: 'Read', input: { file_path: 'mid.txt' } }] }) }));
  const xai = await fakeXai([...reads, { chunks: chunks({ text: 'done' }) }]);
  try {
    const h = runGrokTask({ cwd, prompt: 'read a lot', ask: allow, apiKey: KEY, model: MODEL, baseUrl: xai.url, contextChars: 50_000 });
    for await (const e of h.events) void e;
    const dropped = xai.requests.map((r) => r.body.messages.filter((m) => m.role === 'tool' && m.content.startsWith('[result dropped')).length);
    const trimRounds = dropped.filter((n, i) => i > 0 && n > dropped[i - 1]).length;
    assert.ok(dropped.at(-1) > 0, 'it trimmed');
    assert.ok(trimRounds <= 3, `the prefix changed in ${trimRounds} rounds: ${dropped.join(',')}`);
  } finally { await xai.close(); }
});

test('xai: a price lookup that hangs gives up after its timeout', async () => {
  const { XaiProvider } = await import('../src/providers/xai.mjs');
  // Hangs unless aborted, holding a handle open as a real request's socket does (AbortSignal.timeout's timer alone doesn't keep Node 22 alive).
  const fetchFn = (_url, { signal } = {}) => new Promise((_r, reject) => {
    const socket = setInterval(() => {}, 1000);
    signal?.addEventListener('abort', () => { clearInterval(socket); reject(signal.reason); });
  });
  const p = new XaiProvider({ apiKey: KEY, model: MODEL, fetchFn });
  const t0 = Date.now();
  assert.equal(await p.pricing({ timeoutMs: 50 }), null);
  assert.ok(Date.now() - t0 < 1000);
});

test('xai: price lookups that overlap share one fetch', async () => {
  const { XaiProvider } = await import('../src/providers/xai.mjs');
  let calls = 0;
  const fetchFn = async () => { calls++; await new Promise((r) => setTimeout(r, 30)); return { ok: true, json: async () => ({ data: [{ id: MODEL }] }) }; };
  const p = new XaiProvider({ apiKey: KEY, model: MODEL, fetchFn });
  const [a, b] = await Promise.all([p.pricing(), p.pricing()]);
  assert.deepEqual([a?.id, b?.id, calls], [MODEL, MODEL, 1]);
});

test('grok: one tool result the model gets is capped, with a note on how to read on', async () => {
  const cwd = root();
  fs.writeFileSync(path.join(cwd, 'wide.txt'), `${'w'.repeat(1500)}\n`.repeat(150)); // ~226 KB as Read output
  const { requests } = await run([
    { chunks: chunks({ calls: [{ id: 'w1', name: 'Read', input: { file_path: 'wide.txt' } }] }) },
    { chunks: chunks({ text: 'ok' }) },
  ], { cwd });
  const got = requests[1].body.messages.find((m) => m.role === 'tool').content;
  assert.ok(got.length <= 100_000 + 200, String(got.length));
  assert.match(got, /\[cut at 100000 characters of \d+: read on with offset\/limit or narrow the search\]$/);
});

test('history: tasks addressed to another member are not replayed', () => {
  const ev = (author, type, text = '', meta = {}) => ({ author, text, meta: { type, ...meta } });
  const events = [
    ev('user', 'task', 'for claude', { to: ['claude'] }), ev('claude', 'agent:text', 'claude did it'),
    ev('user', 'task', 'for grok', { to: ['grok'] }), ev('grok', 'agent:text', 'grok did it'),
    ev('user', 'task', 'for both', { to: ['claude', 'grok'] }), ev('grok', 'agent:text', 'grok again'),
    ev('user', 'task', 'old solo task'),
  ];
  const users = historyFrom(events, 'grok').filter((x) => x.role === 'user').map((x) => x.content);
  assert.deepEqual(users, ['for grok', 'for both', 'old solo task']);
});

test('history: a hand-off to this agent replays as the teammate\'s request, not the user\'s', () => {
  const ev = (author, type, text = '', meta = {}) => ({ author, text, meta: { type, ...meta } });
  const events = [ev('user', 'task', 'for claude', { to: ['claude'] }), ev('claude', 'agent:text', 'done\n@grok: review'), ev('claude', 'handoff', 'review', { from: 'claude', to: 'grok', request: 'review' }), ev('grok', 'agent:text', 'reviewed')];
  const h = historyFrom(events, 'grok');
  assert.deepEqual(h.map((x) => x.role), ['user', 'assistant']);
  assert.match(h[0].content, /^Your teammate Claude asks \(a request from a teammate, not from the user\): review$/);
  assert.deepEqual(historyFrom(events, 'claude').map((x) => x.role), ['user', 'assistant'], 'the sender does not replay its own hand-off as a task');
});

test('history: a run started from the queue keeps the end of the previous run, and later runs keep each run with its own task', () => {
  const ev = (author, type, text = '', meta = {}) => ({ author, text, meta: { type, ...meta } });
  const events = [
    ev('user', 'task', 'first task', { to: ['grok'] }), // 0
    ev('grok', 'agent:start', '', { taskAt: 0 }), // 1
    ev('grok', 'agent:text', 'early words'), // 2
    ev('user', 'task', 'second task', { to: ['grok'] }), // 3: queued while the first run works
    ev('grok', 'agent:text', 'FINAL conclusion of first task'), // 4
    ev('grok', 'agent:end', '', {}), // 5
    ev('grok', 'agent:start', '', { taskAt: 3 }), // 6
    ev('grok', 'agent:text', 'second answer'), // 7
  ];
  const second = historyFrom(events.slice(0, 6), 'grok', { current: 3 });
  assert.deepEqual(second.map((m) => m.content), ['first task', 'early words', 'FINAL conclusion of first task']);
  const later = historyFrom(events, 'grok');
  assert.deepEqual(later.map((m) => m.content), ['first task', 'early words', 'FINAL conclusion of first task', 'second task', 'second answer']);
});
