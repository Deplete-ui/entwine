// Approval cards and tool rows: what the hub shows before the user allows a tool call. Allow
// approves exactly the input the card was built from, so a card never hides part of it. Pure
// functions of the input (tested under Node); every value is escaped.
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SUMMARY_MAX = 140;

/** One line saying what a tool call touches. */
export function toolSummary(name, input = {}) {
  const v = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.query ?? input.path
    ?? Object.values(input).find((x) => typeof x === 'string') ?? '';
  const t = String(v).replace(/\s+/g, ' ').trim();
  return t.length > SUMMARY_MAX ? `${t.slice(0, SUMMARY_MAX)}…` : t;
}

/** Exactly what an approval would allow, per tool. */
export function approvalBody(tool, input = {}, { folder = 'the project folder' } = {}) {
  if (tool === 'Bash') return `<pre>${esc(input.command)}</pre><div class="hint">runs in <code>${esc(folder)}</code>${input.description ? ` · ${esc(input.description)}` : ''}</div>`;
  if (tool === 'Edit' || tool === 'MultiEdit') {
    const edits = tool === 'Edit' ? [input] : input.edits ?? [];
    return `<div class="hint"><code>${esc(input.file_path)}</code></div>${edits.map((e) => `<pre class="old">${esc(e.old_string)}</pre><pre class="new">${esc(e.new_string)}</pre>`).join('')}`;
  }
  if (tool === 'Write') {
    const content = String(input.content ?? '');
    return `<div class="hint">new contents of <code>${esc(input.file_path)}</code> · ${content.length.toLocaleString('en-US')} characters, all shown below</div><pre class="new">${esc(content)}</pre>`;
  }
  return `<pre>${esc(JSON.stringify(input, null, 2))}</pre>`;
}

/**
 * The "+ Work" menu: one button per agent in the registry (state().agents). An agent that can't
 * run now is disabled, with why as its tooltip and under its name.
 */
export function workMenuHtml(agents = [], project = '') {
  const items = agents.map((a) => {
    const why = a.available ? '' : String(a.why ?? 'not available');
    const title = a.available ? `Start ${a.label} working in this project` : why;
    return `<button type="button" role="menuitem" data-agent="${esc(a.id)}" data-project="${esc(project)}" title="${esc(title)}"${a.available ? '' : ' disabled'}>`
      + `<span class="avslot" data-m="${esc(a.id)}"></span><b>${esc(a.label)}</b>${why ? `<small>${esc(why)}</small>` : ''}</button>`;
  }).join('');
  return `<div class="workmenu" role="menu" aria-label="Start an agent working">${items}</div>`;
}
