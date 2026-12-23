// The Activity view: every agent across projects and every approval waiting on the user, in one
// place. Pure functions of the /api/activity payload (tested under Node); every value is escaped.
// Avatars are drawn afterwards into the .avslot elements by app.js.
import { approvalBody, askHtml, esc, whyHtml } from './cards.js';
import { outsideHtml } from './sandbox.js';

const STATUS_TEXT = { running: 'Working', waiting: 'Waiting for you', queued: 'Queued: waits for its turn', paused: 'Paused at the spending cap', idle: 'Idle', stopped: 'Stopped', error: 'Error' };
const LIVE = new Set(['running', 'waiting', 'queued']);
const AVATAR = { running: 'working', waiting: 'waiting', queued: 'thinking', paused: 'waiting', idle: 'idle', stopped: 'asleep', error: 'asleep' };

/** The avatar state that shows an agent status. */
export function avatarState(status) {
  return AVATAR[status] ?? 'idle';
}

const label = (agent) => { const a = String(agent ?? ''); return a ? a[0].toUpperCase() + a.slice(1) : 'Agent'; };
const money = (v) => `$${(Number(v) || 0).toFixed(2)}`;
/** A row's cost; part of it is unknown when xAI reported no price or no usage for a call. */
const rowCost = (r) => (!r.costUnknown ? money(r.costUsd) : Number(r.costUsd) ? `${money(r.costUsd)} + unknown` : 'cost unknown');
const where = (project, thread) => `${esc(project)}/${esc(thread)}`;

function rowHtml(r) {
  const n = r.files?.length ?? 0;
  const detail = [r.step, !LIVE.has(r.status) ? r.reason : ''].filter(Boolean).map(esc).join(' · ');
  return `<li class="arow ${esc(r.status)}">`
    + `<span class="avslot" data-m="${esc(r.agent)}" data-state="${avatarState(r.status)}"></span>`
    + `<button type="button" class="aopen" data-open="${where(r.project, r.thread)}" title="Open this thread">`
    + `<span class="aname"><b>${esc(label(r.agent))}</b> <span>${esc(r.projectName)} / ${esc(r.title)}</span></span>`
    + `<span class="astep"><i class="dot ${esc(r.status)}"></i>${esc(r.kind === 'check' ? 'Paused to check with you' : STATUS_TEXT[r.status] ?? r.status)}${detail ? ` · ${detail}` : ''}</span></button>`
    + `<span class="ameta">${n ? `<span>${n} file${n === 1 ? '' : 's'} changed</span>` : ''}<b>${esc(rowCost(r))}</b>${r.billed === false ? '<span>on your plan</span>' : ''}</span>`
    + `${LIVE.has(r.status) ? `<button type="button" class="stop" data-stop="${where(r.project, r.thread)}" data-agent="${esc(r.agent)}">Stop</button>` : ''}</li>`;
}

function approvalHtml(a, threadName, folders) {
  const id = esc(a.id);
  return `<div class="approval open"><h3>${esc(label(a.agent))} ${askHtml(a.tool)}<small>${esc(threadName)}</small></h3>`
    + whyHtml(a.why) + outsideHtml(a.outside) + approvalBody(a.tool, a.input, { folder: folders[a.project] ?? a.cwd })
    + `<div class="actions"><button type="button" class="ghost" data-approval="${id}" data-decision="deny">Deny</button>`
    + `${a.always ? `<button type="button" class="ghost" data-approval="${id}" data-decision="always" title="Allow this, and the same from now on in this thread">${esc(a.alwaysLabel ?? 'Always in this thread')}</button>` : ''}`
    + `<button type="button" class="send" data-approval="${id}" data-decision="allow">Allow</button>`
    + `<span class="grow"></span><button type="button" class="ghost" data-open="${where(a.project, a.thread)}">Open thread</button></div></div>`;
}

/** The whole Activity view: agents, then the approvals queue, then the spend. */
export function activityHtml({ rows = [], approvals = [], budget = {} } = {}, { folders = {} } = {}) {
  const names = new Map(rows.map((r) => [`${r.project}/${r.thread}`, `${r.projectName} / ${r.title}`]));
  const agents = rows.length
    ? `<ul class="arows">${rows.map(rowHtml).join('')}</ul>`
    : '<p class="hint">No agents yet: start one with + Work in a project.</p>';
  const queue = approvals.length
    ? approvals.map((a) => approvalHtml(a, names.get(`${a.project}/${a.thread}`) ?? `${a.project} / ${a.thread}`, folders)).join('')
    : '<p class="hint">Nothing waiting on you.</p>';
  const cap = Number.isFinite(budget.maxUsd) ? ` · cap ${money(budget.maxUsd)}` : '';
  return `<div class="activity"><h2>Activity</h2>`
    + `<section><h3>Agents</h3>${agents}</section>`
    + `<section><h3>Approvals <span class="count">(${approvals.length})</span></h3>${queue}</section>`
    + `${budget.summary ? `<p class="small">Spending: ${esc(budget.summary)}${cap}</p>` : ''}</div>`;
}
