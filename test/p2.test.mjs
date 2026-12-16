import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { Keychain, resolveKey, findPlaintextKeys, backendFor } from '../src/keychain.mjs';
import { PaneRenderer, wrap } from '../src/panes.mjs';
import { displayWidth } from '../src/render.mjs';
import { parsePositions, assessConvergence, probeFor } from '../src/convergence.mjs';
import { mergeAll, renderMerged } from '../src/merge.mjs';
import { Transcript } from '../src/transcript.mjs';
import { Orchestrator } from '../src/orchestrator.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { Budget } from '../src/budget.mjs';
import { exportToVault, buildNote, slugify, resolveVault } from '../src/obsidian.mjs';

const sink = (extra = {}) => { const s = new Writable({ write(c, _e, cb) { s.text += c; cb(); } }); s.text = ''; return Object.assign(s, extra); };
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

/** Minimal VT: \r, \n, CSI n A (up), CSI J (clear to end of screen). Returns visible lines. */
function screen(raw) {
  const scr = [''];
  let row = 0;
  for (const tok of strip(raw).split(/(\r|\n|\x1b\[\d*A|\x1b\[J)/)) {
    if (tok === '\n') { row++; if (scr.length <= row) scr.push(''); }
    else if (tok === '\r') { /* column 0: next text overwrites via the CSI J that always follows */ }
    else if (/^\x1b\[\d*A$/.test(tok)) row = Math.max(0, row - Number(tok.slice(2, -1) || 1));
    else if (tok === '\x1b[J') { scr.length = row + 1; scr[row] = ''; }
    else if (tok) scr[row] += tok;
  }
  return scr;
}

// --- Keychain --------------------------------------------------------------------------------

function fakeRun(store = {}) {
  const calls = [];
  const run = (cmd, args, input) => {
    calls.push({ cmd, args, input });
    if (cmd === 'secret-tool' && args[0] === 'store') { store.v = input; return { status: 0, stdout: '' }; }
    if (cmd === 'secret-tool' && args[0] === 'lookup') return store.v ? { status: 0, stdout: store.v } : { status: 1, stdout: '' };
    if (cmd === 'security' && args[0] === '-i') { store.v = input.match(/-w "((?:[^"\\]|\\.)*)"/)[1].replace(/\\(.)/g, '$1'); return { status: 0, stdout: '' }; }
    if (cmd === 'security' && args[0] === 'find-generic-password') return store.v ? { status: 0, stdout: `${store.v}\n` } : { status: 44, stdout: '' };
    if (cmd === 'powershell.exe') {
      calls.at(-1).script = fs.readFileSync(args[args.indexOf('-File') + 1], 'utf8');
      if (args.includes('set')) { store.v = input; return { status: 0, stdout: '' }; }
      if (args.includes('get')) return store.v ? { status: 0, stdout: store.v } : { status: 3, stdout: '' };
    }
    return { status: 0, stdout: '' };
  };
  return { run, calls, store };
}

test('keychain: one backend per OS', () => {
  assert.equal(backendFor('darwin'), 'macos-keychain');
  assert.equal(backendFor('linux'), 'linux-secret-service');
  assert.equal(backendFor('win32'), 'windows-credential-manager');
});

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`keychain (${platform}): the secret goes over stdin, never argv, and round-trips`, () => {
    const secret = 'xai-AbC"quote\\back';
    const f = fakeRun();
    const kc = new Keychain({ platform, run: f.run });
    kc.set('xai', secret);
    const setCall = f.calls.findLast((c) => c.input); // then the old duet entry is cleared
    assert.ok(!setCall.args.some((a) => a.includes('AbC')), `secret leaked into argv: ${setCall.args.join(' ')}`);
    assert.ok(setCall.input.includes('AbC'), 'secret sent on stdin');
    assert.equal(kc.get('xai'), secret);
    if (platform === 'win32') {
      assert.match(setCall.script, /CredWriteW/);
      assert.ok(!setCall.script.includes('AbC'), 'the PowerShell script file never contains the secret');
      assert.ok(!fs.existsSync(setCall.args[setCall.args.indexOf('-File') + 1]), 'temp script removed');
    }
  });
}

test('keychain: refuses empty/multi-line secrets; reports a missing backend', () => {
  const kc = new Keychain({ platform: 'linux', run: () => ({ error: Object.assign(new Error('nope'), { code: 'ENOENT' }) }) });
  assert.throws(() => kc.set('xai', ''), /empty or multi-line/);
  assert.throws(() => kc.set('xai', 'a\nb'), /empty or multi-line/);
  assert.match(kc.unavailable(), /secret-tool/);
  assert.equal(kc.get('xai'), null);
});

test('keys: an explicit env var overrides the keychain; keychain is the default', () => {
  const kc = { get: () => 'xai-from-keychain' };
  assert.deepEqual(resolveKey('xai', { env: { XAI_API_KEY: 'xai-env' }, keychain: kc }), { value: 'xai-env', source: 'env' });
  assert.deepEqual(resolveKey('xai', { env: {}, keychain: kc }), { value: 'xai-from-keychain', source: 'keychain' });
  assert.deepEqual(resolveKey('xai', { env: {}, keychain: { get: () => null } }), { value: null, source: null });
});

test('doctor finds plaintext keys in dotfiles', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-home-'));
  fs.writeFileSync(path.join(home, '.zshrc'), 'export PATH=x\nexport XAI_API_KEY="xai-123"\n');
  assert.deepEqual(findPlaintextKeys({ home, cwd: home }), [path.join(home, '.zshrc')]);
});

// --- Panes -----------------------------------------------------------------------------------

test('wrap: word-wraps to display width, hard-splits long words', () => {
  assert.deepEqual(wrap('aaa bbb ccc', 7), ['aaa bbb', 'ccc']);
  assert.deepEqual(wrap('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  assert.ok(wrap('日本語のテキストです', 6).every((l) => displayWidth(l) <= 6));
});

test('panes: every lane visible side by side, rows aligned, each in its own column', async () => {
  const out = sink({ isTTY: true, columns: 80, rows: 20 });
  const r = new PaneRenderer(out, { colors: false, frameMs: 5 });
  const a = r.lane('claude'), b = r.lane('grok');
  a.write('REST first. Every engineer knows it.\n');
  b.write('Agree on REST.\nPushback: overstated.\n');
  await tick();
  a.end('[claude done]');
  b.end('[grok done]');
  r.close();
  const s = screen(out.text).filter((l) => l.trim());
  assert.match(s[0], /^── claude ─+ │ ── grok ─+$/);
  assert.match(s[1], /^REST first\. Every engineer knows it\. +│ Agree on REST\.$/);
  assert.match(s[2], /^\[claude done\] +│ Pushback: overstated\.$/);
  assert.match(s[3], /^ +│ \[grok done\]$/);
  for (const l of screen(out.text)) assert.ok(displayWidth(l) <= 80, `row too wide: ${l}`);
});

test('panes: a fast lane never waits on a slow one beyond the screen height', async () => {
  const out = sink({ isTTY: true, columns: 80, rows: 8 });
  const r = new PaneRenderer(out, { colors: false, frameMs: 5 });
  const fast = r.lane('claude'), slow = r.lane('grok');
  for (let i = 0; i < 30; i++) fast.write(`line ${i}\n`);
  await tick();
  // The live region is bounded by the screen; earlier rows were committed with grok's column blank.
  const visibleLive = screen(out.text).filter((l) => /line \d+/.test(l));
  assert.ok(visibleLive.length >= 25, 'fast lane output reached the screen');
  slow.write('finally here\n');
  fast.end(); slow.end(); r.close();
  const s = screen(out.text);
  assert.ok(s.some((l) => /│ finally here$/.test(l)), 'slow lane continues lower in its own column');
  assert.ok(s.findIndex((l) => /line 29/.test(l)) > 0);
});

test('panes: N lanes (3 teammates) fit and stay aligned', () => {
  assert.equal(PaneRenderer.fits(2, 80), true);
  assert.equal(PaneRenderer.fits(3, 80), false);
  assert.equal(PaneRenderer.fits(3, 120), true);
  const out = sink({ isTTY: true, columns: 120, rows: 20 });
  const r = new PaneRenderer(out, { colors: false, frameMs: 5 });
  const lanes = ['claude', 'grok', 'gemini'].map((n) => r.lane(n));
  lanes.forEach((l, i) => { l.write(`answer ${i}\n`); l.end(); });
  r.close();
  const s = screen(out.text).filter((l) => l.trim());
  assert.equal(s[0].split('│').length, 3);
  assert.match(s[1], /answer 0 +│ answer 1 +│ answer 2/);
});

test('orchestrator: panes on wide terminals, status-line renderer on narrow ones', async () => {
  for (const [columns, expectPanes] of [[100, true], [60, false]]) {
    const out = sink({ isTTY: true, columns, rows: 30 });
    const o = new Orchestrator({ providers: { claude: new MockProvider('claude'), grok: new MockProvider('grok') }, transcript: new Transcript(), out, tty: true });
    await o.say('hi', ['claude', 'grok']);
    assert.equal(/── claude ─+ │ ── grok/.test(strip(out.text)), expectPanes, `columns=${columns}`);
  }
});

// --- Convergence -----------------------------------------------------------------------------

const withPositions = (body, ...lines) => `${body}\n\n### Positions\n${lines.map((l) => `- ${l}`).join('\n')}`;

test('positions: parses AGREE / DISAGREE with reasons, and "none"', () => {
  const p = parsePositions(withPositions('text', 'AGREE: REST first', 'DISAGREE: panes before Gemini | visibility matters more', '**DISAGREE**: keychain order — not urgent'));
  assert.deepEqual(p.agree, ['REST first']);
  assert.deepEqual(p.disagree, [{ text: 'panes before Gemini', reason: 'visibility matters more' }, { text: 'keychain order', reason: 'not urgent' }]);
  assert.equal(parsePositions(withPositions('t', 'AGREE: x', 'DISAGREE: none')).none, true);
  assert.equal(parsePositions('no block here'), null);
});

test('convergence: N-generic diff — converged, contested (deduped, credited), unknown', () => {
  const none = withPositions('a', 'DISAGREE: none');
  assert.equal(assessConvergence([{ name: 'claude', text: none }, { name: 'grok', text: none }, { name: 'gemini', text: none }]).status, 'converged');
  const c = assessConvergence([
    { name: 'claude', text: withPositions('a', 'DISAGREE: ship panes before the third provider | fairness') },
    { name: 'grok', text: withPositions('b', 'DISAGREE: panes ship before third provider') },
    { name: 'gemini', text: withPositions('c', 'DISAGREE: none') },
  ]);
  assert.equal(c.status, 'contested');
  assert.equal(c.contested.length, 1);
  assert.deepEqual(c.contested[0].by, ['claude', 'grok']);
  assert.match(probeFor(c.contested), /1\. ship panes before the third provider \(raised by claude and grok\)/);
  const u = assessConvergence([{ name: 'claude', text: none }, { name: 'grok', text: 'forgot the block' }]);
  assert.deepEqual([u.status, u.missing], ['unknown', ['grok']]);
});

const SA = '## Agreed\n- Use REST with an OpenAPI spec first\n## Open questions\n- How many clients?\n## Plan\n- Ship REST plus OpenAPI';
const SB = '## Agreed\n- Start with REST and an OpenAPI spec\n## Open questions\n- Whether juniors know REST\n## Plan\n- Ship REST + OpenAPI from day one';

/** Mock teammate: answers rounds by a script, and writes the synthesis format when asked. */
function scripted(name, rounds) {
  let n = 0;
  return new MockProvider(name, {
    reply: (events) => {
      const d = [...events].reverse().find((e) => e.author === 'directive');
      if (d?.meta?.directive === 'joint-synthesis') return name === 'claude' ? SA : SB;
      return rounds[Math.min(n++, rounds.length - 1)];
    },
  });
}

test('collab stops early once nobody disputes anything (and says so)', async () => {
  const t = new Transcript();
  const out = sink();
  const providers = {
    claude: scripted('claude', ['blind A', withPositions('r2', 'DISAGREE: none')]),
    grok: scripted('grok', ['blind B', withPositions('r2', 'AGREE: REST', 'DISAGREE: none')]),
  };
  await new Orchestrator({ providers, transcript: t, out }).collab('REST or GraphQL?', 5);
  const ds = t.events.filter((e) => e.author === 'directive').map((e) => e.meta.directive);
  assert.deepEqual(ds, ['blind', 'round', 'joint-synthesis'], 'rounds 3-5 skipped');
  assert.match(strip(out.text), /round 2: converged\. Nobody disputes anything\. Skipping the remaining 3 round\(s\)/);
  assert.equal(t.events.find((e) => e.meta?.kind === 'convergence').meta.hidden, true);
});

test('collab probes contested points next round and carries leftovers into the synthesis', async () => {
  const t = new Transcript();
  const out = sink();
  const providers = {
    claude: scripted('claude', ['blind A', withPositions('r2', 'DISAGREE: panes before Gemini | visibility'), withPositions('r3', 'DISAGREE: panes before Gemini | still')]),
    grok: scripted('grok', ['blind B', withPositions('r2', 'DISAGREE: none'), withPositions('r3', 'DISAGREE: none')]),
  };
  await new Orchestrator({ providers, transcript: t, out }).collab('plan P2', 3);
  const round3 = t.events.filter((e) => e.meta?.directive === 'round')[1].text;
  assert.match(round3, /Still contested after the last round:\n1\. panes before Gemini \(raised by claude\)/);
  assert.match(strip(out.text), /### Still contested \(from the last round's positions\)\n- panes before Gemini \(still\) _\(raised by claude\)_/);
});

test('collab: the cost cap stops rounds early and goes straight to the synthesis', async () => {
  const t = new Transcript();
  const out = sink();
  const grok = Object.assign(scripted('grok', ['blind B', withPositions('r', 'DISAGREE: x | y')]), { billed: true, estimate: async () => 0.2 });
  const claude = scripted('claude', ['blind A', withPositions('r', 'DISAGREE: x | y')]);
  const budget = new Budget({ maxUsd: 0.5 });
  const o = new Orchestrator({ providers: { claude, grok }, transcript: t, out, budget });
  grok.stream = (async function* (events, opts) { budget.record('grok', { costUsd: 0.16, billed: true }); yield* MockProvider.prototype.stream.call(this, events, opts); }).bind(grok);
  await o.collab('q', 6);
  const rounds = t.events.filter((e) => ['blind', 'round'].includes(e.meta?.directive)).length;
  assert.ok(rounds < 6, `stopped early after ${rounds} round(s)`);
  assert.match(strip(out.text), /Stopping rounds early and moving to the joint synthesis/);
});

// --- N-lane merge ----------------------------------------------------------------------------

test('merge is N-generic: shared by all, shared by some, and one-sided, all credited', () => {
  const C = '## Agreed\n- Keychain for API keys first\n- Panes as N slots\n## Plan\n- Write the MCP design note';
  const G = '## Agreed\n- Keychain for the API keys comes first\n- Gemini waits until P3\n## Plan\n- Write the MCP design note now';
  const M = '## Agreed\n- API keys go in the keychain first\n- Panes are N slots\n## Plan\n- Local models first';
  const m = mergeAll([C, G, M], { names: ['claude', 'grok', 'gemini'] });
  assert.equal(m.agreed.shared.length, 1);
  assert.deepEqual(m.agreed.partial.map((p) => p.by), [['claude', 'gemini']]);
  assert.deepEqual(m.agreed.only.map((o) => o.by), ['grok']);
  const md = renderMerged(m);
  assert.match(md, /claude, grok and gemini's independent syntheses/);
  assert.match(md, /_\(all\)_/);
  assert.match(md, /_\(claude and gemini\)_/);
});

// --- Obsidian export -------------------------------------------------------------------------

async function finishedSession(file = null) {
  const t = new Transcript({ file });
  const providers = {
    claude: scripted('claude', ['blind A', withPositions('r2', 'DISAGREE: panes before Gemini | visibility')]),
    grok: scripted('grok', ['blind B', withPositions('r2', 'DISAGREE: none')]),
  };
  await new Orchestrator({ providers, transcript: t, out: sink() }).collab('Should a small team start with REST or GraphQL?', 2);
  return t;
}

test('obsidian: files the synthesis + dissent with frontmatter, not the raw transcript', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'Claude brain-'));
  fs.mkdirSync(path.join(vault, '.obsidian'));
  const t = await finishedSession(path.join(vault, '..', `entwine-test-${process.pid}.jsonl`));
  const now = new Date('2026-12-14T12:00:00Z');
  const r = exportToVault({ vault, transcript: t, now });
  assert.equal(r.file, path.join(vault, 'entwine', '2026-12-14-should-a-small-team-start-with-rest-or-graphql.md'));
  assert.equal(r.isVault, true);
  const note = fs.readFileSync(r.file, 'utf8');
  assert.match(note, /^---\ntitle: "Should a small team start with REST or GraphQL\?"\ndate: 2026-12-14\ntype: entwine-session\n/);
  assert.match(note, /outcome: "contested"/);
  assert.match(note, /## Joint synthesis/);
  assert.match(note, /### Still contested[\s\S]*panes before Gemini/);
  assert.ok(!note.includes('blind A') && !note.includes('blind B'), 'raw turns are not exported');
  assert.match(fs.readFileSync(r.index, 'utf8'), /- \[\[entwine\/2026-12-14-should-a-small-team-start-with-rest-or-graphql\|Should a small team/);
  const again = exportToVault({ vault, transcript: t, now });
  assert.match(again.file, /-2\.md$/, 'never overwrites an existing note');
});

test('obsidian: refuses with nothing to file, a missing vault, or no vault configured', async () => {
  const t = new Transcript();
  t.append('user', 'hi');
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
  assert.throws(() => exportToVault({ vault, transcript: t }), /nothing to export yet/);
  assert.throws(() => exportToVault({ vault: path.join(vault, 'nope'), transcript: t }), /vault folder not found/);
  assert.throws(() => exportToVault({ vault: null, transcript: t }), /no vault/);
  assert.equal(resolveVault(null, { OBSIDIAN_VAULT_PATH: 'C:\\Users\\me\\Claude brain' }), 'C:\\Users\\me\\Claude brain');
  assert.equal(slugify('Plan P2: keychain & panes!'), 'plan-p2-keychain-panes');
  assert.ok(buildNote(await finishedSession()).body.includes('type: entwine-session'));
});

test('merge marks a one-sided point that sits inside a teammate\'s broader bullet', () => {
  const C = '## Agreed\n- §6 uses canonical JSON with sorted keys, NFC strings, resolved canonical paths and directory overlap, and any two exec calls in a round conflict\n## Plan\n- x y z';
  const G = '## Agreed\n- Any two exec calls in a round conflict\n- A session call cap sits beside the round caps\n## Plan\n- q r s';
  const m = mergeAll([C, G], { names: ['claude', 'grok'] });
  const only = Object.fromEntries(m.agreed.only.map((o) => [o.text, o.coveredBy ?? null]));
  assert.deepEqual(only['Any two exec calls in a round conflict'], ['claude']);
  assert.equal(only['A session call cap sits beside the round caps'], null);
  assert.match(renderMerged(m), /_\(grok · also inside claude's broader point\)_/);
});

test('obsidian: readable titles, and long pasted questions are capped in the note', async () => {
  const { titleOf } = await import('../src/obsidian.mjs');
  assert.equal(titleOf('Design review, as teammates. Below is the doc...'), 'Design review, as teammates');
  assert.equal(titleOf('word '.repeat(40)).endsWith('…'), true);
  const t = await finishedSession();
  t.events[0].text = `Big question. ${'filler '.repeat(400)}`;
  const { body } = buildNote(t);
  assert.match(body, /… \(truncated; the full question is in the transcript\)/);
  assert.match(body, /title: "Big question"/);
});

test('claude lane reports its model from the CLI init event', async () => {
  const { ClaudeCodeProvider } = await import('../src/providers/claude-code.mjs');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const spawnFn = () => {
    const c = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kill() {} });
    c.stdin.on('finish', () => {
      for (const l of [{ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: 'claude-test-1', claude_code_version: '1.0', apiKeySource: 'ANTHROPIC_API_KEY' }, { type: 'result', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.001 }]) c.stdout.write(JSON.stringify(l) + '\n');
      c.stdout.end(); c.exitCode = 0; setImmediate(() => c.emit('close', 0));
    });
    c.stdin.resume();
    return c;
  };
  const t = new Transcript();
  const o = new Orchestrator({ providers: { claude: new ClaudeCodeProvider({ spawnFn, apiKey: 'sk-ant-api03-test' }), grok: new MockProvider('grok') }, transcript: t, out: sink() });
  await o.say('hi', ['claude']);
  assert.equal(t.lastBy('claude').meta.model, 'claude-test-1');
  assert.equal(t.lastBy('claude').meta.billed, true, 'an API key: billed');
});
