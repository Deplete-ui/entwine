import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { shortcutFor, stepKey, shortcutsHtml, SHORTCUTS } from '../ui/keys.js';

const UI = (f) => fs.readFileSync(new URL(`../ui/${f}`, import.meta.url), 'utf8');
/** A keydown as the browser reports it. */
const press = (key, mods = '', code = '') => ({ key, code, ctrlKey: mods.includes('c'), metaKey: mods.includes('m'), shiftKey: mods.includes('s'), altKey: mods.includes('a') });
const win = (...a) => shortcutFor(press(...a), { mac: false });
const mac = (...a) => shortcutFor(press(...a), { mac: true });

test('keys: Windows and Linux shortcuts match Claude desktop', () => {
  assert.deepEqual([win('/', 'c'), win('n', 'c'), win('Tab', 'c'), win('Tab', 'cs'), win('}', 'cs', 'BracketRight'), win('{', 'cs', 'BracketLeft'), win('Escape'), win('D', 'cs'), win('I', 'cs'), win(',', 'c')],
    ['help', 'new', 'next', 'prev', 'next', 'prev', 'stop', 'diff', 'models', 'settings']);
});

test('keys: on a Mac Cmd replaces Ctrl, except Ctrl+Tab', () => {
  assert.deepEqual([mac('n', 'm'), mac('/', 'm'), mac('Tab', 'c'), mac('Tab', 'cs'), mac('d', 'ms')], ['new', 'help', 'next', 'prev', 'diff']);
  assert.deepEqual([mac('n', 'c'), mac('Tab', 'm')], [null, null]);
});

test('keys: typing is never taken: plain letters, extra modifiers and AltGr', () => {
  for (const a of [['n'], ['/'], ['Tab'], ['Tab', 's'], ['N', 'cs'], ['n', 'ca'], ['d', 'c'], ['Escape', 'c'], ['Enter'], ['c', 'c'], ['v', 'c']]) assert.equal(win(...a), null, a.join(' '));
  assert.equal(win('/', 'cs'), 'help', 'layouts where / needs Shift');
});

test('keys: next and previous thread wrap around; from an unsaved thread they start at an end', () => {
  const keys = ['a', 'b', 'c'];
  assert.deepEqual([stepKey(keys, 'a', 1), stepKey(keys, 'c', 1), stepKey(keys, 'a', -1), stepKey(keys, 'new', 1), stepKey(keys, 'new', -1), stepKey([], 'a', 1)], ['b', 'a', 'c', 'a', 'c', null]);
});

test('keys: the shortcut list shows every shortcut, in the names of this computer\'s keys', () => {
  const w = shortcutsHtml({ mac: false }); const m = shortcutsHtml({ mac: true });
  for (const s of SHORTCUTS) assert.ok(w.includes(s.label), s.label);
  assert.match(w, /<kbd>Ctrl<\/kbd><kbd>N<\/kbd>/);
  assert.match(m, /<kbd>⌘<\/kbd><kbd>N<\/kbd>/);
  assert.doesNotMatch(w, /⌘/);
});

test('keys: the page acts on every shortcut, and only one listener handles Escape', () => {
  const app = UI('app.js');
  for (const id of new Set(SHORTCUTS.map((s) => s.id).filter(Boolean))) assert.match(app, new RegExp(`\\n    ${id}: `), id);
  assert.equal(app.match(/'Escape'/g)?.length ?? 0, 0, 'ui/keys.js owns Escape');
  assert.match(UI('index.html'), /id="keysDlg"/);
});
