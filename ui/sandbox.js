// The sandbox as the user sees it: its switch beside Auto, the Windows setup, and what a card or a
// thread says about it. Pure functions (tested under Node); every value is escaped. The engine
// writes the words that say what the sandbox does (src/sandbox/sandbox.mjs), so they stay in one place.
import { esc } from './cards.js';

/** Beside the message box of a work thread. `info`: /api/sandbox/info, null until it is known. `busy`: a change is on its way. */
export function sandboxHtml(info, { busy = null } = {}) {
  if (!info) return '';
  const off = busy ? ' disabled' : '';
  const can = info.state !== 'cant';
  // One that is on but can't run stops every task, so it can always be turned off.
  const toggle = can || info.on ? `<button type="button" class="ghost mini" id="sandboxBtn" aria-pressed="${Boolean(info.on)}"${off}>Sandbox: ${info.on ? 'on' : 'off'}</button>` : '';
  const more = info.setup ? `<button type="button" class="ghost mini" id="sandboxSetup"${off}>Set up the sandbox…</button>`
    : can ? '' : `<button type="button" class="ghost mini" id="sandboxCheck"${off}>Check again</button>`;
  const stuck = !can && info.on ? ' <b>It is on for this project, so agents won\'t start until it runs or you turn it off.</b>' : '';
  const says = info.brief ? `<span>${esc(info.brief)}</span><details><summary>What it covers</summary>${esc(info.text)}</details>` : `<span>${esc(info.text)}${stuck}</span>`;
  return `${toggle}${more}${busy ? `<span>${esc(busy)}</span>` : says}`;
}

/** What setting it up on Windows does, before Windows asks for permission. */
export const WINDOWS_SETUP = [
  'Adds a Windows account named srt-sandbox and a small group. Sandboxed commands run as that account.',
  'Adds firewall rules that only affect that account.',
  'Lets that account read the program folders in your user folder and the projects you turn this on for. Your saved logins and browser data stay closed to it.',
  'Windows asks for your permission first. The first setup can take a few minutes.',
  'Commands can still read what that account can read, and there are known ways around the network limits. This is not a security boundary.',
  'You can remove all of it later in Settings.',
];
export const windowsSetupHtml = () => `<ul>${WINDOWS_SETUP.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>`;

/** On a card whose command would run outside the sandbox once allowed. */
export const outsideHtml = (outside) => (outside ? '<div class="why outside">If you allow it, this command runs <b>outside the sandbox</b>, with your account\'s full access.</div>' : '');

const KIND = { write: 'changing', read: 'reading' };
/** What the sandbox kept a command from doing, as far as the system says. */
export function blockedHtml(e, { folder } = {}) {
  const near = (p) => { const t = String(p ?? ''); return folder && t.startsWith(folder) ? t.slice(folder.length).replace(/^[\\/]/, '') : t; };
  const items = (e.meta?.blocked ?? []).map((b) => `${KIND[b.kind] ?? 'reaching'} <code>${esc(near(b.target))}</code>${b.aside ? ` (what it wrote is now <code>${esc(near(b.aside))}</code>)` : b.left ? ' (it could not be moved away: delete it)' : ''}`);
  return items.length ? `<div class="small">The sandbox stopped a command from ${items.join(', ')}.</div>` : '';
}
