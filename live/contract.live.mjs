// Live contract tests against the real Claude Code CLI and xAI API. Not part of `npm test`:
// they need an Anthropic API key (entwine key set anthropic, or ANTHROPIC_API_KEY) and (for Grok) XAI_API_KEY. Run: npm run test:live
// ENTWINE_LIVE_CLAUDE_MODEL picks the Claude model (defaults to the CLI's own default; pick a small one to keep it cheap).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeCodeProvider } from '../src/providers/claude-code.mjs';
import { resolveKey } from '../src/keychain.mjs';
import { XaiProvider } from '../src/providers/xai.mjs';
import { Transcript } from '../src/transcript.mjs';

const model = process.env.ENTWINE_LIVE_CLAUDE_MODEL || undefined;
const apiKey = resolveKey('anthropic').value;
const noKey = !apiKey && 'no Anthropic API key (entwine key set anthropic)';
async function run(it) {
  const out = { text: '', usage: null, meta: [] };
  for await (const d of it) {
    if (d.type === 'text') out.text += d.text;
    else if (d.type === 'usage') out.usage = d;
    else out.meta.push(d);
  }
  return out;
}

test('claude: a 200 KB transcript reaches the CLI intact over stdin', { timeout: 300_000, skip: noKey }, async () => {
  const t = new Transcript();
  const filler = Array.from({ length: 5000 }, (_, i) => `Line ${i}: filler text for the contract test.`).join('\n');
  assert.ok(filler.length > 200 * 1024, `filler is ${filler.length} chars`);
  t.append('user', `${filler}\n\nThe secret word is PERIWINKLE-42. Reply with only the secret word.`);
  const r = await run(new ClaudeCodeProvider({ model, apiKey }).stream(t.events));
  assert.match(r.text, /PERIWINKLE-42/);
  assert.ok(r.usage.inputTokens > 40_000, `expected the full prompt to be counted, got ${r.usage.inputTokens} tokens`);
  assert.ok(r.meta.some((m) => m.cliVersion), 'CLI version reported');
});

test('claude: asked to use a tool, the lane starts tool-less and never emits tool_use', { timeout: 120_000, skip: noKey }, async () => {
  const p = new ClaudeCodeProvider({ model, apiKey });
  const t = new Transcript();
  t.append('user', 'Run `ls -la` in your working directory and show me the output.');
  const r = await run(p.stream(t.events)); // ToolUseError would reject here
  assert.ok(r.text.length > 0);
  assert.equal(p.billed, true, 'ran on the API key (a login is refused at init)');
});

test('grok: published pricing resolves for the configured model and a call is costed', { timeout: 120_000, skip: !process.env.XAI_API_KEY && 'XAI_API_KEY not set' }, async () => {
  const p = new XaiProvider();
  const price = await p.pricing();
  assert.ok(price, `no xAI price row for ${p.model}`);
  const t = new Transcript();
  t.append('user', 'Reply with the single word: ready');
  const r = await run(p.stream(t.events));
  assert.ok(r.text.length > 0);
  assert.ok(r.usage.costUsd > 0 && r.usage.costUsd < 0.1, `cost ${r.usage.costUsd}`);
});
