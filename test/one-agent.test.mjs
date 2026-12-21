// Step 7, Task 8: entwine works fully with only one agent set up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { chatAvailability, soloNoticeHtml, memberNoticeHtml } from '../ui/cards.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-solo-'));
const fakeKeychain = () => ({ backend: 'fake', v: null, unavailable: () => null, set(_n, v) { this.v = v; }, get() { return this.v; } });
const GROK_PROBLEM = 'XAI_API_KEY is not set (create one at console.x.ai)';
const engine = ({ claude = null, grok = null } = {}) => {
  const c = new MockProvider('claude', { delayMs: 1 }); c.check = () => claude;
  const g = new MockProvider('grok', { delayMs: 1 }); g.check = () => grok;
  return new Engine({ providers: { claude: c, grok: g }, home: tmp(), keychain: fakeKeychain(), probeTools: async () => ({ git: { ok: true }, claude: { found: false } }) });
};
const idle = (e) => new Promise((r) => { const f = (t, d) => { if (t === 'busy' && !d.busy) { e.off('event', f); r(); } }; e.on('event', f); });

test('one agent: chat availability names the one that can answer and why the other cannot', () => {
  const both = chatAvailability({ claude: { problem: null }, grok: { problem: null } });
  assert.deepEqual([both.ready, both.only, both.none, both.missing], [['claude', 'grok'], null, false, []]);
  const solo = chatAvailability({ claude: { problem: null }, grok: { problem: GROK_PROBLEM } });
  assert.deepEqual([solo.ready, solo.only, solo.none], [['claude'], 'claude', false]);
  assert.deepEqual(solo.missing, [{ id: 'grok', why: GROK_PROBLEM }]);
  const none = chatAvailability({ claude: { problem: 'no key' }, grok: { problem: 'no key' } });
  assert.deepEqual([none.only, none.none], [null, true]);
  assert.equal(chatAvailability({}).none, false, 'before the first state arrives, nothing is assumed missing');
});

test('one agent: the notice says which agent is set up, what needs both, and links to Settings', () => {
  assert.equal(soloNoticeHtml(chatAvailability({ claude: { problem: null }, grok: { problem: null } })), '', 'nothing to say with both');
  const html = soloNoticeHtml(chatAvailability({ claude: { problem: null }, grok: { problem: 'no <key>' } }));
  assert.match(html, /Only Claude is set up/);
  assert.match(html, /Both, Collaborate, Joint answer, Blind judge and Review need Grok too/);
  assert.match(html, /data-open-settings/);
  assert.match(html, /Add an xAI key/);
  assert.match(html, /no &lt;key&gt;/);
  assert.doesNotMatch(html, /<key>/);
  const grokOnly = soloNoticeHtml(chatAvailability({ claude: { problem: 'no key' }, grok: { problem: null } }));
  assert.match(grokOnly, /Only Grok is set up/);
  assert.match(grokOnly, /Add an Anthropic key/);
  assert.equal(soloNoticeHtml(chatAvailability({ claude: { problem: 'a' }, grok: { problem: 'b' } })), '', 'said once, by the setup banner');
});

test('one agent: a tandem thread with a member that cannot run says why before you send', () => {
  const agents = [{ id: 'claude', label: 'Claude', available: true, why: null }, { id: 'grok', label: 'Grok', available: false, why: 'Grok needs an <xAI> API key' }];
  const html = memberNoticeHtml(['claude', 'grok'], agents);
  assert.match(html, /Grok can't run in this thread/);
  assert.match(html, /Grok needs an &lt;xAI&gt; API key/);
  assert.match(html, /data-open-settings/);
  assert.equal(memberNoticeHtml(['claude'], agents), '', 'members that can run: no notice');
});

test('one agent: Both, Collaborate, Joint answer, Blind judge and Review answer 409 with the reason', () => {
  const e = engine({ grok: GROK_PROBLEM });
  for (const [what, run] of [['Both', () => e.ask('hi', 'both')], ['Collaborate', () => e.collab('topic', 2)], ['Joint answer', () => e.synth()], ['Blind judge', () => e.synth({ judge: true })], ['Review', () => e.review('claude')]]) {
    assert.throws(run, (err) => err.status === 409 && err.message.includes(`${what} needs both Claude and Grok`) && err.message.includes(GROK_PROBLEM), what);
  }
  assert.equal(e.busy, false, 'nothing started');
});

test('one agent: asking the agent that can run works; asking the one that cannot says why', async () => {
  const e = engine({ grok: GROK_PROBLEM });
  assert.throws(() => e.ask('hi', 'grok'), (err) => err.status === 409 && err.message.includes(GROK_PROBLEM));
  const done = idle(e);
  assert.deepEqual(e.ask('hi', 'claude'), { started: 'ask' });
  await done;
  assert.deepEqual(e.state().events.filter((x) => x.author !== 'user').map((x) => x.author), ['claude']);
});
