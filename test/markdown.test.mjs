// What a model writes, as the app shows it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inline, md } from '../ui/markdown.js';
import { agentLive, workHtml } from '../ui/thread.js';

test('markdown: code is shown exactly, whatever it holds', () => {
  assert.equal(inline('use `**kwargs` and `**opts`'), 'use <code>**kwargs</code> and <code>**opts</code>');
  assert.equal(inline('`` a`b ``'), '<code>a`b</code>');
  assert.equal(md('1. Run it:\n   ```js\n   a < b\n     c\n   ```\n2. Look'), '<ol><li>Run it:</li></ol><pre><code>a &lt; b\n  c</code></pre><ol start="2"><li>Look</li></ol>');
  assert.equal(md('~~~\n```\n~~~'), '<pre><code>```</code></pre>');
});

test('markdown: numbers go on across blank lines', () => {
  assert.equal(md('1. a\n\n2. b'), '<ol><li>a</li></ol><ol start="2"><li>b</li></ol>');
});

test('markdown: web links open in the browser; anything else that calls itself a link is only text', () => {
  const a = (url, text) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  assert.equal(inline('[the docs](https://x.dev/a_b_c)'), a('https://x.dev/a_b_c', 'the docs'));
  assert.equal(inline('See https://x.dev/a_b_c.'), `See ${a('https://x.dev/a_b_c', 'https://x.dev/a_b_c')}.`);
  assert.equal(inline('at http://localhost:3000'), `at ${a('http://localhost:3000/', 'http://localhost:3000')}`);
  assert.equal(inline('[app.js](src/app.js:12)'), '<code>src/app.js:12</code>');
  for (const bad of ['[x](javascript:alert(1))', '[x](http://evil.example)', '[x](data:text/html,1)', 'http://evil.example']) assert.equal(inline(bad).includes('<a'), false, bad);
  assert.equal(inline('[<img src=x>](https://x.dev/"onclick="y)').includes('<img'), false);
  assert.equal(/href="[^"]*"onclick/.test(inline('[a](https://x.dev/"onclick="y)')), false);
});

test('markdown: tables and rules', () => {
  assert.equal(md('| a | b |\n|---|:-:|\n| `x|y` | **2** |\n\nafter'), '<div class="table"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><code>x|y</code></td><td><b>2</b></td></tr></tbody></table></div><p>after</p>');
  assert.equal(md('a | b'), '<p>a | b</p>');
  assert.equal(md('one\n\n---\n\ntwo'), '<p>one</p><hr><p>two</p>');
});

test('markdown: random text never yields markup of its own', () => {
  let seed = 3; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const bits = ['<script>', '"', "'", '`', '``', '**', '_', '*', '[', '](', ')', 'https://a.b/', '|', '\n', '- ', '1. ', '```', '&', 'x', ' ', '\u0000', '0', '#'];
  for (let i = 0; i < 20_000; i++) {
    const text = Array.from({ length: rnd(16) }, () => bits[rnd(bits.length)]).join('');
    const tags = md(text).replace(/<a href="[^"<>]*" target="_blank" rel="noopener noreferrer">|<ol start="\d+">|<div class="table">|<\/?(p|br|b|em|code|pre|ul|ol|li|h4|hr|blockquote|table|thead|tbody|tr|th|td|a|div)>/g, '');
    assert.equal(/[<>\u0000]/.test(tags), false, JSON.stringify(text));
  }
});

const base = (events, agent) => ({ kind: 'work', project: 'p', folders: {}, projects: {}, agents: [], diff: null, agent, events: [{ author: 'thread', meta: { kind: 'work', agent: 'claude' } }, ...events] });

test('work thread: only an approval that really waits has buttons, not one left by a run that ended', () => {
  const ask = (id) => ({ author: 'claude', meta: { type: 'approval:request', approvalId: id, tool: 'Bash', input: { command: 'x' } } });
  const S = base([ask('old'), ask('new')], { status: 'waiting', pending: [{ id: 'new', always: true, alwaysLabel: 'Always allow this exact command' }] });
  const html = workHtml(S);
  assert.equal(agentLive(S), true);
  assert.equal(html.includes('data-approval="old"'), false);
  assert.match(html, /data-approval="new" data-decision="allow"/);
  assert.match(html, /Not answered: the run ended/);
});

test('work thread: a task that waits for the folder says so', () => {
  assert.match(workHtml(base([], { status: 'queued', pending: [] })), /another agent is working in this folder/i);
});
