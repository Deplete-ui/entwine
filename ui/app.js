// entwine desktop UI: a client of the local engine server. Draws the shared transcript, streams
// both teammates live side by side, and sends commands. Everything model-written is text: it is
// escaped before any markup is built.
import { createAvatar } from '/avatars.js';
import { approvalBody, toolSummary, workMenuHtml, commitHtml, handoffHtml, handoffPausedHtml, diffPanelHtml, handoffRulesHtml, chipsHtml, chatAvailability, soloNoticeHtml, memberNoticeHtml } from '/cards.js';
import { setupHtml, setupBannerHtml } from '/setup.js';
import { updateBannerHtml } from '/update.js';
import { applyTheme, nextTheme, themeLabel } from '/theme.js';
import { activityHtml } from '/activity.js';

{
  const $ = (id) => document.getElementById(id);
  const AGENTS = ['claude', 'grok'];
  const NAME = { claude: 'Claude', grok: 'Grok' };
  const S = { events: [], busy: false, live: null, notes: [], lanes: {}, budget: null, settings: {}, keychain: {}, session: null, project: 'chats', thread: null, mode: 'ask', to: 'both', ready: false, kind: 'chat', agent: null, agents: [], badges: {}, folders: {}, activity: false };
  const LIVE = new Set(['running', 'waiting', 'queued']);
  const agentLive = () => S.kind === 'work' && LIVE.has(S.agent?.status);
  /** A work thread's members: its list, else the solo agent of a thread from before tandem work. */
  const workMembers = () => (S.kind !== 'work' ? [] : S.events[0]?.meta?.members ?? [S.events[0]?.meta?.agent ?? 'claude']);
  const tandem = () => workMembers().length > 1;
  const memberStatus = (a) => S.agent?.members?.[a] ?? S.agent?.status ?? 'idle';

  // ---- text ----------------------------------------------------------------------------------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inl = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])_([^_]+)_(?=[\s).,:;]|$)/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,:;]|$)/g, '$1<em>$2</em>');
  function md(t) {
    const L = String(t ?? '').replace(/\r/g, '').split('\n');
    let h = ''; let list = null; let para = [];
    const flushP = () => { if (para.length) { h += `<p>${para.map(inl).join('<br>')}</p>`; para = []; } };
    const flushL = () => { if (list) { h += `</${list}>`; list = null; } };
    for (let i = 0; i < L.length; i++) {
      const l = L[i]; let m;
      if (l.startsWith('```')) { flushP(); flushL(); const c = []; while (++i < L.length && !L[i].startsWith('```')) c.push(L[i]); h += `<pre><code>${esc(c.join('\n'))}</code></pre>`; continue; }
      if ((m = l.match(/^#{1,6}\s+(.*)/))) { flushP(); flushL(); h += `<h4>${inl(m[1])}</h4>`; continue; }
      if ((m = l.match(/^\s?([-*]|\d+[.)])\s+(.*)/))) {
        flushP();
        const k = /\d/.test(m[1]) ? 'ol' : 'ul';
        if (list !== k) { flushL(); h += `<${k}>`; list = k; }
        h += `<li>${inl(m[2])}`;
        while (i + 1 < L.length && /^\s{2,}\S/.test(L[i + 1])) h += `<br>${inl(L[++i].trim().replace(/^([-*]|\d+[.)])\s+/, '· '))}`;
        h += '</li>';
        continue;
      }
      if ((m = l.match(/^>\s?(.*)/))) { flushP(); flushL(); h += `<blockquote>${inl(m[1])}</blockquote>`; continue; }
      if (!l.trim()) { flushP(); flushL(); continue; }
      flushL(); para.push(l);
    }
    flushP(); flushL();
    return h;
  }
  const UNKNOWN = ' + unknown'; // part of a cost xAI did not report
  const money = (n) =>`$${(n ?? 0) < 0.01 && n ? n.toFixed(4) : (n ?? 0).toFixed(2)}`;

  // ---- server --------------------------------------------------------------------------------
  async function api(path, body) {
    const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `${res.status} ${res.statusText}`), { data });
    return data;
  }
  async function act(path, body, okMsg) {
    try {
      const r = await api(path, body);
      if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg);
      return r;
    } catch (e) { toast(e.message, true); return null; }
  }
  let toastTimer = null;
  function toast(msg, bad = false) {
    const t = $('toast');
    t.textContent = msg;
    t.className = `show${bad ? ' bad' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = ''; }, bad ? 6000 : 3000);
  }

  // ---- live events ---------------------------------------------------------------------------
  const es = new EventSource('/api/events');
  const on = (type, fn) => es.addEventListener(type, (m) => fn(JSON.parse(m.data)));
  on('state', applyState);
  on('session', (st) => { S.live = null; S.notes = []; applyState(st); loadSessions(); });
  on('append', (ev) => {
    S.events.push(ev);
    if (S.live?.lanes.has(ev.author)) { S.live.lanes.delete(ev.author); if (!S.live.lanes.size) S.live = null; }
    renderLog(); renderLive(); renderTrack(); renderTitle();
  });
  on('lanes:start', ({ run, lanes, quiet }) => {
    S.live = { run, quiet, lanes: new Map(lanes.map((l) => [l.name, { ...l, text: '', footer: '', error: '', done: false, t0: Date.now() }])) };
    renderLive(); renderTrack();
  });
  on('lane:delta', ({ name, text }) => { const l = S.live?.lanes.get(name); if (l) { l.text += text; queueLive(); } });
  on('lane:error', ({ name, message }) => { const l = S.live?.lanes.get(name); if (l) { l.error = message; renderLive(); } });
  on('lane:end', ({ name, footer }) => { const l = S.live?.lanes.get(name); if (l) { l.footer = footer; l.done = true; renderLive(); } });
  on('projects', () => loadSessions());
  on('agent-activity', () => queueActivity());
  on('agent-status', ({ project, thread, status, agents }) => {
    if (project === S.project && thread === S.thread && S.agent) { S.agent.status = status; S.agent.members = agents ?? S.agent.members; renderLog(); renderBusy(); }
    queueSessions(); queueActivity();
  });
  on('approval', (d) => {
    const k = `${d.project}/${d.thread}`;
    S.badges = { ...S.badges, [k]: Math.max(0, (S.badges[k] ?? 0) + (d.state === 'pending' ? 1 : -1)) };
    if (d.project === S.project && d.thread === S.thread && S.agent) {
      S.agent.pending = d.state === 'pending' ? [...S.agent.pending, { id: d.id, tool: d.tool, input: d.input, always: d.always, alwaysLabel: d.alwaysLabel }] : S.agent.pending.filter((p) => p.id !== d.id);
      renderLog(); renderBusy();
    }
    queueSessions(); queueActivity(); renderActBadge();
    if (d.state === 'pending' && !S.activity && !(d.project === S.project && d.thread === S.thread)) toast(`${NAME[d.agent] ?? d.agent} is waiting for your approval in another thread`);
  });
  on('note', ({ text }) => { S.notes.push({ text }); renderNotes(); });
  on('failure', ({ message }) => { S.notes.push({ text: message, bad: true }); renderNotes(); toast(message, true); });
  on('busy', ({ busy }) => {
    S.busy = busy;
    if (!busy) { S.live = null; renderLive(); loadSessions(); }
    renderBusy(); renderTrack();
  });
  es.onerror = () => { S.ready = false; renderBusy(); if (es.readyState === EventSource.CLOSED) toast('Lost the connection to the entwine engine. Restart the app.', true); };

  function applyState(st) {
    S.ready = true; // the live stream is open: nothing sent from now on can be missed
    Object.assign(S, { events: st.events, busy: st.busy, lanes: st.lanes, budget: st.budget, settings: st.settings, keychain: st.keychain, session: st.session, project: st.project ?? 'chats', thread: st.thread ?? null, kind: st.kind ?? 'chat', agent: st.agent ?? null, agents: st.agents ?? [], badges: st.pendingByThread ?? {} });
    applyTheme(S.settings.theme);
    $('themeBtn').textContent = themeLabel(S.settings.theme);
    renderAll(); renderActBadge();
  }

  // ---- rendering -----------------------------------------------------------------------------
  const scroller = $('scroll');
  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140;
  function keepBottom(fn) { const stick = nearBottom(); fn(); if (stick) scroller.scrollTop = scroller.scrollHeight; }

  function renderAll() { renderTitle(); renderChips(); renderLog(); renderLive(); renderNotes(); renderTrack(); renderBusy(); }

  function renderTitle() {
    const q = S.events.find((e) => e.author === 'user');
    $('title').textContent = q ? q.text.split('\n')[0].slice(0, 120) : S.kind === 'work' ? 'New work thread' : 'New conversation';
    $('empty').hidden = S.events.length > 0 || Boolean(S.live) || S.kind === 'work';
  }

  // ---- member avatars ------------------------------------------------------------------------
  const memberAv = {};
  /** The header avatar for agent `a`, made on first use: any lane gets one, not only the chat pair. */
  const memberAvatar = (a) => {
    if (!memberAv[a]) { memberAv[a] = createAvatar(a, { size: 40 }); $('members').appendChild(memberAv[a].el); }
    return memberAv[a];
  };
  for (const a of AGENTS) memberAvatar(a);
  /** The agent a work thread runs (its header names it); null in a chat thread. */
  const workAgent = () => (S.kind === 'work' ? S.events[0]?.meta?.agent ?? 'claude' : null);
  function renderMembers() {
    const work = workAgent();
    if (work) memberAvatar(work);
    const team = workMembers();
    for (const a of team) memberAvatar(a);
    for (const [a, av] of Object.entries(memberAv)) {
      const lane = S.live?.lanes.get(a);
      // an <svg>: .hidden is a plain property there, so the attribute is set
      if (work) { av.el.toggleAttribute('hidden', !team.includes(a)); av.setState(WORK_AVATAR[memberStatus(a)] ?? 'idle'); continue; }
      av.el.toggleAttribute('hidden', !AGENTS.includes(a)); // a chat has the chat pair
      av.setState(S.lanes[a]?.problem ? 'asleep' : lane && !lane.done ? 'thinking' : 'idle');
    }
  }
  const WORK_AVATAR = { running: 'working', waiting: 'waiting', queued: 'thinking', idle: 'idle', paused: 'asleep', stopped: 'asleep', error: 'asleep' };
  let msgAv = [];
  /** Fill the avatar slots that renderLog left in the transcript; the previous ones are destroyed. */
  function fillAvatarSlots() {
    for (const a of msgAv) a.destroy();
    msgAv = [...$('log').querySelectorAll('.avslot')].map((slot) => {
      const a = createAvatar(slot.dataset.m, { size: 24, live: false });
      slot.appendChild(a.el);
      return a;
    });
  }

  function renderChips() {
    renderMembers();
    $('chips').innerHTML = chipsHtml({ members: S.kind === 'work' ? workMembers() : AGENTS, lanes: S.lanes, agents: S.agents });
    const b = S.budget;
    if (!b) return;
    const sessionCost = { billed: 0, notional: 0, unknown: false };
    for (const e of S.events) {
      const m = e.meta ?? {};
      if (m.costUnknown) sessionCost.unknown = true; // xAI gave no price or no usage for a call
      if (m.costUsd == null) continue;
      sessionCost[m.billed ? 'billed' : 'notional'] += m.costUsd;
    }
    $('spend').innerHTML = `<b>${money(sessionCost.billed)}${sessionCost.unknown ? UNKNOWN : ''}</b> billed this conversation${b.maxUsd ? ` · cap ${money(b.maxUsd)}` : ''}${sessionCost.notional ? `<br>Claude ${money(sessionCost.notional)} on your plan (not billed)` : ''}`;
  }

  function dirLabel(e) {
    const k = e.meta?.directive;
    const r = (e.text.match(/Round (\d+)/) || [])[1];
    if (k === 'blind') return ['Round 1', 'blind: neither sees the other'];
    if (k === 'round') return [`Round ${r}`, 'both reply in parallel'];
    if (k === 'joint-synthesis') return ['Joint answer', 'both write one, entwine merges'];
    if (k === 'review') return ['Review', 'one teammate builds on the other'];
    if (k === 'synthesis') return ['Summary', 'one writer'];
    return [r ? `Round ${r}` : 'entwine', k ?? ''];
  }

  function turnHtml(e, { live = false } = {}) {
    const m = e.meta ?? {};
    const bits = [];
    if (m.model) bits.push(m.model);
    if (m.outputTokens) bits.push(`${m.outputTokens.toLocaleString()} tokens out`);
    if (m.ms) bits.push(`${(m.ms / 1000).toFixed(1)}s`);
    if (m.costUsd != null) bits.push(`${money(m.costUsd)}${m.billed ? '' : ' on plan'}`);
    const tags = [m.aborted ? '<span class="tag">stopped · hidden from both</span>' : '', m.guard ? `<span class="tag">${esc(m.guard.reason)}</span>` : ''].join('');
    return `<article class="turn ${esc(e.author)}"><div class="who">${live ? '' : `<span class="avslot" data-m="${esc(e.author)}"></span>`}<b>${esc(NAME[e.author] ?? e.author)}</b><span>${esc(bits.join(' · '))}</span>${tags}</div><div class="md">${md(e.text)}</div></article>`;
  }

  function convHtml(c) {
    if (c.status === 'converged') return '<div class="conv ok"><h3>After this round: nothing disputed</h3>Both teammates wrote "DISAGREE: none", so the rounds stopped here.</div>';
    if (c.status === 'unknown') return `<div class="conv"><h3>After round ${c.round}: can't tell yet</h3>${esc((c.missing ?? []).join(' and '))} didn't list positions.</div>`;
    return `<div class="conv"><h3>After round ${c.round}: ${c.contested.length} point${c.contested.length === 1 ? '' : 's'} still disputed</h3>entwine raises each one by name in the next round.<ul>${c.contested.map((p) => `<li><b>${inl(p.text)}</b>, raised by ${esc(p.by.join(' and '))}<br><em>${inl(p.reason)}</em></li>`).join('')}</ul></div>`;
  }

  function renderLog() {
    if (S.kind === 'work') { keepBottom(() => { $('log').innerHTML = workHtml(); fillAvatarSlots(); }); return; }
    let h = ''; let pair = [];
    const flush = () => { if (pair.length) { h += `<div class="pair">${pair.map((e) => turnHtml(e)).join('')}</div>`; pair = []; } };
    S.events.forEach((e, i) => {
      const m = e.meta ?? {};
      if (AGENTS.includes(e.author)) { pair.push(e); return; }
      flush();
      if (e.author === 'user') {
        h += `<div class="msg user" id="ev-${i}"><div class="lbl">You${m.mode ? ` · collaborate, up to ${esc((String(m.mode).match(/\d+/) || ['?'])[0])} rounds` : ''}</div><div class="md">${md(e.text)}</div></div>`;
      } else if (e.author === 'directive') {
        const [name, sub] = dirLabel(e);
        h += `<div class="dir" id="ev-${i}"><h3>${esc(name)}</h3><span class="tag">${esc(sub)}</span><details><summary>What entwine told them</summary><div class="md">${md(e.text)}</div></details></div>`;
      } else if (e.author === 'notice') {
        if (m.kind === 'convergence') h += convHtml(m);
        else if (m.kind === 'merged-synthesis') h += `<div class="merged md" id="ev-${i}">${md(m.summaryText)}</div>`;
        else if (m.kind === 'judge') h += `<div class="judge" id="ev-${i}"><div class="who"><b>Blind judge: ${esc(NAME[m.judge] ?? m.judge)}</b><span>A = ${esc(m.mapping?.A)}, B = ${esc(m.mapping?.B)}</span></div><div class="md">${md(m.summaryText)}</div></div>`;
        else if (m.kind === 'trimmed') h += `<div class="small">✂ ${esc(e.text)}${m.summaryText ? `<details><summary>Summary of what was removed</summary><div class="md">${md(m.summaryText)}</div></details>` : ''}</div>`;
        else if (!m.hidden) h += `<div class="small">${esc(e.text)}</div>`;
      }
    });
    flush();
    keepBottom(() => { $('log').innerHTML = h; fillAvatarSlots(); });
  }

  // ---- work threads: an agent working in the project folder ---------------------------------
  const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };
  const json = (v) => JSON.stringify(v, null, 2);
  function approvalCard(e, answer) {
    const m = e.meta;
    const pending = !answer && agentLive();
    const foot = answer
      ? `<div class="verdict ${answer.behavior}">${answer.behavior === 'allow' ? 'Allowed' : 'Denied'}${answer.message ? ` · ${esc(answer.message)}` : ''}</div>`
      : pending
        ? `<div class="actions"><button type="button" class="ghost" data-approval="${esc(m.approvalId)}" data-decision="deny">Deny</button>${alwaysBtn(S.agent.pending.find((p) => p.id === m.approvalId), m.approvalId)}<button type="button" class="send" data-approval="${esc(m.approvalId)}" data-decision="allow">Allow</button></div>`
        : '<div class="verdict">Not answered: the run ended</div>';
    return `<div class="approval${pending ? ' open' : ''}"><h3>${esc(NAME[e.author] ?? e.author)} wants to use <b>${esc(m.tool)}</b></h3>${approvalBody(m.tool, m.input, { folder: S.folders[S.project] })}${foot}</div>`;
  }
  const alwaysBtn = (p, id) => (p?.always ? `<button type="button" class="ghost" data-approval="${esc(id)}" data-decision="always" title="Allow this, and the same from now on in this thread">${esc(p.alwaysLabel ?? 'Always in this thread')}</button>` : '');
  /** Whether the user merged this commit's agent branch after it (a later commit shows Merge again). */
  const mergedAfter = (c) => S.events.slice(S.events.indexOf(c) + 1).some((x) => x.meta?.type === 'work:merged' && x.meta.agent === c.author);
  function workHtml() {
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
      if (m.type === 'task') h += `<div class="msg user"><div class="lbl">Task${tandem() && m.to ? ` for ${esc(m.to.map((a) => NAME[a] ?? a).join(' and '))}` : ''}</div><div class="md">${md(e.text)}</div></div>`;
      else if (m.type === 'work:commit') h += commitHtml(e, { merged: mergedAfter(e) });
      else if (m.type === 'work:merged') h += `<div class="small dim">You merged ${esc(NAME[m.agent] ?? m.agent)}'s branch <code>${esc(m.branch)}</code> into the folder (${esc(String(m.sha).slice(0, 7))})</div>`;
      else if (m.type === 'handoff') h += handoffHtml(e);
      else if (m.type === 'handoff:paused') h += handoffPausedHtml(e, { open: pausedOpen && S.events.indexOf(e) === lastPaused });
      else if (m.type === 'handoff:continue') h += '<div class="small dim">You let the hand-off continue</div>';
      else if (m.type === 'work:notice') h += `<div class="small">${esc(e.text)}</div>`;
      else if (m.type === 'handoff:rule') handRules[m.after] = m.to ?? undefined;
      else if (m.type === 'agent:text') h += `<article class="turn ${esc(e.author)} solo"><div class="who"><span class="avslot" data-m="${esc(e.author)}"></span><b>${esc(NAME[e.author] ?? e.author)}</b></div><div class="md">${md(e.text)}</div></article>`;
      else if (m.type === 'tool:call') {
        const r = results.get(m.toolUseId);
        const st = !r ? (agentLive() ? 'run' : '') : r.meta.isError ? 'err' : 'ok';
        h += `<details class="tool ${st}"><summary><b>${esc(m.name)}</b> <span>${esc(toolSummary(m.name, m.input))}</span></summary><pre>${esc(json(m.input))}</pre>${r ? `<pre class="out">${esc(r.text)}</pre>` : ''}</details>`;
      } else if (m.type === 'file:change') h += `<div class="filechip">changed <code>${esc(m.path)}</code></div>`;
      else if (m.type === 'approval:request') h += approvalCard(e, answers.get(m.approvalId));
      else if (m.type === 'hook') hooks.push(m);
      else if (m.type === 'approval:auto') h += `<div class="small dim">Allowed by your "always" rule: <b>${esc(m.tool)}</b> ${esc(toolSummary(m.tool, m.input))}</div>`;
      else if (m.type === 'approval:rule') { rules++; h += `<div class="small dim">You allowed <b>${esc(m.tool)}</b>${m.command ? ` <code>${esc(clip(m.command, 200))}</code>` : ''}${m.under ? ` in <code>${esc(m.under)}</code>` : ''} for the rest of this thread</div>`; }
      else if (m.type === 'approval:rules-cleared') { rules = 0; h += '<div class="small dim">"Always" rules cleared: everything asks again</div>'; }
      else if (m.type === 'session:new') h += `<div class="small">Started a fresh Claude session: the old one couldn't be resumed (${esc(clip(m.reason, 200))})</div>`;
      else if (m.type === 'agent:status' && m.status === 'paused' && e === lastStatus) {
        h += `<div class="paused"><b>Paused at the spending cap.</b> ${esc(m.reason)}<div class="actions"><button type="button" class="ghost" id="raiseCap">Raise cap</button><button type="button" class="send" id="runOnce" data-task="${esc(m.task)}"${m.to ? ` data-to="${esc(m.to.join(','))}"` : ''}>Run anyway once</button></div></div>`;
      } else if (m.type === 'agent:status' && m.status === 'error') h += `<div class="small fail">${esc(m.reason ?? 'the run failed')}</div>`;
      else if (m.type === 'agent:status' && m.status === 'stopped') h += `<div class="small">Stopped: ${esc(m.reason ?? '')}</div>`;
      else if (m.type === 'agent:end' && m.started && (m.numTurns || m.costUsd)) h += `<div class="small dim">done · ${m.numTurns} step${m.numTurns === 1 ? '' : 's'} · ${m.costUnknown && !m.costUsd ? 'cost unknown' : `${money(m.costUsd)}${m.costUnknown ? UNKNOWN : ''}`}${m.billed ? '' : ' on your plan'}</div>`;
    }
    flushHooks();
    if (rules) h += `<div class="small dim">${rules} "always" rule${rules === 1 ? '' : 's'} in this thread <button type="button" class="ghost mini" id="clearRules">Forget them</button></div>`;
    if (tandem()) {
      for (const a of workMembers()) {
        const st = memberStatus(a);
        if (LIVE.has(st)) h += `<div class="small working">${esc(NAME[a] ?? a)}: ${st === 'waiting' ? 'waiting for your answer…' : st === 'queued' ? 'queued, waits for its turn…' : 'working…'} <button type="button" class="ghost mini" data-stop-agent="${esc(a)}">Stop ${esc(NAME[a] ?? a)}</button></div>`;
      }
      h += handoffRulesHtml(workMembers(), handRules);
      if (S.diff) h += diffPanelHtml(S.diff);
    } else if (agentLive()) h += `<div class="small working">${S.agent.status === 'waiting' ? 'Waiting for your answer…' : 'Working…'}</div>`;
    return h;
  }
  $('log').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.approval) {
      for (const x of b.parentElement.querySelectorAll('button')) x.disabled = true;
      if (!(await act('/api/approval', { id: b.dataset.approval, decision: b.dataset.decision }))) for (const x of b.parentElement.querySelectorAll('button')) x.disabled = false;
    } else if (b.id === 'raiseCap') $('settingsBtn').click();
    else if (b.id === 'clearRules') act('/api/approval/rules/clear', { project: S.project, thread: S.thread }, 'The agent will ask again');
    else if (b.id === 'runOnce') { const r = await act('/api/work', { text: b.dataset.task, overCapOnce: true, ...(b.dataset.to ? { to: b.dataset.to.split(',') } : {}) }); if (r?.status === 'running') $('input').value = ''; }
    else if (b.dataset.stopAgent) act('/api/agent/stop', { project: S.project, thread: S.thread, agent: b.dataset.stopAgent });
    else if (b.dataset.continue) { b.disabled = true; act('/api/thread/handoff-continue', { project: S.project, thread: S.thread }); }
    else if (b.dataset.ruleAfter) {
      const on = b.getAttribute('aria-pressed') === 'true';
      act('/api/thread/handoff-rule', { project: S.project, thread: S.thread, after: b.dataset.ruleAfter, to: on ? null : b.dataset.ruleTo }, on ? 'Automatic hand-off off' : 'Automatic hand-off on');
    } else if (b.dataset.diff) {
      const d = await act(`/api/thread/diff?${new URLSearchParams({ project: S.project, thread: S.thread, agent: b.dataset.diff })}`);
      if (d) { S.diff = { agent: b.dataset.diff, ...d }; renderLog(); }
    } else if (b.dataset.closediff) { S.diff = null; renderLog(); }
    else if (b.dataset.merge) await mergeAgent(b);
  });
  /** Merge an agent's branch into the folder; a conflict names its files and is left for the user's git tool. */
  async function mergeAgent(b) {
    b.disabled = true;
    try {
      const r = await api('/api/thread/merge', { project: S.project, thread: S.thread, agent: b.dataset.merge });
      toast(`Merged ${NAME[b.dataset.merge] ?? b.dataset.merge}'s work (${String(r.sha).slice(0, 7)})${r.cleaned ? ': its worktree is cleaned up' : ''}`);
    } catch (e) {
      const files = e.data?.conflicts?.length ? `: ${e.data.conflicts.join(', ')}` : '';
      toast(`${e.message}${files}`, true);
      b.disabled = false;
    }
  }

  let liveQueued = false;
  function queueLive() {
    if (liveQueued) return;
    liveQueued = true;
    requestAnimationFrame(() => { liveQueued = false; renderLive(); });
  }
  function renderLive() {
    const L = S.live;
    if (!L) { $('live').innerHTML = ''; renderTitle(); return; }
    const cards = [...L.lanes.values()].map((l) => {
      const secs = ((Date.now() - l.t0) / 1000).toFixed(0);
      return `<article class="turn ${esc(l.name)}${l.done ? '' : ' writing'}"><div class="who"><b>${esc(l.label === l.name ? NAME[l.name] : `${NAME[l.name] ?? l.name} · ${l.label.split('·').slice(1).join('·').trim()}`)}</b><span>${esc(l.done ? l.footer.replace(/^\[|\]$/g, '') : `${secs}s`)}</span></div>${l.error ? `<div class="err">${esc(l.error)}</div>` : ''}<div class="stream">${esc(l.text)}</div></article>`;
    }).join('');
    keepBottom(() => { $('live').innerHTML = `<div class="pair">${cards}</div>`; });
    renderTitle(); renderMembers();
  }
  setInterval(() => { if (S.live) renderLive(); }, 1000);

  function renderNotes() {
    keepBottom(() => { $('notes').innerHTML = S.notes.slice(-6).map((n) => `<div class="small${n.bad ? ' fail' : ''}">${esc(n.text)}</div>`).join(''); });
  }

  /** The round line for the latest collaboration: question → rounds → joint answer. */
  function renderTrack() {
    const ev = S.events;
    let start = -1;
    for (let i = ev.length - 1; i >= 0; i--) if (ev[i].author === 'user') { start = i; break; }
    if (start < 0 || !String(ev[start].meta?.mode ?? '').startsWith('collab')) { $('line').hidden = true; return; }
    const st = [{ id: start, name: 'Question', sub: 'from you', cls: '' }];
    for (let i = start + 1; i < ev.length; i++) {
      const e = ev[i];
      if (e.author === 'directive') { const [name, sub] = dirLabel(e); st.push({ id: i, name, sub, cls: '' }); }
      if (e.author === 'notice' && e.meta?.kind === 'convergence' && st.length) {
        const c = e.meta; const s = st.at(-1);
        s.cls = c.status === 'converged' ? ' ok' : c.status === 'contested' ? ' hot' : '';
        s.sub = c.status === 'converged' ? 'agreed' : c.status === 'contested' ? `${c.contested.length} disputed` : 'no positions';
      }
      if (e.author === 'notice' && e.meta?.kind === 'merged-synthesis') { const s = st.at(-1); s.cls = ' ok'; s.sub = 'merged by entwine'; }
    }
    if (S.busy && st.length) st.at(-1).cls += ' now';
    $('line').hidden = false;
    $('track').innerHTML = st.map((s) => `<button class="stn${s.cls}" data-to="${s.id}"><i></i><b>${esc(s.name)}</b><small>${esc(s.sub)}</small></button>`).join('');
  }
  $('track').addEventListener('click', (e) => {
    const b = e.target.closest('.stn');
    if (b) $(`ev-${b.dataset.to}`)?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });

  /** One agent set up: steer the composer to it and say what needs the other (Task 8). */
  function applyAvailability() {
    const work = S.kind === 'work';
    const av = chatAvailability(S.lanes);
    $('soloNotice').innerHTML = work ? memberNoticeHtml(workMembers(), S.agents) : soloNoticeHtml(av);
    if (work) return;
    const both = !av.missing.length;
    const whyBoth = both ? '' : `Needs both Claude and Grok. ${av.missing.map((m) => m.why).join(' ')}`;
    if (av.only && (S.to === 'both' || !av.ready.includes(S.to))) S.to = av.only;
    if (!both && S.mode === 'collab') S.mode = 'ask';
    for (const b of $('to').querySelectorAll('button')) {
      const off = !both && (b.dataset.v === 'both' || !av.ready.includes(b.dataset.v));
      b.disabled = off; b.title = off ? (b.dataset.v === 'both' ? whyBoth : av.missing.find((m) => m.id === b.dataset.v)?.why ?? '') : '';
      b.setAttribute('aria-pressed', String(b.dataset.v === S.to));
    }
    for (const b of $('mode').querySelectorAll('button')) {
      const off = !both && b.dataset.v === 'collab';
      b.disabled = off; b.title = off ? whyBoth : '';
      b.setAttribute('aria-pressed', String(b.dataset.v === S.mode));
    }
    for (const id of ['synth', 'judge', 'review']) { if (!both) $(id).disabled = true; $(id).title = whyBoth; }
    const empty = $('empty');
    empty.dataset.both ??= empty.querySelector('p').innerHTML; // the two-agent text, kept to restore
    empty.querySelector('h2').textContent = av.only ? `Ask ${NAME[av.only]}` : 'Ask both teammates at once';
    if (av.only) empty.querySelector('p').textContent = `Send a message and ${NAME[av.only]} answers. Add a key for ${NAME[av.missing[0].id]} in Settings to ask both side by side, or to let them collaborate.`;
    else empty.querySelector('p').innerHTML = empty.dataset.both;
  }

  function renderBusy() {
    const work = S.kind === 'work';
    $('composer').classList.toggle('work', work);
    $('stop').hidden = work ? !agentLive() : !S.busy;
    $('send').disabled = S.busy || !S.ready || agentLive();
    for (const id of ['synth', 'judge', 'review', 'trim', 'new']) $(id).disabled = S.busy;
    const answered = S.events.some((e) => AGENTS.includes(e.author));
    for (const id of ['synth', 'judge', 'review', 'export', 'copy']) if (!S.busy) $(id).disabled = !answered;
    applyAvailability();
    syncComposer();
    renderChips();
  }

  // ---- projects and threads sidebar ----------------------------------------------------------
  const ago = (ms) => {
    const d = (Date.now() - ms) / 1000;
    if (d < 3600) return `${Math.max(1, Math.round(d / 60))} min ago`;
    if (d < 86400) return `${Math.round(d / 3600)} h ago`;
    return new Date(ms).toLocaleDateString();
  };
  async function loadSessions() {
    let projects = [];
    try { projects = await api('/api/projects'); } catch { return; }
    S.folders = Object.fromEntries(projects.map((p) => [p.id, p.folder]));
    const lists = await Promise.all(projects.map((p) => api(`/api/threads?project=${encodeURIComponent(p.id)}`).catch(() => [])));
    $('sessions').innerHTML = projects.map((p, i) => {
      const here = p.id === S.project;
      const threads = lists[i].map((t) => {
        const n = S.badges[`${p.id}/${t.id}`] ?? 0;
        const dot = t.kind === 'work' ? `<i class="dot ${esc(t.status ?? 'idle')}" title="${esc(t.status ?? 'idle')}"></i>` : '';
        return `<button class="thr" data-project="${esc(p.id)}" data-thread="${esc(t.id)}" aria-current="${here && t.id === S.thread}">${dot}${esc(t.title)}${n ? `<b class="badge" title="waiting for your approval">${n}</b>` : ''}<small><i class="kind">${esc(t.kind)}</i>${esc(ago(t.mtime))} · ${t.turns} ${t.kind === 'work' ? 'message' : 'answer'}${t.turns === 1 ? '' : 's'}</small></button>`;
      }).join('');
      return `<section class="proj${here ? ' here' : ''}"><div class="proj-h"><span class="pname" title="${esc(p.folder ?? 'Conversations without a project')}">${esc(p.name)}</span>`
        + `${p.folderMissing ? '<span class="warn" title="This project\'s folder is missing">folder missing</span>' : ''}`
        + `<button class="add" data-new="${esc(p.id)}" title="New chat thread">+ Chat</button>`
        + `${p.builtin ? '' : `<button class="add" data-work="${esc(p.id)}" aria-haspopup="menu" title="Start an agent working in ${esc(p.folder)}">+ Work</button>`}</div>${threads}</section>`;
    }).join('');
  }
  let sessionsTimer = null;
  const queueSessions = () => { clearTimeout(sessionsTimer); sessionsTimer = setTimeout(loadSessions, 250); };
  const openThread = (project, thread) => { document.body.classList.remove('nav'); showActivity(false); return act('/api/thread/open', { project, thread }); };
  $('sessions').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.new) { openThread(b.dataset.new, null); $('input').focus(); return; }
    if (b.dataset.work) { toggleWorkMenu(b); return; }
    if (b.dataset.agent || b.dataset.agents) {
      closeWorkMenu(); document.body.classList.remove('nav'); showActivity(false);
      const who = b.dataset.agents ? { agents: b.dataset.agents.split(',') } : { agent: b.dataset.agent };
      act('/api/thread/new-work', { project: b.dataset.project, ...who }).then(() => $('input').focus());
      return;
    }
    if (b.dataset.thread && (S.activity || !(b.dataset.project === S.project && b.dataset.thread === S.thread))) openThread(b.dataset.project, b.dataset.thread);
  });
  // "+ Work" opens a menu of the agents in the registry; one that can't run says why.
  let workMenuAv = [];
  function closeWorkMenu() {
    for (const a of workMenuAv) a.destroy();
    workMenuAv = [];
    document.querySelector('.workmenu')?.remove();
  }
  function toggleWorkMenu(btn) {
    const open = document.querySelector('.workmenu');
    const same = open && open.dataset.for === btn.dataset.work;
    closeWorkMenu();
    if (same) return;
    btn.closest('.proj-h').insertAdjacentHTML('afterend', workMenuHtml(S.agents, btn.dataset.work));
    const menu = document.querySelector('.workmenu');
    menu.dataset.for = btn.dataset.work;
    workMenuAv = [...menu.querySelectorAll('.avslot')].flatMap((slot) => {
      try { const a = createAvatar(slot.dataset.m, { size: 20, live: false }); slot.appendChild(a.el); return [a]; } catch { return []; }
    });
    menu.querySelector('button:not([disabled])')?.focus();
  }
  document.addEventListener('click', (e) => { if (!e.target.closest('.workmenu, [data-work]')) closeWorkMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeWorkMenu(); });
  $('new').addEventListener('click', () => { openThread(S.project, null); $('input').focus(); });
  $('menu').addEventListener('click', () => document.body.classList.toggle('nav'));

  // ---- Activity: every agent and every approval across projects ------------------------------
  let actAv = []; let actTimer = null;
  function showActivity(on) {
    S.activity = on;
    document.body.classList.toggle('activity', on);
    $('activityBtn').setAttribute('aria-pressed', String(on));
    if (on) { document.body.classList.remove('nav'); loadActivity(); }
  }
  async function loadActivity() {
    let a;
    try { a = await api('/api/activity'); } catch (e) { toast(e.message, true); return; }
    if (!S.activity) return;
    for (const x of actAv) x.destroy();
    $('activity').innerHTML = activityHtml(a, { folders: S.folders });
    actAv = [...$('activity').querySelectorAll('.avslot')].map((slot) => {
      const av = createAvatar(slot.dataset.m, { size: 36, state: slot.dataset.state });
      slot.appendChild(av.el);
      return av;
    });
  }
  function queueActivity() { if (!S.activity) return; clearTimeout(actTimer); actTimer = setTimeout(loadActivity, 150); }
  function renderActBadge() {
    const n = Object.values(S.badges).reduce((s, v) => s + v, 0);
    $('actBadge').hidden = !n;
    $('actBadge').textContent = String(n);
  }
  const split = (s) => { const i = s.indexOf('/'); return { project: s.slice(0, i), thread: s.slice(i + 1) }; };
  $('activityBtn').addEventListener('click', () => showActivity(true));
  $('activity').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.open) { const { project, thread } = split(b.dataset.open); openThread(project, thread); return; }
    if (b.dataset.stop) { b.disabled = true; await act('/api/agent/stop', { ...split(b.dataset.stop), ...(b.dataset.agent ? { agent: b.dataset.agent } : {}) }); queueActivity(); return; }
    if (b.dataset.approval) {
      const btns = b.parentElement.querySelectorAll('button[data-approval]');
      for (const x of btns) x.disabled = true;
      if (!(await act('/api/approval', { id: b.dataset.approval, decision: b.dataset.decision }))) queueActivity(); // stale: redraw
    }
  });

  // ---- new project ---------------------------------------------------------------------------
  $('newProject').addEventListener('click', () => {
    $('projName').value = ''; $('projFolder').value = ''; $('projErr').textContent = '';
    $('projectDlg').showModal();
  });
  $('cancelProject').addEventListener('click', () => $('projectDlg').close());
  $('projectForm').addEventListener('submit', async (e) => {
    e.preventDefault(); // Enter or the Create button: create, and keep the dialog open on an error
    try {
      const p = await api('/api/projects', { name: $('projName').value.trim(), folder: $('projFolder').value.trim() });
      $('projectDlg').close();
      await openThread(p.id, null);
      toast(`Project "${p.name}" created`);
    } catch (e) { $('projErr').textContent = e.message; }
  });

  // ---- composer ------------------------------------------------------------------------------
  function seg(id, key) {
    $(id).addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      S[key] = b.dataset.v;
      for (const x of $(id).querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
      syncComposer();
    });
  }
  seg('mode', 'mode'); seg('to', 'to');
  function syncComposer() {
    const collab = S.mode === 'collab';
    $('roundsWrap').hidden = !collab;
    $('to').classList.toggle('off', collab);
    const who = S.to === 'both' ? 'both teammates' : NAME[S.to];
    $('input').placeholder = S.kind === 'work' && tandem() ? `Message the team: ${workMembers().map((a) => `@${a}`).join(' or ')} to pick, or no one for everyone…`
      : S.kind === 'work' ? `Give ${NAME[workAgent()] ?? workAgent()} a task…  (Enter to send, Shift+Enter for a new line)`
      : collab ? 'A topic for both teammates to work through together…' : `Ask ${who}…  (Enter to send, Shift+Enter for a new line)`;
  }
  async function send() {
    const text = $('input').value.trim();
    if (!text || S.busy || !S.ready) return;
    if (S.kind === 'work') {
      if (agentLive() && !tandem()) return; // a tandem thread queues the task behind its members' runs
      const w = await act('/api/work', { text });
      if (w && (w.status !== 'paused' || tandem())) $('input').value = ''; // a paused solo task stays in the box for "Run anyway once"
      return;
    }
    const r = S.mode === 'collab'
      ? await act('/api/collab', { topic: text, rounds: Number($('rounds').value) || 3 })
      : await act('/api/ask', { text, to: S.to });
    if (r) $('input').value = '';
  }
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  $('stop').addEventListener('click', () => act(S.kind === 'work' ? '/api/agent/stop' : '/api/abort', {}));
  $('synth').addEventListener('click', () => act('/api/synth', {}));
  $('judge').addEventListener('click', () => act('/api/synth', { judge: true }));
  $('review').addEventListener('click', () => act('/api/review', {}));
  $('trim').addEventListener('click', () => act('/api/trim', {}));
  $('export').addEventListener('click', () => act('/api/export', {}, (r) => `Saved to ${r.file}${r.isVault ? '' : ' (that folder has no .obsidian folder: is it the vault root?)'}`));
  $('copy').addEventListener('click', async () => {
    try {
      const { markdown } = await api('/api/markdown');
      await navigator.clipboard.writeText(markdown);
      toast('Copied the conversation as Markdown');
    } catch (e) { toast(`Couldn't copy: ${e.message}`, true); }
  });

  // ---- settings ------------------------------------------------------------------------------
  document.addEventListener('click', (e) => { if (e.target.closest('[data-open-settings]')) $('settingsBtn').click(); });
  $('copyDiagnostics').addEventListener('click', async () => {
    try {
      const { text } = await api('/api/diagnostics');
      await navigator.clipboard.writeText(text);
      toast('Copied diagnostics: versions, checks and recent log lines (no keys or conversation text)');
    } catch (e) { toast(`Couldn't copy: ${e.message}`, true); }
  });
  $('themeBtn').textContent = themeLabel(document.documentElement.dataset.theme ?? 'system'); // the server stamped it
  $('themeBtn').addEventListener('click', async () => {
    const theme = nextTheme(S.settings.theme);
    applyTheme(theme);
    $('themeBtn').textContent = themeLabel(theme);
    const r = await act('/api/settings', { theme });
    if (r) S.settings = { ...S.settings, theme };
    else { applyTheme(S.settings.theme); $('themeBtn').textContent = themeLabel(S.settings.theme); }
  });
  $('settingsBtn').addEventListener('click', () => {
    const k = S.keychain ?? {};
    $('anthropicHint').textContent = k.problem ? `No usable keychain here (${k.problem}). Set ANTHROPIC_API_KEY in your environment instead.` : `An Anthropic Console API key (console.anthropic.com, API keys). Claude's calls are billed to that account. ${S.lanes.claude?.problem ? 'No key saved yet.' : 'A key is set; saving replaces it.'}`;
    $('keyHint').textContent = k.problem ? `No usable keychain here (${k.problem}). Set XAI_API_KEY in your environment instead.` : `Stored in ${k.backend}, never in a file. ${S.lanes.grok?.problem ? 'No key saved yet.' : 'A key is set; saving replaces it.'}`;
    $('key').value = '';
    $('vault').value = S.settings.vault ?? '';
    $('cap').value = S.settings.maxUsd ?? '';
    $('claudeModel').value = S.lanes.claude?.model ?? '';
    $('grokModel').value = S.lanes.grok?.model ?? '';
    $('settings').showModal();
  });
  $('saveKey').addEventListener('click', async () => {
    const r = await act('/api/key', { provider: 'xai', value: $('key').value }, (x) => x.warning || `Key saved to ${x.stored}`);
    if (r) $('key').value = '';
  });
  $('saveAnthropicKey').addEventListener('click', async () => {
    const r = await act('/api/key', { provider: 'anthropic', value: $('anthropicKey').value }, (x) => x.warning || `Key saved to ${x.stored}`);
    if (r) $('anthropicKey').value = '';
  });
  $('saveSettings').addEventListener('click', async () => {
    const r = await act('/api/settings', { vault: $('vault').value.trim(), maxUsd: $('cap').value === '' ? null : $('cap').value, claudeModel: $('claudeModel').value.trim(), grokModel: $('grokModel').value.trim() }, 'Settings saved');
    if (r) $('settings').close();
  });

  // ---- in-app updates (desktop only; the CLI server says "off") ---------------------------------
  const UPDATE_POLL_MS = 5 * 60 * 1000;
  async function loadUpdate() {
    try { $('updateBanner').innerHTML = updateBannerHtml(await api('/api/update')); } catch { /* not fatal: no banner */ }
  }
  $('updateBanner').addEventListener('click', async (e) => {
    if (!e.target.closest('[data-update-restart]')) return;
    try { $('updateBanner').innerHTML = updateBannerHtml(await api('/api/update/restart', {})); } catch { /* the banner stays */ }
  });
  loadUpdate();
  setInterval(loadUpdate, UPDATE_POLL_MS);

  // ---- first-run setup (Task 7) -------------------------------------------------------------
  let setup = null; let setupOpen = false; let setupTimer = null;
  function renderSetup() {
    $('setup').hidden = !setupOpen;
    if (setupOpen) $('setup').innerHTML = setupHtml(setup, { canPickFolder: setup.canPickFolder });
    $('setupBanner').innerHTML = setupOpen ? '' : setupBannerHtml(setup);
  }
  /** Re-read setup; `redraw` re-renders the open screen too (not on background refreshes: it would wipe what's being typed). */
  async function loadSetup({ fresh = false, redraw = true } = {}) {
    try { setup = await api(`/api/setup${fresh ? '?fresh=1' : ''}`); } catch { return; }
    if (redraw || !setupOpen) renderSetup(); else $('setupBanner').innerHTML = '';
  }
  on('state', () => { clearTimeout(setupTimer); setupTimer = setTimeout(() => loadSetup({ redraw: false }), 400); });
  $('setupBanner').addEventListener('click', (e) => { if (e.target.closest('[data-open-setup]')) { setupOpen = true; loadSetup(); } });
  $('setup').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.key) {
      const input = $(`setup-${b.dataset.key}-key`);
      b.disabled = true;
      const r = await act('/api/key', { provider: b.dataset.key, value: input.value }, (x) => x.warning || `Key saved to ${x.stored}`);
      b.disabled = false;
      if (r) await loadSetup();
      return;
    }
    if (b.id === 'setupSaveCap') { if (await act('/api/settings', { maxUsd: $('setupCap').value }, 'Spending cap set')) await loadSetup(); return; }
    if (b.id === 'pickFolder') {
      const r = await act('/api/pick-folder', {});
      if (r?.folder) { $('setupProjFolder').value = r.folder; if (!$('setupProjName').value.trim()) $('setupProjName').value = r.folder.split(/[\\/]/).filter(Boolean).pop() ?? ''; }
      return;
    }
    if (b.id === 'setupCreateProject') {
      const folder = $('setupProjFolder').value.trim();
      const name = $('setupProjName').value.trim() || folder.split(/[\\/]/).filter(Boolean).pop() || '';
      try { await api('/api/projects', { name, folder }); loadSessions(); await loadSetup(); } catch (err) { $('setupProjErr').textContent = err.message; }
      return;
    }
    if (b.id === 'setupCheck') { b.disabled = true; await loadSetup({ fresh: true }); return; }
    if (b.id === 'setupDone') { if (await act('/api/setup/done', {}, 'You\'re set up')) { setupOpen = false; await loadSetup(); } return; }
    if (b.id === 'setupLater') { setupOpen = false; renderSetup(); }
  });

  syncComposer();
  loadSessions();
  api('/api/setup').then((s) => { setup = s; setupOpen = s.show; renderSetup(); }).catch(() => {});
}
