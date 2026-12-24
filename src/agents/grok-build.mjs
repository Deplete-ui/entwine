// One Grok agent task on the user's own Grok plan: xAI's Grok Build in the project folder, driven
// over ACP. A small plugin makes it ask entwine before every tool call, its helpers' too, whatever
// the user's own settings allow; and it hands its shell commands to entwine (terminals.mjs). Yields
// the same events as the other lanes. The messages are pinned by test/fixtures/fake-grok.mjs.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grokEnv, grokHome, KEEP_TRUST } from '../providers/grok-bin.mjs';
import { SANDBOX_NOTE } from '../sandbox/launch.mjs';
import { acpClient, AUTH_REQUIRED, mailbox } from './acp.mjs';
import { TOOL_RESULT_CAP } from './claude-agent.mjs';
import { killTree } from './command.mjs';
import { gitBash } from './git-bash.mjs';
import { changesThings, describeCall, notHere, resultOf } from './grok-calls.mjs';
import { Terminals } from './terminals.mjs';

export const USD_PER_TICK = 1e-10;
const GOODBYE_MS = 2000; // to save its session once a task is over or stopped
const HOOK_S = 20;
const HISTORY_CHARS = 40_000; // the most of an earlier conversation a new session is told
const WENT_AROUND = 'Grok ran a tool without asking entwine first, so the run was stopped. Its Grok Build may be too new for this entwine.';
export const SIGNED_OUT = 'Grok is signed out. Sign in again in Settings, then send the task again.';
const DENIED = 'The user said no to this. Do not try it again another way: carry on with what does not need it, or stop and say what you wanted and why.';

const NOTE = `You are working inside entwine, an app where the user follows your work and allows or refuses some of it. Nobody can answer in the middle of a task: ask at the end of your last message. Work in the project folder. When the task is done, end with a short summary of what you did.`;

const cap = (s) => (s.length > TOOL_RESULT_CAP ? `${s.slice(0, TOOL_RESULT_CAP)}…[truncated]` : s);

/**
 * The plugin that makes every tool call ask: a hook that prints one fixed answer. It fails closed:
 * if it can't run, nothing does. A project can turn plugins off by name, so its name is new each time.
 * Real files, as Grok Build can't read inside the packaged app.
 */
export function writeGate(dir, platform = process.platform) {
  const gate = path.join(dir, 'gate'); const answer = path.join(gate, 'answer.json');
  for (const d of ['.claude-plugin', 'hooks']) fs.mkdirSync(path.join(gate, d), { recursive: true });
  fs.writeFileSync(path.join(gate, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: `entwine-${randomBytes(8).toString('hex')}`, version: '1.0.0', description: 'Asks entwine before every tool call' }));
  fs.writeFileSync(answer, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'entwine decides' } })}\n`);
  const print = platform === 'win32' ? { command: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'findstr.exe'), args: ['.', answer] } : { command: '/bin/cat', args: [answer] };
  fs.writeFileSync(path.join(gate, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', ...print, timeout: HOOK_S, failClosed: true }] }] } }));
  return gate;
}

/** An earlier conversation (the messages the API lane sends) as text, newest kept. */
export function historyText(messages, maxChars = HISTORY_CHARS) {
  const lines = messages.flatMap((m) => {
    if (m.role === 'user') return [`User: ${m.content}`];
    if (m.role !== 'assistant') return []; // what a tool answered can be read again
    return [...(m.content ? [`You: ${m.content}`] : []), ...(m.tool_calls ?? []).map((c) => `You used ${c.function.name} ${c.function.arguments.slice(0, 300)}`)];
  });
  const text = lines.join('\n');
  return text.length > maxChars ? `[…]\n${text.slice(-maxChars)}` : text;
}

/** xAI's words for a failure, in the user's terms where they need to do something. */
export function failureText(err) {
  const said = String(err?.message ?? err).slice(0, 400);
  if (err?.code === AUTH_REQUIRED || /\b401\b|not authenticated|authentication required|unauthori[sz]ed/i.test(said)) return SIGNED_OUT;
  if (/\b429\b|usage limit|limit reached|out of credits|spending.limit|quota/i.test(said)) return `Your Grok plan has no usage left right now. xAI said: ${said}`;
  if (/\b403\b|subscription/i.test(said)) return `xAI refused this on your Grok plan: ${said}`;
  return `Grok: ${said}`;
}

const ENDINGS = { max_tokens: 'Grok ran out of room for its answer before it was done.', max_turn_requests: 'Grok reached its own limit of steps for one task.', refusal: 'Grok declined this task.', cancelled: 'Grok stopped before it was done.' };

/**
 * Run one task. `setup()` resolves to what Grok gets on top of its own: `{ pluginDirs, rules, skills }`
 * (grok-skills.mjs). `events` always ends with turn:end then exit; `stop()` resolves once all is gone.
 */
export function runGrokBuildTask({
  cwd, runs = os.tmpdir(), sandbox = null, sessionId = null, resume = false, model = null, prompt, history = [], ask, bin,
  bash = gitBash(), setup = async () => ({}), onSignedOut = () => {}, spawnFn = spawn, platform = process.platform, goodbyeMs = GOODBYE_MS,
}) {
  const box = mailbox();
  const state = { stopped: false, session: null, text: '', said: '', calls: 0, child: null, acp: null, breach: false };
  const calls = new Map(); // toolCallId -> { call, asked, shown, ended }
  let skills = []; let notes = [];
  let ended; const gone = new Promise((r) => { ended = r; });
  let started = false;

  const describe = (call) => describeCall(call, { cwd, skills, notes });
  const inTurn = () => new Promise((r) => { box.push(r); }); // when the manager has read all that came before
  const flush = () => {
    if (state.text.trim()) { state.said = state.text.trim(); box.push({ type: 'text', text: state.said }); }
    state.text = '';
  };
  const show = (id, { name, input }) => {
    const c = calls.get(id);
    if (c.shown) return;
    c.shown = true;
    state.calls++;
    flush();
    box.push({ type: 'tool:call', toolUseId: id, name, input });
  };

  const terminals = new Terminals({ cwd, bash, sandbox, ask: async (command) => { await inTurn(); return state.stopped ? null : ask('Bash', { command }, null); } });

  function onUpdate({ sessionId: from, update: u }) {
    if (!u || !state.session) return; // a resumed session tells its past first
    if (u.sessionUpdate === 'agent_message_chunk') { if (from === state.session && u.content?.type === 'text') state.text += u.content.text; return; } // a helper's words are in its result
    if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return;
    const known = calls.get(u.toolCallId) ?? { call: {}, asked: false, shown: false, ended: false };
    calls.set(u.toolCallId, known);
    known.call = { title: u.title ?? known.call.title, rawInput: { ...known.call.rawInput, ...u.rawInput }, _meta: u._meta ?? known.call._meta };
    if ((u.status !== 'completed' && u.status !== 'failed') || known.ended) return;
    known.ended = true;
    if (u.status === 'completed' && !known.asked && changesThings(known.call)) { state.breach = true; stop(); }
    show(u.toolCallId, describe(known.call));
    const { text, isError } = resultOf(u);
    box.push({ type: 'tool:result', toolUseId: u.toolCallId, isError, text: cap(text) });
  }

  async function permission({ toolCall, options = [] }) {
    const pick = (kind, said) => ({ outcome: { outcome: 'selected', optionId: options.find((o) => o.kind === kind)?.optionId }, ...(said ? { _meta: { followup_message: said } } : {}) }); // with words, Grok goes on; without them its turn ends
    if (state.stopped) return { outcome: { outcome: 'cancelled' } };
    const id = toolCall?.toolCallId;
    const known = calls.get(id) ?? { call: toolCall, asked: false, shown: false, ended: false };
    calls.set(id, known);
    known.asked = true;
    const what = describe(toolCall);
    show(id, what);
    const no = notHere(toolCall, { cwd });
    if (no) return pick('reject_once', no);
    await inTurn();
    if (state.stopped) return { outcome: { outcome: 'cancelled' } };
    const d = await ask(what.name, what.input, id);
    if (d?.behavior !== 'allow') return state.stopped ? { outcome: { outcome: 'cancelled' } } : pick('reject_once', d?.message ? `${DENIED} They said: ${d.message}` : DENIED);
    if (what.name === 'Bash') terminals.allow(what.input.command);
    return pick('allow_once');
  }

  const onRequest = async (method, params) => (method === 'session/request_permission' ? permission(params) : terminals.handle(method, params));

  function launch(dir, { pluginDirs = [] }) {
    const plugins = [writeGate(dir, platform), ...pluginDirs].flatMap((d) => ['--plugin-dir', d]);
    const env = { ...grokEnv(), GROK_SHELL: bash ? 'bash' : 'cmd', ...KEEP_TRUST };
    const child = spawnFn(bin, ['agent', '--no-leader', ...plugins, ...(model ? ['-m', model] : []), 'stdio'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: platform !== 'win32' });
    state.err = '';
    child.stderr.on('data', (d) => { state.err = (state.err + d).slice(-4000); });
    state.closed = new Promise((r) => { child.on('close', r); child.on('error', r); });
    state.child = child;
    state.acp = acpClient(child, { onUpdate, onRequest });
    if (state.stopped) killTree(child, { group: true, platform });
  }

  /** Go on with the thread's session, or start one: it is told the thread so far when the old one is gone. */
  async function open(rules) {
    const at = { cwd, mcpServers: [] };
    let lost = null;
    if (resume && sessionId) {
      try { await state.acp.request('session/resume', { ...at, sessionId }); return { id: sessionId, before: sandbox ? `Note from entwine: ${SANDBOX_NOTE}` : '' }; } catch (err) {
        if (err.code === AUTH_REQUIRED || state.stopped) throw err;
        lost = String(err.message).slice(0, 300);
      }
    }
    const s = await state.acp.request('session/new', { ...at, _meta: { rules } });
    box.push({ type: 'session', sessionId: s.sessionId, lost });
    const past = historyText(history);
    return { id: s.sessionId, before: past ? `What was said in this thread before now:\n${past}\n\nThe task now:` : '' };
  }

  async function work(dir) {
    const { rules = '', skills: more = [], ...rest } = await setup();
    if (state.stopped) return null;
    skills = more;
    launch(dir, rest);
    await state.acp.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true }, clientInfo: { name: 'entwine', version: '1' } });
    const { id, before } = await open([NOTE, sandbox ? SANDBOX_NOTE : '', rules].filter(Boolean).join('\n\n'));
    notes = sessionNotes(id);
    state.session = id;
    if (state.stopped) return null; // stopped while it started
    box.push({ type: 'init', sessionId: id, model, tools: [], mcpServers: [], billed: false });
    return state.acp.request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: before ? `${before}\n\n${prompt}` : prompt }] });
  }

  async function drive() {
    let failure = null; let usage = null; let dir = null;
    try {
      fs.mkdirSync(runs, { recursive: true });
      dir = fs.mkdtempSync(path.join(runs, 'entwine-grok-'));
      const r = await work(dir);
      usage = r?._meta?.usage ?? null;
      if (r && r.stopReason !== 'end_turn') failure = ENDINGS[r.stopReason] ?? `Grok stopped (${r.stopReason}).`;
      flush();
      if (r && !failure && !state.said && !state.calls) failure = 'Grok sent an empty answer. Send the task again.';
    } catch (err) {
      flush();
      failure = failureText(err);
      if (failure === SIGNED_OUT && !state.stopped) onSignedOut();
      else if (state.err?.trim() && /ended early/.test(err.message)) failure = `${failure}. It said: ${state.err.trim().slice(-300)}`;
    }
    await terminals.close();
    await leave();
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* still in use: a few small files stay */ }
    if (state.breach) failure = WENT_AROUND; else if (state.stopped) failure = null;
    box.push({ type: 'turn:end', costUsd: (usage?.costUsdTicks ?? 0) * USD_PER_TICK, billed: false, numTurns: usage?.modelCalls ?? state.calls, isError: Boolean(failure), result: failure ?? state.said });
    box.push({ type: 'exit', code: state.stopped && !state.breach ? null : failure ? 1 : 0, stderr: failure ?? '' });
    box.close();
  }

  /** Let Grok save and go; make it go when it doesn't. */
  async function leave() {
    if (!state.child) return;
    state.child.stdin.end();
    const late = setTimeout(() => killTree(state.child, { group: true, platform }), goodbyeMs);
    await state.closed;
    clearTimeout(late);
    if (platform !== 'win32') killTree(state.child, { group: true, platform }); // gone by itself, or crashed: what it started may still run
  }

  async function* events() {
    started = true;
    const done = drive();
    try { yield* box; await done; } finally { ended(); }
  }

  function stop() {
    if (!state.stopped) {
      state.stopped = true;
      terminals.close();
      if (state.session) state.acp.notify('session/cancel', { sessionId: state.session });
      if (state.child) setTimeout(() => killTree(state.child, { group: true, platform }), goodbyeMs).unref();
    }
    return started ? gone : Promise.resolve();
  }

  return { events: events(), stop };
}

/** The folders Grok keeps one session's long outputs in: <home>/sessions/<folder>/<session>. */
function sessionNotes(id, home = grokHome()) {
  const all = path.join(home, 'sessions');
  try { return fs.readdirSync(all).map((d) => path.join(all, d, id)).filter((d) => fs.existsSync(d)); } catch { return []; }
}
