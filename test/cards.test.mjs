// What an approval card shows is what Allow approves: tested here as pure functions of the tool input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalBody, toolSummary } from '../ui/cards.js';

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
