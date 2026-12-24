// The open thread as HTML: a chat, or an agent's work. Pure functions of the app's state S (tested
// under Node); every value is escaped. app.js draws the avatars into the .avslot elements afterwards.
import { approvalBody, commitHtml, diffPanelHtml, askHtml, esc, handoffHtml, handoffPausedHtml, handoffRulesHtml, pausedHtml, toolSummary, undoHtml, undoneHtml, whyHtml } from './cards.js';
import { inline, md } from './markdown.js';
import { blockedHtml, outsideHtml } from './sandbox.js';

export const AGENTS = ['claude', 'grok'];
export const NAME = { claude: 'Claude', grok: 'Grok' };
const nameOf = (a) => esc(NAME[a] ?? a);

export const LIVE = new Set(['running', 'waiting', 'queued']);
export const agentLive = (S) => S.kind === 'work' && LIVE.has(S.agent?.status);
/** A work thread's members: its list, else the solo agent of a thread from before tandem work. */
export const workMembers = (S) => (S.kind !== 'work' ? [] : S.events[0]?.meta?.members ?? [S.events[0]?.meta?.agent ?? 'claude']);
export const tandem = (S) => workMembers(S).length > 1;
export const memberStatus = (S, a) => S.agent?.members?.[a] ?? S.agent?.status ?? 'idle';
export const UNKNOWN = ' + unknown'; // part of a cost xAI did not report
export const money = (n) => `$${(n ?? 0) < 0.01 && n ? n.toFixed(4) : (n ?? 0).toFixed(2)}`;

export function dirLabel(e) {
  const k = e.meta?.directive;
  const r = (e.text.match(/Round (\d+)/) || [])[1];
  if (k === 'blind') return ['Round 1', 'blind: neither sees the other'];
  if (k === 'round') return [`Round ${r}`, 'both reply in parallel'];
  if (k === 'joint-synthesis') return ['Joint answer', 'both write one, entwine merges'];
  if (k === 'review') return ['Review', 'one teammate builds on the other'];
  if (k === 'synthesis') return ['Summary', 'one writer'];
  return [r ? `Round ${r}` : 'entwine', k ?? ''];
}

function turnHtml(e) {
  const m = e.meta ?? {};
  const bits = [];
  if (m.model) bits.push(m.model);
  if (m.outputTokens) bits.push(`${m.outputTokens.toLocaleString()} tokens out`);
  if (m.ms) bits.push(`${(m.ms / 1000).toFixed(1)}s`);
  if (m.costUsd != null) bits.push(`${money(m.costUsd)}${m.billed ? '' : ' on plan'}`);
  const tags = [m.aborted ? '<span class="tag">stopped · hidden from both</span>' : '', m.guard ? `<span class="tag">${esc(m.guard.reason)}</span>` : ''].join('');
  return `<article class="turn ${esc(e.author)}"><div class="who"><span class="avslot" data-m="${esc(e.author)}"></span><b>${nameOf(e.author)}</b><span>${esc(bits.join(' · '))}</span>${tags}</div><div class="md">${md(e.text)}</div></article>`;
}

function convHtml(c) {
  if (c.status === 'converged') return '<div class="conv ok"><h3>After this round: nothing disputed</h3>Both teammates wrote "DISAGREE: none", so the rounds stopped here.</div>';
  if (c.status === 'unknown') return `<div class="conv"><h3>After round ${c.round}: can't tell yet</h3>${esc((c.missing ?? []).join(' and '))} didn't list positions.</div>`;
  return `<div class="conv"><h3>After round ${c.round}: ${c.contested.length} point${c.contested.length === 1 ? '' : 's'} still disputed</h3>entwine raises each one by name in the next round.<ul>${c.contested.map((p) => `<li><b>${inline(p.text)}</b>, raised by ${esc(p.by.join(' and '))}<br><em>${inline(p.reason)}</em></li>`).join('')}</ul></div>`;
}

/** A chat: the user, both teammates side by side, the rounds and what entwine made of them. */
export function chatHtml(S) {
  let h = ''; let pair = [];
  const flush = () => { if (pair.length) { h += `<div class="pair">${pair.map((e) => turnHtml(e)).join('')}</div>`; pair = []; } };
  S.events.forEach((e, i) => {
    const m = e.meta ?? {};
    if (AGENTS.includes(e.author)) { pair.push(e); return; }
    flush();
    if (e.author === 'file') h += `<div class="filechip">attached <code>${esc(m.path)}</code></div>`;
    else if (e.author === 'user') {
      h += `<div class="msg user" id="ev-${i}"><div class="lbl">You${m.mode ? ` · collaborate, up to ${esc((String(m.mode).match(/\d+/) || ['?'])[0])} rounds` : ''}</div><div class="md">${md(e.text)}</div></div>`;
    } else if (e.author === 'directive') {
      const [name, sub] = dirLabel(e);
      h += `<div class="dir" id="ev-${i}"><h3>${esc(name)}</h3><span class="tag">${esc(sub)}</span><details><summary>What entwine told them</summary><div class="md">${md(e.text)}</div></details></div>`;
    } else if (e.author === 'notice') {
      if (m.kind === 'convergence') h += convHtml(m);
      else if (m.kind === 'merged-synthesis') h += `<div class="merged md" id="ev-${i}">${md(m.summaryText)}</div>`;
      else if (m.kind === 'judge') h += `<div class="judge" id="ev-${i}"><div class="who"><b>Blind judge: ${nameOf(m.judge)}</b><span>A = ${esc(m.mapping?.A)}, B = ${esc(m.mapping?.B)}</span></div><div class="md">${md(m.summaryText)}</div></div>`;
      else if (m.kind === 'trimmed') h += `<div class="small">✂ ${esc(e.text)}${m.summaryText ? `<details><summary>Summary of what was removed</summary><div class="md">${md(m.summaryText)}</div></details>` : ''}</div>`;
      else if (m.kind === 'no-answer') h += `<div class="small fail">${esc(e.text)}</div>`;
      else if (!m.hidden) h += `<div class="small">${esc(e.text)}</div>`;
    }
  });
  flush();
  return h;
}

// ---- work threads: an agent working in the project folder ---------------------------------
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };
const json = (v) => JSON.stringify(v, null, 2);
function approvalCard(S, e, answer) {
  const m = e.meta;
  const waiting = answer ? null : S.agent?.pending?.find((p) => p.id === m.approvalId); // not one left by a run that ended
  const foot = answer
    ? `<div class="verdict ${answer.behavior}">${answer.behavior === 'allow' ? 'Allowed' : 'Denied'}${answer.message ? ` · ${esc(answer.message)}` : ''}</div>`
    : waiting
      ? `<div class="actions"><button type="button" class="ghost" data-approval="${esc(m.approvalId)}" data-decision="deny">Deny</button>${alwaysBtn(waiting, m.approvalId)}<button type="button" class="send" data-approval="${esc(m.approvalId)}" data-decision="allow">Allow</button></div>`
      : '<div class="verdict">Not answered: the run ended</div>';
  return `<div class="approval${waiting ? ' open' : ''}"><h3>${nameOf(e.author)} ${askHtml(m.tool)}</h3>${whyHtml(m.why)}${outsideHtml(m.outside)}${approvalBody(m.tool, m.input, { folder: S.folders[S.project] })}${foot}</div>`;
}
const alwaysBtn = (p, id) => (p?.always ? `<button type="button" class="ghost" data-approval="${esc(id)}" data-decision="always" title="Allow this, and the same from now on in this thread">${esc(p.alwaysLabel ?? 'Always in this thread')}</button>` : '');
/** Whether the user merged this commit's agent branch after it (a later commit shows Merge again). */
const mergedAfter = (S, c) => S.events.slice(S.events.indexOf(c) + 1).some((x) => x.meta?.type === 'work:merged' && x.meta.agent === c.author);
export function workHtml(S) {
  const results = new Map(); const answers = new Map();
  for (const e of S.events) {
    if (e.meta?.type === 'tool:result') results.set(e.meta.toolUseId, e);
    if (e.meta?.type === 'approval:answer') answers.set(e.meta.approvalId, e.meta);
  }
  const lastStatus = S.events.findLast((e) => e.meta?.type === 'agent:status');
  const lastPaused = S.events.findLastIndex((e) => e.meta?.type === 'handoff:paused');
  const pausedOpen = lastPaused >= 0 && !S.events.slice(lastPaused + 1).some((e) => ['task', 'handoff', 'handoff:continue'].includes(e.meta?.type));
  const handRules = {};
  let h = ''; let hooks = []; let rules = 0;
  const flushHooks = () => { if (hooks.length) { h += `<div class="small dim">hooks: ${hooks.map((x) => esc(`${x.name} ${x.outcome}`)).join(', ')}</div>`; hooks = []; } };
  for (const e of S.events) {
    const m = e.meta ?? {};
    if (m.type !== 'hook') flushHooks();
    if (m.type === 'task') h += `<div class="msg user"><div class="lbl">Task${tandem(S) && m.to ? ` for ${esc(m.to.map((a) => NAME[a] ?? a).join(' and '))}` : ''}</div><div class="md">${md(e.text)}</div></div>`;
    else if (m.type === 'work:commit') h += commitHtml(e, { merged: mergedAfter(S, e) });
    else if (m.type === 'work:merged') h += `<div class="small dim">You merged ${nameOf(m.agent)}'s branch <code>${esc(m.branch)}</code> into the folder (${esc(String(m.sha).slice(0, 7))})</div>`;
    else if (m.type === 'handoff') h += handoffHtml(e);
    else if (m.type === 'handoff:paused') h += handoffPausedHtml(e, { open: pausedOpen && S.events.indexOf(e) === lastPaused });
    else if (m.type === 'handoff:continue') h += '<div class="small dim">You let the hand-off continue</div>';
    else if (m.type === 'work:notice') h += `<div class="small">${esc(e.text)}</div>`;
    else if (m.type === 'handoff:rule') handRules[m.after] = m.to ?? undefined;
    else if (m.type === 'agent:text') h += `<article class="turn ${esc(e.author)} solo"><div class="who"><span class="avslot" data-m="${esc(e.author)}"></span><b>${nameOf(e.author)}</b></div><div class="md">${md(e.text)}</div></article>`;
    else if (m.type === 'tool:call') {
      const r = results.get(m.toolUseId);
      const st = !r ? (agentLive(S) ? 'run' : '') : r.meta.isError ? 'err' : 'ok';
      h += `<details class="tool ${st}"><summary><b>${esc(m.name)}</b> <span>${esc(toolSummary(m.name, m.input))}</span></summary><pre>${esc(json(m.input))}</pre>${r ? `<pre class="out">${esc(r.text)}</pre>` : ''}</details>`;
    } else if (m.type === 'file:change') h += `<div class="filechip">changed <code>${esc(m.path)}</code></div>`;
    else if (m.type === 'approval:request') h += approvalCard(S, e, answers.get(m.approvalId));
    else if (m.type === 'hook') hooks.push(m);
    else if (m.type === 'approval:auto' && m.auto) continue; // ran by itself: its tool row says what it did
    else if (m.type === 'approval:blocked') h += `<div class="small fail">Not changed: ${esc(m.why)}</div>`;
    else if (m.type === 'sandbox:blocked') h += blockedHtml(e, { folder: S.folders[S.project] });
    else if (m.type === 'undo:ready') h += undoHtml(e, { done: S.events.some((x) => x.meta?.type === 'undo:done' && x.meta.run === m.run), busy: agentLive(S) });
    else if (m.type === 'undo:done') h += undoneHtml(e, { folder: S.folders?.[S.project] });
    else if (m.type === 'approval:auto') h += `<div class="small dim">Allowed by your "always" rule: <b>${esc(m.tool)}</b> ${esc(toolSummary(m.tool, m.input))}</div>`;
    else if (m.type === 'approval:rule') { rules++; h += `<div class="small dim">You allowed <b>${esc(m.tool)}</b>${m.command ? ` <code>${esc(clip(m.command, 200))}</code>` : ''}${m.under ? ` in <code>${esc(m.under)}</code>` : ''} for the rest of this thread</div>`; }
    else if (m.type === 'approval:rules-cleared') { rules = 0; h += '<div class="small dim">"Always" rules cleared: everything asks again</div>'; }
    else if (m.type === 'session:new' && !m.first) h += `<div class="small">Started a fresh session: the old one couldn't be resumed (${esc(clip(m.reason, 200))})</div>`;
    else if (m.type === 'agent:status' && m.status === 'paused' && e === lastStatus) {
      h += pausedHtml(m);
    } else if (m.type === 'agent:status' && m.status === 'error') h += `<div class="small fail">${esc(m.reason ?? 'the run failed')}</div>`;
    else if (m.type === 'agent:status' && m.status === 'stopped') h += `<div class="small">Stopped: ${esc(m.reason ?? '')}</div>`;
    else if (m.type === 'agent:end' && m.started && (m.numTurns || m.costUsd)) h += `<div class="small dim">done · ${m.numTurns} step${m.numTurns === 1 ? '' : 's'} · ${m.costUnknown && !m.costUsd ? 'cost unknown' : `${money(m.costUsd)}${m.costUnknown ? UNKNOWN : ''}`}${m.billed ? '' : ' on your plan'}</div>`;
  }
  flushHooks();
  if (rules) h += `<div class="small dim">${rules} "always" rule${rules === 1 ? '' : 's'} in this thread <button type="button" class="ghost mini" id="clearRules">Forget them</button></div>`;
  if (tandem(S)) {
    for (const a of workMembers(S)) {
      const st = memberStatus(S, a);
      if (LIVE.has(st)) h += `<div class="small working">${nameOf(a)}: ${st === 'waiting' ? 'waiting for your answer…' : st === 'queued' ? 'queued, waits for its turn…' : 'working…'} <button type="button" class="ghost mini" data-stop-agent="${esc(a)}">Stop ${nameOf(a)}</button></div>`;
    }
    h += handoffRulesHtml(workMembers(S), handRules);
    if (S.diff) h += diffPanelHtml(S.diff);
  } else if (agentLive(S)) h += `<div class="small working">${{ waiting: 'Waiting for your answer…', queued: 'Queued: another agent is working in this folder. This starts when it is done…' }[S.agent.status] ?? 'Working…'}</div>`;
  return h;
}
