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

/** What an agent asks for, after its name. */
export const askHtml = (tool) => (tool === 'Website' ? 'has a command that wants to reach a <b>new website</b>' : `wants to use <b>${esc(tool)}</b>`);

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
  if (tool === 'Website') return `<pre>${esc(input.host)}</pre>${input.command ? `<div class="hint">for this command</div><pre>${esc(input.command)}</pre>` : ''}`;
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
  const ready = agents.filter((a) => a.available);
  const together = ready.length > 1
    ? `<button type="button" role="menuitem" data-agents="${esc(ready.map((a) => a.id).join(','))}" data-project="${esc(project)}" title="Start them working together: each in its own git worktree, or taking turns outside git">`
      + `${ready.map((a) => `<span class="avslot" data-m="${esc(a.id)}"></span>`).join('')}<b>Together</b><small>${esc(ready.map((a) => a.label).join(' + '))}</small></button>`
    : '';
  return `<div class="workmenu" role="menu" aria-label="Start an agent working">${items}${together}</div>`;
}

// ---- tandem work rows: commits, hand-offs, diffs and hand-off rules ----
const name = (id) => { const a = String(id ?? ''); return a ? a[0].toUpperCase() + a.slice(1) : 'Agent'; };

/** An agent's work committed on its own branch, with View diff and (until merged) Merge. */
export function commitHtml(e, { merged = false } = {}) {
  const m = e.meta ?? {};
  const who = esc(e.author);
  if (m.error) return `<div class="small fail">${esc(name(e.author))} couldn't commit its work on <code>${esc(m.branch)}</code>: ${esc(m.error)}</div>`;
  const files = m.files ?? [];
  return `<div class="commit"><div>${esc(name(e.author))} committed ${files.length} file${files.length === 1 ? '' : 's'} on <code>${esc(m.branch)}</code>`
    + ` <span class="dim">${esc(String(m.sha ?? '').slice(0, 7))}</span></div>`
    + `<div class="small dim">${files.map((x) => `<code>${esc(x)}</code>`).join(' ')}</div>`
    + `<div class="actions"><button type="button" class="ghost mini" data-diff="${who}">View diff</button>`
    + `${merged ? '<span class="small">merged</span>' : `<button type="button" class="ghost mini" data-merge="${who}" title="Merge into the folder's checked-out branch">Merge</button>`}</div></div>`;
}

/** One agent handing off to another: the request is the teammate's, shown as such. */
export function handoffHtml(e) {
  const m = e.meta ?? {};
  const noDiff = m.diffError ? `<div class="small">Sent without ${esc(name(m.from))}'s diff (it could not be read: ${esc(m.diffError)})</div>` : '';
  return `<div class="handoff"><b>${esc(name(m.from))} → ${esc(name(m.to))}</b>${m.auto ? ' <span class="dim">(automatic)</span>' : ''}: ${esc(m.request)}${noDiff}</div>`;
}

/** The model chips: one per agent shown (a work thread's members), with its model and what keeps it from running. */
export function chipsHtml({ members = [], lanes = {}, agents = [] } = {}) {
  return members.map((a) => {
    const l = lanes[a] ?? {}; const info = agents.find((x) => x.id === a);
    const problem = l.problem ? (a === 'grok' ? 'not signed in: sign in with Grok in Settings' : l.problem) : (info && !info.available ? info.why : null);
    return `<span class="${esc(a)}"><b>${esc(info?.label ?? name(a))}</b>${esc(l.model || 'default model')}${problem ? ` · <span class="bad">${esc(problem)}</span>` : ''}</span>`;
  }).join('');
}

/** A hand-off that waits for the user, with Continue while it is still the latest word. */
export function handoffPausedHtml(e, { open = false } = {}) {
  const m = e.meta ?? {};
  return `<div class="paused"><b>Hand-off paused:</b> ${esc(name(m.from))} → ${esc(name(m.to))}: ${esc(m.request)}<div class="small">${esc(m.reason)}</div>`
    + `${open ? '<div class="actions"><button type="button" class="send" data-continue="1">Continue</button></div>' : ''}</div>`;
}

/** An agent's diff since its branch forked, for the user to read before merging. */
export function diffPanelHtml({ agent, branch, stat = '', diff = '', truncated = false } = {}) {
  return `<div class="diffpanel"><h3>${esc(name(agent))}'s changes on <code>${esc(branch)}</code>`
    + `<button type="button" class="ghost mini" data-closediff="1">Close</button></h3>`
    + `${stat ? `<pre class="stat">${esc(stat)}</pre>` : ''}<pre class="diff">${esc(diff || 'Nothing here that the folder does not already have (merged, or no changes yet).')}</pre>`
    + `${truncated ? '<div class="small">The diff is cut here: see the rest in your git tool.</div>' : ''}</div>`;
}

/** "When A finishes, B reviews" toggles for every ordered pair of members; `rules` maps after → to. */
export function handoffRulesHtml(members = [], rules = {}) {
  const pairs = members.flatMap((a) => members.filter((b) => b !== a).map((b) => [a, b]));
  return `<div class="rules small dim">${pairs.map(([a, b]) => `<button type="button" class="ghost mini" data-rule-after="${esc(a)}" data-rule-to="${esc(b)}" aria-pressed="${rules[a] === b}">When ${esc(name(a))} finishes, ${esc(name(b))} reviews</button>`).join(' ')}</div>`;
}

// ---- Auto, undo and pauses ----
const AUTO_WARNING = '<span class="autowarn"><b>Not a sandbox.</b> Auto judges commands by reading them, so a script could do something it misses. Undo covers edits, not commands.</span>';

/** Beside the message box of a work thread: whether its project's agents run by themselves. `boxed`: their commands run in the sandbox. */
export function autoHtml(p, { boxed = false } = {}) {
  if (!p) return '';
  const says = p.wholeDrive ? 'This project is a whole drive: agents can read it but not edit. Click ✎ beside its name to pick a folder.'
    : p.auto ? 'Normal work runs by itself. Deleting, overwriting, sending out or leaving the folder asks you first.'
      : 'Every edit and command asks you first.';
  return `<button type="button" class="ghost mini" id="autoBtn" aria-pressed="${Boolean(p.auto)}">Auto: ${p.auto ? 'on' : 'off'}</button><span>${says}</span>${p.auto && !boxed ? AUTO_WARNING : ''}`;
}

/** Why a call still asks in Auto. */
export const whyHtml = (why) => (why ? `<div class="why">Asking because ${esc(why)}.</div>` : '');

/** Paths as the user knows them: without the project folder in front. */
const list = (paths, folder) => paths.map((p) => `<code>${esc(folder && p.startsWith(folder) ? p.slice(folder.length).replace(/^[\\/]/, '') : p)}</code>`).join(' ');

/** Files a run changed in the project folder, with Undo until it was used. */
export function undoHtml(e, { done = false, busy = false } = {}) {
  const files = e.meta.files ?? [];
  return `<div class="undo small"><span>${esc(name(e.author))} changed ${files.length} file${files.length === 1 ? '' : 's'}</span>`
    + `${done ? '<span class="dim">undone</span>' : `<button type="button" class="ghost mini" data-undo="${esc(e.meta.run)}"${busy ? ' disabled' : ''} title="Put these files back as they were before this run. Changes made by commands are not covered.">Undo these changes</button>`}</div>`;
}

export function undoneHtml(e, { folder } = {}) {
  const { restored = [], removed = [], skipped = [], agent } = e.meta;
  return `<div class="small">You undid ${esc(name(agent))}'s changes.${restored.length ? ` Put back: ${list(restored, folder)}.` : ''}${removed.length ? ` Removed (it had created them): ${list(removed, folder)}.` : ''}`
    + `${skipped.map((s) => ` <span class="fail">Left alone: ${list([s.path], folder)}, ${esc(s.why)}.</span>`).join('')}</div>`;
}

/** A paused run: at the cap, or because the agent was going in circles. */
export function pausedHtml(m) {
  const to = m.to ? ` data-to="${esc(m.to.join(','))}"` : '';
  if (m.kind === 'check') return `<div class="paused"><b>Paused to check with you:</b> ${esc(m.reason)}.<div class="actions"><button type="button" class="send" id="resumeRun" data-task="${esc(m.task)}"${to}>Continue</button></div></div>`;
  return `<div class="paused"><b>Paused at the spending cap.</b> ${esc(m.reason)}<div class="actions"><button type="button" class="ghost" id="raiseCap">Raise cap</button><button type="button" class="send" id="runOnce" data-task="${esc(m.task)}"${to}>Run anyway once</button></div></div>`;
}

// ---- one agent set up: what can still run, and how to add the other --------------------------
const CHAT_PAIR = ['claude', 'grok'];
const KEY_NAME = { claude: 'an Anthropic key', grok: 'an xAI key' };

/** The chat pair from state().lanes: who can answer, the only one (if one), and why the others can't. */
export function chatAvailability(lanes = {}) {
  const missing = CHAT_PAIR.filter((a) => lanes[a]?.problem).map((a) => ({ id: a, why: String(lanes[a].problem) }));
  const ready = CHAT_PAIR.filter((a) => !lanes[a]?.problem);
  return { ready, only: ready.length === 1 ? ready[0] : null, none: ready.length === 0, missing };
}

/** Above the composer in a chat when only one can answer; nothing when both can, or when neither can (the setup banner says so). */
export function soloNoticeHtml(av) {
  if (!av.only) return '';
  const add = av.missing.map((m) => `<button type="button" class="linkish" data-open-settings="${esc(m.id)}">Add ${esc(KEY_NAME[m.id] ?? 'a key')}</button>`).join(' ');
  const why = av.missing.map((m) => `${name(m.id)}: ${esc(m.why)}`).join(' · ');
  const head = `Only ${name(av.only)} is set up. Both, Collaborate, Joint answer, Blind judge and Review need ${name(av.missing[0].id)} too.`;
  return `<div class="solo-notice" role="note"><span>${head} <small>${why}</small></span>${add}</div>`;
}

/** In a work thread: members that can't run right now, said before the user sends them a task. */
export function memberNoticeHtml(members = [], agents = []) {
  const down = members.map((m) => agents.find((a) => a.id === m)).filter((a) => a && !a.available);
  if (!down.length) return '';
  return `<div class="solo-notice" role="note"><span>${down.map((a) => `${esc(a.label)} can't run in this thread: ${esc(a.why ?? 'not available')}.`).join(' ')}</span><button type="button" class="linkish" data-open-settings="${esc(down[0].id)}">Open Settings</button></div>`;
}
