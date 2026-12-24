// entwine desktop UI: a client of the local engine server. Draws the shared transcript, streams
// both teammates live side by side, and sends commands. The HTML itself is built, and escaped, in
// thread.js, cards.js and the other modules.
import { createAvatar } from '/avatars.js';
import { esc, workMenuHtml, chipsHtml, chatAvailability, soloNoticeHtml, memberNoticeHtml, autoHtml } from '/cards.js';
import { sandboxHtml, windowsSetupHtml } from '/sandbox.js';
import { AGENTS, LIVE, NAME, UNKNOWN, agentLive, chatHtml, dirLabel, memberStatus, money, tandem, workHtml, workMembers } from '/thread.js';
import { patch } from '/patch.js';
import { atToken, insertFile, filePickHtml, pickKey } from '/files.js';
import { grokHtml, folderHint, setupHtml, setupBannerHtml } from '/setup.js';
import { updateBannerHtml } from '/update.js';
import { shortcutFor, stepKey, shortcutsHtml } from '/keys.js';
import { applyTheme, nextTheme, themeLabel } from '/theme.js';
import { activityHtml } from '/activity.js';

{
  const $ = (id) => document.getElementById(id);
  const S = { events: [], busy: false, busyIn: null, live: null, diff: null, notes: [], lanes: {}, budget: null, settings: {}, keychain: {}, session: null, project: 'chats', thread: null, mode: 'ask', to: 'both', ready: false, kind: 'chat', agent: null, agents: [], badges: {}, folders: {}, activity: false };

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
  /** Save a pasted key; a refusal stays under its field until the next try. */
  async function saveKey(provider, value, errId) {
    $(errId).textContent = '';
    try {
      const r = await api('/api/key', { provider, value });
      toast(r.warning || `Key saved to ${r.stored}`);
      return r;
    } catch (e) { $(errId).textContent = e.message; return null; }
  }
  let toastTimer = null;
  function toast(msg, bad = false) {
    const t = $('toast');
    t.textContent = msg;
    // Top layer, re-opened each time so it sits above whatever opened last (setup, the Settings dialog).
    if (t.matches(':popover-open')) t.hidePopover();
    t.showPopover();
    t.className = `show${bad ? ' bad' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = ''; }, bad ? 6000 : 3000);
  }

  let steppingTo = null; // the thread a next/previous shortcut is opening, so quick presses keep moving on

  // ---- live events ---------------------------------------------------------------------------
  const es = new EventSource('/api/events');
  const on = (type, fn) => es.addEventListener(type, (m) => fn(JSON.parse(m.data)));
  on('state', applyState);
  on('session', (st) => { S.notes = []; S.diff = null; applyState(st); if (unsent.has(S.session)) { putBack(unsent.get(S.session)); unsent.delete(S.session); } scroller.scrollTop = scroller.scrollHeight; if (steppingTo === `${S.project}/${S.thread}`) steppingTo = null; loadSessions(); });
  on('append', (ev) => {
    S.events.push(ev);
    if (S.live?.lanes.has(ev.author)) { S.live.lanes.delete(ev.author); if (!S.live.lanes.size) S.live = null; }
    queueLog(); renderLive(); renderTrack(); renderTitle();
  });
  on('lanes:start', ({ run, lanes, quiet }) => {
    S.live = { run, quiet, lanes: new Map(lanes.map((l) => [l.name, { ...l, text: '', footer: '', error: '', retry: '', done: false, t0: Date.now() }])) };
    renderLive(); renderTrack();
  });
  on('lane:delta', ({ name, text }) => { const l = S.live?.lanes.get(name); if (l) { l.text += text; queueLive(); } });
  on('lane:retry', ({ name, message }) => { const l = S.live?.lanes.get(name); if (l) { l.text = ''; l.retry = message; renderLive(); } });
  on('lane:error', ({ name, message }) => { const l = S.live?.lanes.get(name); if (l) { l.error = message; renderLive(); } });
  on('lane:end', ({ name, footer }) => { const l = S.live?.lanes.get(name); if (l) { l.footer = footer; l.done = true; renderLive(); } });
  on('projects', () => loadSessions());
  on('agent-activity', () => queueActivity());
  on('agent-status', ({ project, thread, status, agents }) => {
    if (project === S.project && thread === S.thread && S.agent) { S.agent.status = status; S.agent.members = agents ?? S.agent.members; queueLog(); renderBusy(); }
    queueSessions(); queueActivity();
  });
  on('approval', (d) => {
    const k = `${d.project}/${d.thread}`;
    S.badges = { ...S.badges, [k]: Math.max(0, (S.badges[k] ?? 0) + (d.state === 'pending' ? 1 : -1)) };
    if (d.project === S.project && d.thread === S.thread && S.agent) {
      S.agent.pending = d.state === 'pending' ? [...S.agent.pending, { id: d.id, tool: d.tool, input: d.input, always: d.always, alwaysLabel: d.alwaysLabel }] : S.agent.pending.filter((p) => p.id !== d.id);
      queueLog(); renderBusy();
    }
    queueSessions(); queueActivity(); renderActBadge();
    if (d.state === 'pending' && !S.activity && !(d.project === S.project && d.thread === S.thread)) toast(`${NAME[d.agent] ?? d.agent} is waiting for your approval in another thread`);
  });
  on('note', ({ text }) => { S.notes.push({ text }); renderNotes(); });
  const isHere = (at) => at?.project === S.project && `${at.thread}.jsonl` === S.session;
  on('failure', ({ message, ...at }) => { if (isHere(at)) { S.notes.push({ text: message, bad: true }); renderNotes(); } toast(message, true); });
  on('busy', ({ busy, ...at }) => {
    Object.assign(S, { busy, busyIn: busy ? at : null });
    if (isHere(at)) S.thread ??= at.thread; // a new chat has a name once something is asked in it
    if (busy && (isHere(at) || !S.session)) { S.notes = S.notes.filter((n) => n.bad); renderNotes(); } // what the last step said would sit under this one
    if (!busy && isHere(at)) { S.live = null; renderLive(); }
    queueSessions();
    renderBusy(); renderTrack();
  });
  es.onerror = () => { S.ready = false; renderBusy(); if (es.readyState === EventSource.CLOSED) toast('Lost the connection to the entwine engine. Restart the app.', true); };

  function applyState(st) {
    S.ready = true; // the live stream is open: nothing sent from now on can be missed
    Object.assign(S, { events: st.events, busy: st.busy, busyIn: st.busyIn, live: st.live && { ...st.live, lanes: new Map(st.live.lanes.map((l) => [l.name, { ...l }])) }, lanes: st.lanes, budget: st.budget, settings: st.settings, keychain: st.keychain, session: st.session, project: st.project ?? 'chats', thread: st.thread ?? null, kind: st.kind ?? 'chat', agent: st.agent ?? null, agents: st.agents ?? [], badges: st.pendingByThread ?? {} });
    if (S.sandbox?.works !== st.sandbox?.works || S.sandbox?.reason !== st.sandbox?.reason) boxes.clear(); // tried since, or set up: ask again
    S.sandbox = st.sandbox ?? null;
    S.grok = st.grok ?? null;
    applyTheme(S.settings.theme);
    $('themeBtn').textContent = themeLabel(S.settings.theme);
    renderAll(); renderActBadge();
    if (document.activeElement === $('input')) offerFiles(); else closePick(); // another project's files now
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
    const team = workMembers(S);
    for (const a of team) memberAvatar(a);
    for (const [a, av] of Object.entries(memberAv)) {
      const lane = S.live?.lanes.get(a);
      // an <svg>: .hidden is a plain property there, so the attribute is set
      if (work) { av.el.toggleAttribute('hidden', !team.includes(a)); av.setState(WORK_AVATAR[memberStatus(S, a)] ?? 'idle'); continue; }
      av.el.toggleAttribute('hidden', !AGENTS.includes(a)); // a chat has the chat pair
      av.setState(S.lanes[a]?.problem ? 'asleep' : lane && !lane.done ? 'thinking' : 'idle');
    }
  }
  const WORK_AVATAR = { running: 'working', waiting: 'waiting', queued: 'thinking', idle: 'idle', paused: 'asleep', stopped: 'asleep', error: 'asleep' };
  let msgAv = [];
  /** Fill the avatar slots of rows that are new in the log; those of rows that went are destroyed. */
  function fillAvatarSlots() {
    for (const a of msgAv) if (!a.el.isConnected) a.destroy();
    msgAv = msgAv.filter((a) => a.el.isConnected).concat([...$('log').querySelectorAll('.avslot:empty')].map((slot) => {
      const a = createAvatar(slot.dataset.m, { size: 24, live: false });
      slot.appendChild(a.el);
      return a;
    }));
  }
  let logTimer = null;
  const LOG_MS = 40; // events come in bursts: one redraw for each
  function renderLog() {
    clearTimeout(logTimer); logTimer = null;
    keepBottom(() => { patch($('log'), S.kind === 'work' ? workHtml(S) : chatHtml(S), S.session); fillAvatarSlots(); });
  }
  function queueLog() { logTimer ??= setTimeout(renderLog, LOG_MS); }

  function renderChips() {
    renderMembers();
    $('chips').innerHTML = chipsHtml({ members: S.kind === 'work' ? workMembers(S) : AGENTS, lanes: S.lanes, agents: S.agents });
    const b = S.budget;
    if (!b) return;
    const sessionCost = { billed: 0, notional: 0, unknown: false }; const onPlan = new Set();
    for (const e of S.events) {
      const m = e.meta ?? {};
      if (m.costUnknown) sessionCost.unknown = true; // xAI gave no price or no usage for a call
      if (m.costUsd == null) continue;
      sessionCost[m.billed ? 'billed' : 'notional'] += m.costUsd;
      if (!m.billed && m.costUsd) onPlan.add(e.author);
    }
    $('spend').innerHTML = `<b>${money(sessionCost.billed)}${sessionCost.unknown ? UNKNOWN : ''}</b> billed this conversation${b.maxUsd ? ` · cap ${money(b.maxUsd)}` : ''}${sessionCost.notional ? `<br>${esc([...onPlan].map((a) => S.agents?.find((x) => x.id === a)?.label ?? a).join(' and '))} ${money(sessionCost.notional)} on your plan (not billed)` : ''}`;
  }

  $('log').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.approval) {
      for (const x of b.parentElement.querySelectorAll('button')) x.disabled = true;
      if (!(await act('/api/approval', { id: b.dataset.approval, decision: b.dataset.decision }))) for (const x of b.parentElement.querySelectorAll('button')) x.disabled = false;
    } else if (b.id === 'raiseCap') $('settingsBtn').click();
    else if (b.id === 'clearRules') act('/api/approval/rules/clear', { project: S.project, thread: S.thread }, 'The agent will ask again');
    else if (b.id === 'runOnce') { const r = await act('/api/work', { text: b.dataset.task, overCapOnce: true, ...(b.dataset.to ? { to: b.dataset.to.split(',') } : {}) }); if (r && r.status !== 'paused' && $('input').value.trim() === b.dataset.task) $('input').value = ''; }
    else if (b.id === 'resumeRun') { b.disabled = true; if (!(await act('/api/work', { text: b.dataset.task, ...(b.dataset.to ? { to: b.dataset.to.split(',') } : {}) }))) b.disabled = false; }
    else if (b.dataset.undo) { b.disabled = true; if (!(await act('/api/work/undo', { project: S.project, thread: S.thread, run: b.dataset.undo }, (r) => `${r.restored.length + r.removed.length} file(s) put back${r.skipped.length ? `, ${r.skipped.length} left alone` : ''}`))) b.disabled = false; }
    else if (b.dataset.stopAgent) act('/api/agent/stop', { project: S.project, thread: S.thread, agent: b.dataset.stopAgent });
    else if (b.dataset.continue) { b.disabled = true; if (!(await act('/api/thread/handoff-continue', { project: S.project, thread: S.thread }))) b.disabled = false; }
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
      return `<article class="turn ${esc(l.name)}${l.done ? '' : ' writing'}"><div class="who"><b>${esc(l.label === l.name ? NAME[l.name] : `${NAME[l.name] ?? l.name} · ${l.label.split('·').slice(1).join('·').trim()}`)}</b><span>${esc(l.done ? l.footer.replace(/^\[|\]$/g, '') : `${secs}s`)}</span></div>${l.error ? `<div class="err">${esc(l.error)}</div>` : l.retry ? `<div class="small">${esc(l.retry)}</div>` : ''}<div class="stream">${esc(l.text)}</div></article>`;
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
    $('soloNotice').innerHTML = work ? memberNoticeHtml(workMembers(S), S.agents) : soloNoticeHtml(av);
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
    if (av.only) empty.querySelector('p').textContent = `Send a message and ${NAME[av.only]} answers. Add a key for ${NAME[av.missing[0].id]} in Settings to ask both side by side, or to let them collaborate. Chats can't open your files: for that, use + Work beside a project.`;
    else empty.querySelector('p').innerHTML = empty.dataset.both;
  }

  function renderBusy() {
    const work = S.kind === 'work';
    $('composer').classList.toggle('work', work);
    $('stop').hidden = work ? !agentLive(S) : !S.busy;
    $('send').disabled = !S.ready || (!work && (S.busy || chatAvailability(S.lanes).none)); // an agent that works takes the next task after this one
    for (const id of ['synth', 'judge', 'review', 'trim']) $(id).disabled = S.busy;
    const answered = S.events.some((e) => AGENTS.includes(e.author));
    for (const id of ['synth', 'judge', 'review', 'trim', 'export', 'copy']) if (!S.busy) $(id).disabled = !answered;
    applyAvailability();
    syncComposer();
    renderChips();
    renderAuto();
  }
  function renderAuto() {
    const work = S.kind === 'work'; const p = S.projects?.[S.project]; const box = boxes.get(S.project);
    for (const id of ['autoRow', 'sandboxRow']) $(id).hidden = !work;
    $('autoRow').innerHTML = work ? autoHtml(p, { boxed: box?.state === 'on' }) : '';
    const row = work ? sandboxHtml(box, { busy: boxBusy }) : '';
    if (row !== boxRow) $('sandboxRow').innerHTML = boxRow = row; // unchanged, what the user opened in it stays open
    if (work && p && (!box || box.on !== p.sandbox || box.folder !== p.folder)) loadBox(p);
  }
  // ---- the sandbox ----
  const boxes = new Map(); // project -> what its sandbox says, as of the switch and folder it was asked for
  let boxBusy = null; let boxAsk = null; let boxRow = '';
  const keepBox = (p, info) => { boxes.set(p.id, { ...info, on: p.sandbox, folder: p.folder }); renderAuto(); };
  async function loadBox(p, fresh = false) {
    const key = `${p.id} ${p.sandbox} ${p.folder}`;
    if (boxAsk === key && !fresh) return;
    boxAsk = key;
    try { keepBox(p, await api('/api/sandbox/info', { project: p.id, fresh })); } catch (e) { if (fresh) toast(e.message, true); } finally { if (boxAsk === key) boxAsk = null; }
  }
  async function whileBox(words, fn) {
    boxBusy = words; renderAuto();
    try { await fn(); } finally { boxBusy = null; renderAuto(); }
  }
  $('sandboxRow').addEventListener('click', (e) => {
    const p = S.projects?.[S.project]; const id = e.target.closest('button')?.id;
    if (!p) return;
    if (id === 'sandboxSetup') askSandboxSetup();
    else if (id === 'sandboxCheck') whileBox('Checking…', () => loadBox(p, true));
    else if (id === 'sandboxBtn') whileBox(p.sandbox ? 'Turning it off…' : 'Turning it on…', () => act('/api/project/sandbox', { project: p.id, on: !p.sandbox }, p.sandbox ? 'Sandbox off for this project, from the next task' : 'Sandbox on for this project, from the next task').then(() => loadSessions()));
  });
  function askSandboxSetup() { $('sandboxWhat').innerHTML = windowsSetupHtml(); $('sandboxErr').textContent = ''; $('sandboxDlg').showModal(); }
  $('sandboxNo').addEventListener('click', () => $('sandboxDlg').close());
  /** Set it up or take it off; Windows shows its own permission window meanwhile. */
  async function changeSandboxSetup(remove, btn, errId) {
    const label = btn.textContent; btn.disabled = true; btn.textContent = remove ? 'Removing…' : 'Setting up… this can take a few minutes'; $(errId).textContent = '';
    try {
      const r = await api('/api/sandbox/setup', { remove });
      boxes.clear(); renderAuto(); renderSandboxSettings();
      if (!remove && !r.ok) throw new Error(`Set up, but the sandbox can't run yet: ${r.reason}.`);
      toast(remove ? 'The Windows setup is removed' : 'The sandbox is ready. Turn it on per project, beside Auto.');
      return true;
    } catch (e) { $(errId).textContent = e.message; if (errId === 'sandboxErr' && !$('sandboxDlg').open) toast(e.message, true); return false; } finally { btn.disabled = false; btn.textContent = label; }
  }
  $('sandboxYes').addEventListener('click', async () => { if (await changeSandboxSetup(false, $('sandboxYes'), 'sandboxErr')) $('sandboxDlg').close(); });
  $('sandboxSetup2').addEventListener('click', askSandboxSetup);
  $('sandboxRemove').addEventListener('click', () => { if (confirm('Remove the sandbox\'s Windows account, group and firewall rules? Projects that have the sandbox on can\'t start agents until you turn it off for them.')) changeSandboxSetup(true, $('sandboxRemove'), 'sandboxHint'); });
  function renderSandboxSettings() {
    const { works: ok = null, reason } = S.sandbox ?? {};
    $('sandboxSettings').hidden = !S.sandbox?.windows;
    $('sandboxHint').textContent = ok ? 'Set up. Turn it on or off per project, beside Auto.' : ok === null ? 'Not checked yet.' : `Can't run here yet: ${reason}.`;
    $('sandboxSetup2').hidden = ok === true;
    $('sandboxRemove').hidden = !S.sandbox?.setUp;
  }
  $('autoRow').addEventListener('click', (e) => {
    if (!e.target.closest('#autoBtn')) return;
    const on = !S.projects[S.project].auto;
    act('/api/project/auto', { project: S.project, on }, on ? 'Auto is on for this project' : 'Every edit and command will ask');
  });

  // ---- projects and threads sidebar ----------------------------------------------------------
  const ago = (ms) => {
    const d = (Date.now() - ms) / 1000;
    if (d < 3600) return `${Math.max(1, Math.round(d / 60))} min ago`;
    if (d < 86400) return `${Math.round(d / 3600)} h ago`;
    return new Date(ms).toLocaleDateString();
  };
  const sidebar = { ask: 0, html: '', stale: false };
  async function loadSessions() {
    const ask = ++sidebar.ask;
    let projects = [];
    try { projects = await api('/api/projects'); } catch { return; }
    if (ask !== sidebar.ask) return; // a newer look is on its way
    const had = S.folders?.[S.project];
    S.folders = Object.fromEntries(projects.map((p) => [p.id, p.folder]));
    if (S.kind === 'work' && had !== S.folders[S.project]) queueLog(); // paths are shown relative to it
    S.projects = Object.fromEntries(projects.map((p) => [p.id, p]));
    renderAuto();
    const lists = await Promise.all(projects.map((p) => api(`/api/threads?project=${encodeURIComponent(p.id)}`).catch(() => [])));
    if (ask !== sidebar.ask) return;
    const html = projects.map((p, i) => {
      const here = p.id === S.project;
      const threads = lists[i].map((t) => {
        const n = S.badges[`${p.id}/${t.id}`] ?? 0;
        const dot = t.status || t.kind === 'work' ? `<i class="dot ${esc(t.status ?? 'idle')}" title="${esc(t.status ?? 'idle')}"></i>` : '';
        return `<button class="thr" data-project="${esc(p.id)}" data-thread="${esc(t.id)}" aria-current="${here && t.id === S.thread}">${dot}${esc(t.title)}${n ? `<b class="badge" title="waiting for your approval">${n}</b>` : ''}<small><i class="kind">${esc(t.kind)}</i>${esc(ago(t.mtime))} · ${t.turns} ${t.kind === 'work' ? 'message' : 'answer'}${t.turns === 1 ? '' : 's'}</small></button>`;
      }).join('');
      return `<section class="proj${here ? ' here' : ''}"><div class="proj-h"><span class="pname" title="${esc(p.folder ?? 'Conversations without a project')}">${esc(p.name)}</span>`
        + `${p.folderMissing ? '<span class="warn" title="This project\'s folder is missing">folder missing</span>' : ''}`
        + `${p.builtin ? '' : `<button class="add${p.wholeDrive ? ' warn' : ''}" data-folder="${esc(p.id)}" aria-label="Change folder" title="Change folder (now ${esc(p.folder)}${p.wholeDrive ? ', a whole drive: agents can read it but not edit' : ''})">✎</button>`}`
        + `<button class="add" data-new="${esc(p.id)}" title="New chat thread">+ Chat</button>`
        + `${p.builtin ? '' : `<button class="add" data-work="${esc(p.id)}" aria-haspopup="menu" title="Start an agent working in ${esc(p.folder)}">+ Work</button>`}</div>${threads}</section>`;
    }).join('');
    sidebar.stale = Boolean(document.querySelector('.workmenu')); // an open + Work menu is not pulled away: redrawn when it closes
    if (sidebar.stale || html === sidebar.html) return;
    sidebar.html = html;
    $('sessions').innerHTML = html;
  }
  let sessionsTimer = null;
  const queueSessions = () => { clearTimeout(sessionsTimer); sessionsTimer = setTimeout(loadSessions, 250); };
  const openThread = (project, thread) => { document.body.classList.remove('nav'); showActivity(false); return act('/api/thread/open', { project, thread }); };
  $('sessions').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.new) { openThread(b.dataset.new, null); $('input').focus(); return; }
    if (b.dataset.folder) { openProjectDlg({ id: b.dataset.folder }); return; }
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
    if (sidebar.stale) loadSessions();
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
  $('new').addEventListener('click', () => { openThread(S.project, null); $('input').focus(); });
  $('menu').addEventListener('click', () => document.body.classList.toggle('nav'));
  $('main').addEventListener('pointerdown', (e) => { if (!e.target.closest('#menu')) document.body.classList.remove('nav'); }); // a narrow window's sidebar closes by a click beside it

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
  let editingProject = null; // the project whose folder is being changed; null = a new one
  function openProjectDlg({ id = null } = {}) {
    editingProject = id;
    $('projTitle').textContent = id ? 'Change project folder' : 'New project';
    $('projNameRow').hidden = Boolean(id);
    $('createProject').textContent = id ? 'Change folder' : 'Create';
    $('projPick').hidden = !setup?.canPickFolder;
    $('projName').value = ''; $('projFolder').value = id ? S.folders?.[id] ?? '' : ''; $('projErr').textContent = '';
    $('projectDlg').showModal();
  }
  $('newProject').addEventListener('click', () => openProjectDlg());
  $('projPick').addEventListener('click', async () => {
    const r = await act('/api/pick-folder', {});
    if (r?.folder) $('projFolder').value = r.folder;
  });
  $('cancelProject').addEventListener('click', () => $('projectDlg').close());
  $('projectForm').addEventListener('submit', async (e) => {
    e.preventDefault(); // Enter or the Create button: create, and keep the dialog open on an error
    try {
      if (editingProject) {
        const p = await api('/api/project/folder', { project: editingProject, folder: $('projFolder').value.trim() });
        $('projectDlg').close();
        toast(`"${p.name}" now works in ${p.folder}`);
        await Promise.all([loadSessions(), loadSetup()]);
        return;
      }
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
  const answeringElsewhere = () => S.busy && S.kind !== 'work' && !isHere(S.busyIn);
  function syncComposer() {
    const collab = S.mode === 'collab';
    $('roundsWrap').hidden = !collab;
    $('to').classList.toggle('off', collab);
    const who = S.to === 'both' ? 'both teammates' : NAME[S.to];
    $('input').placeholder = answeringElsewhere() ? 'An answer is still being written in another thread. You can send when it is done, or stop it…'
      : S.kind === 'work' && tandem(S) ? `Message the team: ${workMembers(S).map((a) => `@${a}`).join(' or ')} to pick, or no one for everyone…`
      : agentLive(S) ? `What should ${NAME[workAgent()] ?? workAgent()} do next? It starts after the current task…`
      : S.kind === 'work' ? `Give ${NAME[workAgent()] ?? workAgent()} a task…  (Enter to send, Shift+Enter for a new line)`
      : collab ? 'A topic for both teammates to work through together…' : `Ask ${who}…  (Enter to send, Shift+Enter for a new line)`;
  }
  const unsent = new Map(); // session -> a refused message, when its thread is no longer the open one
  const putBack = (text) => { $('input').value = [text, $('input').value].filter(Boolean).join('\n'); };
  let sending = false; // a second Enter while the first is on its way is not a second message
  async function send() {
    const box = $('input'); const text = box.value.trim(); const from = S.session; const team = tandem(S);
    if (!text || sending || $('send').disabled) return;
    sending = true;
    box.value = ''; // at once, so what is typed next is not wiped when the answer comes
    let sent = null;
    try {
      if (S.kind === 'work') sent = await act('/api/work', { text });
      else if (S.mode === 'collab') sent = await act('/api/collab', { topic: text, rounds: Number($('rounds').value) || 3 });
      else sent = await act('/api/ask', { text, to: S.to });
    } finally { sending = false; }
    if (sent && (sent.status !== 'paused' || team)) return;
    if (S.session === from) putBack(text); else unsent.set(from, text); // refused, or paused: a solo task stays for "Run anyway once"
  }
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  // ---- @ offers the project's files ------------------------------------------------------------
  const pick = { files: [], at: 0, token: null, ask: 0 };
  function drawPick() {
    const open = pick.files.length > 0;
    $('filePick').innerHTML = filePickHtml(pick.files, pick.at);
    $('filePick').hidden = !open;
    $('input').setAttribute('aria-expanded', String(open));
    if (open) $('input').setAttribute('aria-activedescendant', `file-${pick.at}`); else $('input').removeAttribute('aria-activedescendant');
  }
  function closePick() { pick.ask++; pick.files = []; drawPick(); }
  async function offerFiles() {
    const token = S.project === 'chats' ? null : atToken($('input').value, $('input').selectionStart);
    if (!token) { closePick(); return; }
    const ask = ++pick.ask;
    let r; try { r = await api(`/api/files?${new URLSearchParams({ project: S.project, q: token.query })}`); } catch { return; } // no list: typing the path still works
    if (ask !== pick.ask) return; // typed on since
    Object.assign(pick, { files: r.files, at: 0, token });
    drawPick();
  }
  function takeFile(file) {
    const box = $('input');
    const r = insertFile(box.value, box.selectionStart, pick.token, file);
    box.value = r.text; box.setSelectionRange(r.caret, r.caret); box.focus();
    closePick();
  }
  $('input').addEventListener('input', offerFiles);
  $('input').addEventListener('blur', closePick);
  $('filePick').addEventListener('mousedown', (e) => { const b = e.target.closest('button'); if (b) { e.preventDefault(); takeFile(b.dataset.file); } }); // before blur closes the list
  $('input').addEventListener('keydown', (e) => {
    const does = pick.files.length ? pickKey(e) : null;
    if (does === null) return;
    if (does === 'take') takeFile(pick.files[pick.at]);
    else if (does === 'close') closePick();
    else { pick.at = (pick.at + does + pick.files.length) % pick.files.length; drawPick(); }
    e.preventDefault(); e.stopImmediatePropagation(); // not a send, not a shortcut
  });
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
    $('keyHint').textContent = `${k.problem ? `No usable keychain here (${k.problem}). Set XAI_API_KEY in your environment instead.` : `Stored in ${k.backend}, never in a file.`} Every call with it is billed. ${S.grok?.key ? 'A key is set; saving replaces it.' : 'No key saved yet.'}`;
    $('key').value = ''; $('anthropicKey').value = '';
    $('keyErr').textContent = '';
    $('anthropicKeyErr').textContent = '';
    $('vault').value = S.settings.vault ?? '';
    $('cap').value = S.settings.maxUsd ?? '';
    $('claudeModel').value = S.lanes.claude?.model ?? '';
    $('grokModel').value = S.lanes.grok?.model ?? '';
    $('grokModels').innerHTML = (S.grok?.models ?? []).map((m) => `<option value="${esc(m)}">`).join('');
    renderSandboxSettings();
    renderGrok();
    $('settings').showModal();
  });
  // Signing in to the Grok plan, in Settings and in setup: both follow the state as it changes.
  let grokOnPlan = null;
  function renderGrok() {
    for (const el of document.querySelectorAll('[data-grok]')) el.innerHTML = grokHtml(S.grok);
    const now = Boolean(S.grok?.plan);
    if (grokOnPlan !== null && now !== grokOnPlan) { if (now) toast('Signed in: Grok now runs on your plan'); loadSetup(); }
    grokOnPlan = now;
  }
  on('state', renderGrok);
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-grok-signin],[data-grok-cancel]');
    if (!b) return;
    b.disabled = true;
    if (b.dataset.grokCancel) await act('/api/grok/cancel', {});
    else { const r = await act('/api/grok/signin', {}); if (r?.url) window.open(r.url, '_blank', 'noopener'); } // the link is shown too, if this is blocked
    b.disabled = false;
  });
  const KEY_FIELDS = [['anthropic', 'anthropicKey'], ['xai', 'key']];
  async function saveKeyField([provider, id]) {
    const r = await saveKey(provider, $(id).value, `${id}Err`);
    if (r) $(id).value = '';
    return r;
  }
  $('saveAnthropicKey').addEventListener('click', () => saveKeyField(KEY_FIELDS[0]));
  $('saveKey').addEventListener('click', () => saveKeyField(KEY_FIELDS[1]));
  $('closeSettings').addEventListener('click', () => $('settings').close());
  $('settingsForm').addEventListener('submit', async (e) => { // Save, or Enter in any field
    e.preventDefault();
    for (const field of KEY_FIELDS) if ($(field[1]).value.trim() && !(await saveKeyField(field))) return; // a pasted key counts too; a refused one stays on screen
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
  const MAC = /mac/i.test(navigator.platform);
  const HOME = /win/i.test(navigator.platform) ? 'C:\\Users\\you' : MAC ? '/Users/you' : '/home/you';
  $('projFolder').placeholder = folderHint(HOME, 'gainscape');
  if (HOME.startsWith('/')) $('vault').placeholder = `${HOME}/Documents/Claude brain`;
  let setup = null; let setupOpen = false; let setupTimer = null;
  function renderSetup() {
    $('setup').hidden = !setupOpen;
    for (const behind of [$('side'), $('main')]) behind.inert = setupOpen; // not reachable by Tab either
    if (setupOpen) {
      const typed = [...$('setup').querySelectorAll('input')].map((i) => [i.id, i.value]);
      const keyOpen = $('setup').querySelector('details')?.open;
      $('setup').innerHTML = setupHtml(setup, { canPickFolder: setup.canPickFolder, folder: folderHint(HOME) });
      for (const [id, value] of typed) if (value && $(id)) $(id).value = value; // saving one field doesn't empty the others
      if (keyOpen && $('setup').querySelector('details')) $('setup').querySelector('details').open = true;
    }
    $('setupBanner').innerHTML = setupOpen ? '' : setupBannerHtml(setup);
  }
  /** Re-read setup; `redraw` re-renders the open screen too (not on background refreshes: it would wipe what's being typed). */
  async function loadSetup({ fresh = false, redraw = true } = {}) {
    try { setup = await api(`/api/setup${fresh ? '?fresh=1' : ''}`); } catch { return; }
    if (redraw || !setupOpen) renderSetup(); else $('setupBanner').innerHTML = '';
  }
  on('state', () => { clearTimeout(setupTimer); setupTimer = setTimeout(() => loadSetup({ redraw: false }), 400); });
  $('setupBanner').addEventListener('click', (e) => { if (e.target.closest('[data-open-setup]')) { setupOpen = true; loadSetup(); } });
  $('setup').addEventListener('keydown', (e) => { // Enter in a field presses its button
    if (e.key !== 'Enter' || e.isComposing || !e.target.matches('input')) return;
    e.preventDefault();
    (e.target.closest('.row').querySelector('button:not(.ghost)') ?? $('setupCreateProject'))?.click();
  });
  $('setup').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.key) {
      const input = $(`setup-${b.dataset.key}-key`);
      b.disabled = true;
      const r = await saveKey(b.dataset.key, input.value, `setup-${b.dataset.key}-err`);
      b.disabled = false;
      if (r) { input.value = ''; await loadSetup(); }
      return;
    }
    if (b.dataset.changeFolder) { openProjectDlg({ id: b.dataset.changeFolder }); return; }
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

  // ---- keyboard shortcuts (ui/keys.js) --------------------------------------------------------
  async function stepThread(dir) {
    const keys = [...$('sessions').querySelectorAll('.thr')].map((b) => `${b.dataset.project}/${b.dataset.thread}`);
    const key = stepKey(keys, steppingTo ?? `${S.project}/${S.thread}`, dir);
    if (!key || key === `${S.project}/${S.thread}`) return;
    steppingTo = key;
    const { project, thread } = split(key);
    if (!(await openThread(project, thread)) && steppingTo === key) steppingTo = null; // refused, e.g. mid-answer
  }
  function toggleDiff() {
    const close = $('log').querySelector('[data-closediff]');
    (close ?? [...$('log').querySelectorAll('[data-diff]')].at(-1))?.click();
  }
  const SHORTCUT_ACTIONS = {
    help: () => ($('keysDlg').open ? $('keysDlg').close() : $('keysDlg').showModal()),
    new: () => $('new').click(),
    next: () => stepThread(1),
    prev: () => stepThread(-1),
    stop: () => { if (document.querySelector('.workmenu')) closeWorkMenu(); else if (document.body.classList.contains('nav')) document.body.classList.remove('nav'); else if (!$('stop').hidden) $('stop').click(); },
    diff: () => toggleDiff(),
    models: () => { $('settingsBtn').click(); $('claudeModel').focus(); },
    settings: () => $('settingsBtn').click(),
  };
  $('keysList').innerHTML = shortcutsHtml({ mac: MAC });
  $('keysBtn').addEventListener('click', () => SHORTCUT_ACTIONS.help());
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const id = shortcutFor(e, { mac: MAC });
    const covered = setupOpen || document.querySelector('dialog[open]'); // what's behind setup or a dialog isn't reachable by key either
    if (covered && !(id === 'help' && (setupOpen || $('keysDlg').open))) return; // Escape closes a dialog by itself
    if (!id) {
      const pick = /^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey ? document.querySelectorAll('.workmenu button')[e.key - 1] : null;
      if (pick) { e.preventDefault(); pick.click(); }
      return;
    }
    e.preventDefault();
    if (e.repeat && id !== 'next' && id !== 'prev') return;
    SHORTCUT_ACTIONS[id]();
  });

  syncComposer();
  loadSessions();
  api('/api/setup').then((s) => { setup = s; setupOpen = s.show; renderSetup(); }).catch(() => {});
}
