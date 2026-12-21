// Keyboard shortcuts, matching the Claude desktop app's where entwine has the same thing.
// `mod` is Ctrl on Windows and Linux, Cmd on a Mac; `ctrl` is Ctrl everywhere.
export const SHORTCUTS = [
  { id: 'help', keys: ['mod+/'], label: 'Show keyboard shortcuts' },
  { id: 'new', keys: ['mod+n'], label: 'New thread' },
  { id: 'next', keys: ['ctrl+tab', 'mod+shift+]'], label: 'Next thread' },
  { id: 'prev', keys: ['ctrl+shift+tab', 'mod+shift+['], label: 'Previous thread' },
  { id: 'stop', keys: ['esc'], label: 'Stop the answer or the agents, or close a menu' },
  { id: 'diff', keys: ['mod+shift+d'], label: 'Show or hide the latest changes in a work thread' },
  { id: 'models', keys: ['mod+shift+i'], label: 'Choose models' },
  { id: 'settings', keys: ['mod+,'], label: 'Settings' },
  { keys: ['enter'], label: 'Send' },
  { keys: ['shift+enter'], label: 'New line' },
  { keys: ['1–9'], label: 'Pick from the open + Work menu' },
];

const BRACKETS = { BracketLeft: '[', BracketRight: ']' }; // by position: with Shift held they report { and }
const ALIASES = { escape: 'esc' };
const SHIFT_FREE = new Set(['/', ',']); // on some keyboard layouts these need Shift

function keyOf(e) {
  const key = BRACKETS[e.code] ?? String(e.key ?? '').toLowerCase();
  return ALIASES[key] ?? key;
}

/** The id of the shortcut a keydown is, or null. */
export function shortcutFor(e, { mac = false } = {}) {
  if (e.altKey) return null; // AltGr reports Ctrl+Alt
  const key = keyOf(e);
  const held = [e.ctrlKey && 'ctrl', e.metaKey && 'meta', e.shiftKey && !SHIFT_FREE.has(key) && 'shift'].filter(Boolean);
  const is = (combo) => {
    const parts = combo.split('+').map((p) => (p === 'mod' ? (mac ? 'meta' : 'ctrl') : p));
    const want = parts.slice(0, -1);
    return parts.at(-1) === key && want.length === held.length && want.every((m) => held.includes(m));
  };
  return SHORTCUTS.find((s) => s.id && s.keys.some(is))?.id ?? null;
}

/** The key after (`dir` 1) or before (-1) `current`, wrapping; null when there are none. */
export function stepKey(keys, current, dir) {
  if (!keys.length) return null;
  const i = keys.indexOf(current);
  if (i < 0) return dir > 0 ? keys[0] : keys.at(-1);
  return keys[(i + dir + keys.length) % keys.length];
}

const NAMES = { ctrl: 'Ctrl', shift: 'Shift', tab: 'Tab', esc: 'Esc', enter: 'Enter' };
const comboHtml = (combo, mac) => combo.split('+').map((p) => `<kbd>${p === 'mod' ? (mac ? '⌘' : 'Ctrl') : NAMES[p] ?? p.toUpperCase()}</kbd>`).join('');

/** The rows of the shortcut list. */
export function shortcutsHtml({ mac = false } = {}) {
  return SHORTCUTS.map((s) => `<div class="krow"><dt>${s.label}</dt><dd>${s.keys.map((k) => comboHtml(k, mac)).join('<span>or</span>')}</dd></div>`).join('');
}
