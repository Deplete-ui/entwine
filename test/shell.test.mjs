// The desktop window's menus and links.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { SHORTCUTS } from '../ui/keys.js';

const { appMenu, contextMenu, webLink } = createRequire(import.meta.url)('../desktop/shell.cjs');
const acts = { replace: () => {}, learn: () => {}, copyLink: () => {} };

test('desktop: a field offers paste on a right-click; selected text offers copy; elsewhere nothing', () => {
  const roles = (p) => contextMenu(p, acts).map((i) => i.role).filter(Boolean);
  assert.deepEqual(roles({ isEditable: true, editFlags: { canPaste: true } }), ['cut', 'copy', 'paste', 'selectAll']);
  assert.equal(contextMenu({ isEditable: true, editFlags: { canPaste: true } }, acts).find((i) => i.role === 'paste').enabled, true);
  assert.deepEqual(roles({ isEditable: false, selectionText: 'hi' }), ['copy']);
  assert.deepEqual(contextMenu({ isEditable: false, selectionText: ' ' }, acts), []);
});

test('desktop: a misspelled word offers its corrections', () => {
  const got = [];
  const items = contextMenu({ isEditable: true, misspelledWord: 'teh', dictionarySuggestions: ['the'] }, { ...acts, replace: (w) => got.push(w) });
  items.find((i) => i.label === 'the').click();
  assert.deepEqual(got, ['the']);
});

test('desktop: only https, and http on this computer, open in the browser', () => {
  assert.equal(webLink('https://x.dev/a'), 'https://x.dev/a');
  assert.equal(webLink('http://localhost:3000'), 'http://localhost:3000/');
  for (const bad of ['http://x.dev', 'file:///C:/x', 'javascript:1', 'ms-settings:', 'http://localhost.evil.com', 'nope']) assert.equal(webLink(bad), null, bad);
});

test('desktop: the zoom keys work off a Mac, and no menu key takes one of the app\'s own', () => {
  const items = appMenu('win32').flatMap((m) => m.submenu ?? [m]);
  for (const role of ['zoomIn', 'zoomOut', 'resetZoom', 'editMenu']) assert.ok(items.some((i) => i.role === role), role);
  assert.equal(items.some((i) => /reload|devtools/i.test(i.role ?? '')), false, 'Ctrl+R would drop typed text, Ctrl+Shift+I is Choose models');
  const own = SHORTCUTS.filter((s) => s.id).flatMap((s) => s.keys);
  for (const i of items) if (i.accelerator) assert.equal(own.includes(i.accelerator.toLowerCase().replace('commandorcontrol', 'mod')), false, i.accelerator);
});

test('desktop: closing the window while something works asks first', () => {
  const main = fs.readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
  assert.match(main, /win\.on\('close', \(e\) => \{ if \(!mayClose\(\)\) e\.preventDefault\(\); \}\)/);
  assert.match(main, /if \(!mayClose\(\)\) return;/);
});
