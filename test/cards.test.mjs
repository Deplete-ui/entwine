// What an approval card shows is what Allow approves: tested here as pure functions of the tool input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalBody, toolSummary, workMenuHtml, commitHtml, handoffHtml, handoffPausedHtml, diffPanelHtml, handoffRulesHtml, chipsHtml } from '../ui/cards.js';

test('cards: a Write card shows the whole content, however long, and says how long it is', () => {
  const content = `${'a'.repeat(5000)}TAIL-SECRET`;
  const html = approvalBody('Write', { file_path: 'C:\\p\\big.txt', content });
  assert.ok(html.includes('TAIL-SECRET'), 'nothing past a preview limit is hidden from the user');
  assert.match(html, /5,011 characters/);
  assert.doesNotMatch(html, /…/);
});

test('cards: Bash shows the command and its folder; Edit shows each old and new text; anything else shows its JSON; all escaped', () => {
  const bash = approvalBody('Bash', { command: 'rm -rf "<b>"' }, { folder: 'C:\\code\\my app' });
  assert.match(bash, /rm -rf &quot;&lt;b&gt;&quot;/);
  assert.match(bash, /C:\\code\\my app/);
  const multi = approvalBody('MultiEdit', { file_path: 'f.js', edits: [{ old_string: 'a<', new_string: 'b>' }, { old_string: 'c', new_string: 'd' }] });
  assert.equal((multi.match(/class="old"/g) ?? []).length, 2);
  assert.match(multi, /a&lt;/);
  assert.match(approvalBody('WebFetch', { url: 'https://x.example/<script>' }), /&lt;script&gt;/);
  assert.equal(toolSummary('Bash', { command: 'git   status\n-s' }), 'git status -s');
  assert.equal(toolSummary('Read', { file_path: 'src/a.js' }), 'src/a.js');
});

// ---- hub step 3: the Activity view ------------------------------------------------------------

const row = (o = {}) => ({ project: 'site', projectName: 'Site', thread: 't1', title: 'fix login', agent: 'claude', status: 'idle', step: '', files: [], costUsd: 0, pending: 0, mtime: 1, ...o });
const item = (o = {}) => ({ id: 'a1', project: 'site', thread: 't1', agent: 'claude', tool: 'Bash', input: { command: 'npm test' }, cwd: 'C:\\site', ts: 1, always: false, ...o });

test('activity: rows, stop buttons and approval cards render escaped', async () => {
  const { activityHtml } = await import('../ui/activity.js');
  const h = activityHtml({
    rows: [row({ thread: 'w', status: 'waiting', step: 'approve Bash', title: '<img src=x onerror=1>' }), row({ thread: 'i', files: ['a.md', 'b.md'], costUsd: 0.75 })],
    approvals: [item({ id: 'no-always', tool: 'Write', input: { file_path: 'a', content: 'b' } }), item({ id: 'yes', thread: 'w', always: true })],
    budget: { summary: '$0.75 billed today', maxUsd: 5 },
  });
  assert.ok(!h.includes('<img src=x'), 'titles are escaped');
  assert.match(h, /&lt;img src=x onerror=1&gt;/);
  assert.match(h, /data-stop="site\/w"/);
  assert.doesNotMatch(h, /data-stop="site\/i"/, 'an idle agent has nothing to stop');
  assert.match(h, /2 files changed/);
  assert.match(h, /\$0\.75/);
  assert.match(h, /data-open="site\/i"/);
  assert.doesNotMatch(h, /data-approval="no-always" data-decision="always"/);
  assert.match(h, /data-approval="yes" data-decision="always"/);
  const labelled = activityHtml({ rows: [], approvals: [item({ always: true, alwaysLabel: 'Always allow Read in C:\\<x>' })], budget: {} });
  assert.match(labelled, />Always allow Read in C:\\&lt;x&gt;<\/button>/, 'the button names what it covers, escaped');
  assert.match(h, /Approvals <span class="count">\(2\)<\/span>/);
  assert.match(h, /\$0\.75 billed today/);
  const plan = activityHtml({ rows: [row({ costUsd: 0.62, billed: false })], approvals: [], budget: {} });
  assert.match(plan, /\$0\.62<\/b><span>on your plan<\/span>/, 'plan usage is not money spent');
  const empty = activityHtml({ rows: [], approvals: [], budget: { summary: '' } });
  assert.match(empty, /No agents yet/);
  assert.match(empty, /Nothing waiting on you/);
});

test('activity: a row whose cost is partly unknown says so', async () => {
  const { activityHtml } = await import('../ui/activity.js');
  assert.match(activityHtml({ rows: [row({ costUsd: 0, costUnknown: true })] }), /<b>cost unknown<\/b>/);
  assert.match(activityHtml({ rows: [row({ costUsd: 0.5, costUnknown: true })] }), /<b>\$0\.50 \+ unknown<\/b>/);
});

test('activity: avatar states follow agent status', async () => {
  const { avatarState } = await import('../ui/activity.js');
  assert.deepEqual(['running', 'waiting', 'paused', 'idle', 'stopped', 'error', 'weird'].map(avatarState), ['working', 'waiting', 'waiting', 'idle', 'asleep', 'asleep', 'idle']);
});

// ---- hub step 4: choosing the agent for a work thread ------------------------------------------

test('ui: the work menu lists every agent and disables an unavailable one with its reason', () => {
  const agents = [
    { id: 'claude', label: 'Claude', available: true, why: null },
    { id: 'grok', label: 'Grok', available: false, why: 'Grok needs an <xAI> API key' },
    { id: 'gemini', label: 'Gemini', available: true, why: null },
  ];
  const html = workMenuHtml(agents, 'site"x');
  assert.deepEqual([...html.matchAll(/data-agent="([^"]+)"/g)].map((m) => m[1]), ['claude', 'grok', 'gemini']);
  const btn = (id) => html.match(new RegExp(`<button[^>]*data-agent="${id}"[^>]*>`))[0];
  assert.match(btn('grok'), / disabled/);
  assert.doesNotMatch(btn('claude'), / disabled/);
  assert.match(btn('grok'), /title="Grok needs an &lt;xAI&gt; API key"/);
  assert.match(html, /data-project="site&quot;x"/);
  assert.doesNotMatch(html, /<xAI>/);
  assert.equal((html.match(/data-agent="[^"]+"[^>]*><span class="avslot"/g) ?? []).length, 3, 'one avatar per agent button');
  assert.equal(workMenuHtml([], 'p').includes('data-agent'), false);
});

// ---- step 5: tandem work ----
test('ui: the work menu offers every available agent together', () => {
  const agents = [
    { id: 'claude', label: 'Claude', available: true, why: null },
    { id: 'grok', label: 'Grok', available: true, why: null },
    { id: 'gemini', label: 'Gemini', available: false, why: 'no key' },
  ];
  const html = workMenuHtml(agents, 'site');
  assert.match(html, /<button[^>]*data-agents="claude,grok"[^>]*data-project="site"[^>]*>.*Together/);
  assert.equal(workMenuHtml([agents[0], agents[2]], 'site').includes('data-agents'), false, 'one available agent: no tandem entry');
});

test('cards: commit, hand-off and paused hand-off rows render escaped with their buttons', () => {
  const commit = { author: 'claude', meta: { type: 'work:commit', branch: 'hub/t/claude', sha: 'abcdef1234', files: ['a<b>.md', 'c.md'] } };
  const c = commitHtml(commit);
  assert.match(c, /Claude committed 2 files on <code>hub\/t\/claude<\/code>/);
  assert.match(c, /a&lt;b&gt;\.md/);
  assert.match(c, /data-diff="claude"/);
  assert.match(c, /data-merge="claude"/);
  assert.doesNotMatch(commitHtml(commit, { merged: true }), /data-merge/, 'no merge once merged');
  assert.match(commitHtml({ author: 'grok', meta: { type: 'work:commit', branch: 'b', error: 'git <failed>' } }), /couldn.t commit.*git &lt;failed&gt;/);
  const h = handoffHtml({ author: 'claude', meta: { type: 'handoff', from: 'claude', to: 'grok', request: '<script>x</script>' } });
  assert.match(h, /Claude → Grok/);
  assert.match(h, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(h, /<script>/);
  assert.match(handoffHtml({ meta: { from: 'claude', to: 'grok', request: 'r', auto: true } }), /automatic/);
  const paused = { meta: { type: 'handoff:paused', from: 'grok', to: 'claude', request: 'r', reason: '6 hand-offs in a row: <wait>' } };
  assert.match(handoffPausedHtml(paused, { open: true }), /6 hand-offs in a row: &lt;wait&gt;/);
  assert.match(handoffPausedHtml(paused, { open: true }), /data-continue/);
  assert.doesNotMatch(handoffPausedHtml(paused, { open: false }), /data-continue/);
});

test('cards: the diff panel and the hand-off rule buttons are escaped and cover every ordered pair', () => {
  const d = diffPanelHtml({ agent: 'claude', branch: 'hub/t/claude', stat: ' a | 1 +', diff: '+<img src=x>', truncated: true });
  assert.match(d, /<pre[^>]*>\+&lt;img src=x&gt;<\/pre>/);
  assert.match(d, /cut/);
  assert.match(d, /data-closediff/);
  const r = handoffRulesHtml(['claude', 'grok', 'gemini'], { claude: 'grok' });
  assert.equal((r.match(/data-rule-after=/g) ?? []).length, 6);
  assert.match(r, /<button[^>]*data-rule-after="claude"[^>]*data-rule-to="grok"[^>]*aria-pressed="true"/);
  assert.match(r, /<button[^>]*data-rule-after="grok"[^>]*data-rule-to="claude"[^>]*aria-pressed="false"/);
});

test('cards: a work thread shows a chip for each member, including agents beyond Claude and Grok', () => {
  const agents = [{ id: 'claude', label: 'Claude', available: true, why: null }, { id: 'gemini', label: 'Gemini', available: false, why: 'no <gemini> CLI' }];
  const html = chipsHtml({ members: ['claude', 'gemini'], lanes: { claude: { model: 'opus' } }, agents });
  assert.match(html, /<b>Claude<\/b>opus/);
  assert.match(html, /<b>Gemini<\/b>default model · <span class="bad">no &lt;gemini&gt; CLI<\/span>/);
  assert.doesNotMatch(html, /Grok/);
  const grok = chipsHtml({ members: ['grok'], lanes: { grok: { model: 'grok-4', problem: 'missing key' } }, agents: [] });
  assert.match(grok, /not signed in: sign in with Grok in Settings/);
});

test('cards: a hand-off whose diff could not be read says so', () => {
  const html = handoffHtml({ meta: { type: 'handoff', from: 'claude', to: 'grok', request: 'review', diffError: 'bad <object>' } });
  assert.match(html, /without Claude's diff \(it could not be read: bad &lt;object&gt;\)/);
});
