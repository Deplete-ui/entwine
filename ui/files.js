// Typing @ in the message box offers the project's files. Pure functions (tested under Node); the
// list itself comes from /api/files.
import { esc } from './cards.js';

/** The "@word" right before the caret: `{ start, query }`, or null when the user isn't naming a file. */
export function atToken(text, caret) {
  const m = /(?:^|[\s(])@([^\s@"]*)$/.exec(String(text).slice(0, caret));
  return m ? { start: caret - m[1].length - 1, query: m[1] } : null;
}

/** The text with the token replaced by the chosen file, and where the caret goes. */
export function insertFile(text, caret, token, file) {
  const word = `@${/[\s,;'`|<>]|[.:!?)\]}]$/.test(file) ? `"${file}"` : file} `;
  return { text: text.slice(0, token.start) + word + text.slice(caret).replace(/^ /, ''), caret: token.start + word.length };
}

/** What a key does while the list is open: move (1 or -1), 'take', 'close', or null to leave it alone. */
export function pickKey(e) {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing) return null;
  return { ArrowDown: 1, ArrowUp: -1, Enter: 'take', Tab: 'take', Escape: 'close' }[e.key] ?? null;
}

export function filePickHtml(files, at) {
  return files.map((f, i) => `<button type="button" role="option" id="file-${i}" data-file="${esc(f)}" aria-selected="${i === at}" tabindex="-1">${esc(f)}</button>`).join('');
}
