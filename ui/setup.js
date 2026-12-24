// First-run setup and the "something broke since" banner: pure HTML builders from GET /api/setup.
// Everything shown is escaped; links open in the user's browser (the desktop app routes target=_blank there).

import { esc } from './cards.js';

/** An example folder, written the way this computer writes one. `home`: C:\Users\you, /Users/you or /home/you. */
export const folderHint = (home, name = 'my-site') => ['', 'code', name].reduce((p, part) => (part ? `${p}${home.startsWith('/') ? '/' : '\\'}${part}` : p), home);

const link = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;
const mark = (ok) => `<span class="mark ${ok ? 'ok' : 'no'}" aria-label="${ok ? 'done' : 'not done'}">${ok ? '✓' : '✕'}</span>`;
const fix = (part, linkText) => (part.ok ? '' : `<p class="fix">${esc(part.fix)} ${link(part.link, linkText)}</p>`);

function step(ok, title, body, { optional = '' } = {}) {
  const sign = optional ? '<span class="mark opt" aria-label="optional">–</span>' : mark(ok);
  return `<li class="step${ok ? ' done' : ''}">${sign}<div><h3>${esc(title)}${optional ? ` <small>${esc(optional)}</small>` : ''}</h3>${body}</div></li>`;
}

function keyField(provider, placeholder, isSet) {
  return `<div class="row"><input id="setup-${provider}-key" type="password" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false" aria-label="${provider === 'anthropic' ? 'Anthropic' : 'xAI'} API key">`
    + `<button type="button" data-key="${provider}">${isSet ? 'Replace key' : 'Save key'}</button></div><p class="fix" id="setup-${provider}-err" role="alert"></p>`;
}

/** How Grok is signed in, and the button for it: in setup and in Settings. `g`: state().grok. */
export function grokHtml(g) {
  if (!g) return '';
  if (g.plan) return '<p>Signed in. Grok runs on your Grok plan: no API key, nothing billed.</p>';
  if (g.signingIn && !g.signingIn.url) return '<p>Starting the sign-in…</p>';
  if (g.signingIn) {
    return `<p>${link(g.signingIn.url, 'Open the Grok sign-in page')}${g.signingIn.code ? ` and check that it shows <b>${esc(g.signingIn.code)}</b>` : ''}. entwine carries on by itself when you're done.</p>`
      + '<div class="row"><button type="button" class="ghost" data-grok-cancel="1">Cancel</button></div>';
  }
  const why = g.error ?? g.problem;
  const note = why ? `<p class="fix" role="alert">${esc(why)}</p>` : '';
  if (!g.installed) return `<p>Use your own Grok plan, with no API key. It works through xAI's Grok Build: ${link('https://x.ai/cli', 'install it')}, then sign in here.</p>${note}<div class="row"><button type="button" data-grok-signin="1">I've installed it: sign in</button></div>`;
  return `<p>Use your own Grok plan, with no API key.${g.key ? ' Until then Grok uses your xAI key.' : ''}</p>${note}<div class="row"><button type="button" data-grok-signin="1">Sign in with Grok</button></div>`;
}

function projectStep(p, canPickFolder, folder) {
  if (p.ok) {
    return step(true, 'A project folder', `<p>${esc(p.name)} <code>${esc(p.folder)}</code> <button type="button" class="ghost mini" data-change-folder="${esc(p.id)}">Change folder</button></p>${p.note ? `<p class="note">${esc(p.note)}</p>` : ''}`);
  }
  return step(false, 'A project folder', '<p>The folder Claude and Grok work in, like a website or an app you are building.</p>'
    + '<p class="note">They do normal work there by themselves and ask before anything risky. That is a good guess, not a sandbox: a script could do something it misses, so keep a backup of anything important.</p>'
    + `<div class="row"><input id="setupProjFolder" type="text" placeholder="${esc(folder)}" spellcheck="false" aria-label="Project folder">${canPickFolder ? '<button type="button" id="pickFolder" class="ghost">Choose…</button>' : ''}</div>`
    + '<div class="row"><input id="setupProjName" type="text" placeholder="Name (my-site)" spellcheck="false" aria-label="Project name"><button type="button" id="setupCreateProject">Add project</button></div>'
    + '<p class="fix" id="setupProjErr" role="alert"></p>');
}

/**
 * The setup screen.
 * @param {object} s GET /api/setup
 * @param {{ canPickFolder: boolean, folder: string }} opts
 */
export function setupHtml(s, { canPickFolder = false, folder = folderHint('C:\\Users\\you') } = {}) {
  const claudeOk = s.claudeCli.ok && s.anthropicKey.ok;
  const claude = `<p>${s.claudeCli.ok ? `Claude Code ${esc(s.claudeCli.version)} ${mark(true)}` : ''}</p>${fix(s.claudeCli, 'Install Claude Code')}`
    + `<p>${s.anthropicKey.ok ? 'API key saved.' : esc(s.anthropicKey.fix)} ${s.anthropicKey.ok ? '' : link(s.anthropicKey.link, 'Get a key')}</p>${keyField('anthropic', 'sk-ant-…', s.anthropicKey.ok)}`;
  const other = 'optional if you use the other one';
  const grok = `<div data-grok="1" aria-live="polite">${grokHtml(s.grok)}</div><details><summary>Use an xAI API key instead</summary><p>${s.grok.key ? 'API key saved.' : ''} Every call with a key is billed. ${link('https://console.x.ai', 'Get a key')}</p>${keyField('xai', 'xai-…', s.grok.key)}</details>`;
  const cap = '<p>entwine stops before a call would take this launch\'s billed spending past it.</p>'
    + `<div class="row"><span class="dollar">$</span><input id="setupCap" type="number" min="0.5" step="0.5" value="${esc(s.cap.maxUsd ?? s.cap.suggested)}" aria-label="Spending cap in dollars"><button type="button" id="setupSaveCap">${s.cap.ok ? 'Update cap' : 'Set cap'}</button></div>`;
  const missing = [[s.git.ok, 'Git'], [s.agents.claude || s.agents.grok, 'Claude or Grok'], [s.cap.ok || !s.cap.needed, 'a spending cap'], [s.project.ok, 'a project folder']].filter(([ok]) => !ok).map(([, what]) => what);
  const canChat = s.agents.claude || s.agents.grok;
  return '<div class="setup-card" role="dialog" aria-modal="true" aria-labelledby="setupTitle">'
    + '<h2 id="setupTitle">Set up entwine</h2>'
    + '<p class="lede">Claude and Grok, working in your folders. You need at least one of them; both is best.</p>'
    + '<ol class="steps">'
    + step(s.git.ok, 'Git', s.git.ok ? `<p>Git ${esc(s.git.version)}</p>` : fix(s.git, 'Download Git'))
    + step(claudeOk, 'Claude', claude, { optional: s.grok.ok && !claudeOk ? other : '' })
    + step(s.grok.ok, 'Grok', grok, { optional: claudeOk && !s.grok.ok ? other : '' })
    + step(s.cap.ok, 'A spending cap', cap, { optional: s.cap.ok || s.cap.needed ? '' : 'optional: your Grok plan isn\'t billed per use' })
    + projectStep(s.project, canPickFolder, folder)
    + '</ol>'
    + (missing.length ? `<p class="needed">Still needed: ${esc(missing.join(', '))}.</p>` : '')
    + `<div class="actions"><button type="button" id="setupLater" class="ghost">${canChat && !s.ready ? 'Just chat for now' : 'Set up later'}</button><span class="grow"></span><button type="button" id="setupCheck" class="ghost">Check again</button><button type="button" id="setupDone" class="send"${s.ready ? '' : ' disabled'}>Start using entwine</button></div>`
    + '</div>';
}

/** What stopped working since setup, with a way back into it; nothing when ready. */
export function setupBannerHtml(s) {
  if (!s || s.ready) return '';
  // a missing project or spending cap is not breakage: chat-only use needs no project, and no cap is a choice made in Settings
  const problems = [];
  if (!s.agents.claude && !s.agents.grok) problems.push('Neither Claude nor Grok can run: sign in to Grok or add an API key.');
  if (!s.git.ok) problems.push('Git is missing.');
  if (!problems.length) return '';
  return `<div class="setup-banner" role="status"><span>${esc(problems.join(' '))}</span><button type="button" class="ghost" data-open-setup="1">Open setup</button></div>`;
}
