// A stand-in for xAI's Grok Build, speaking as version 1.0.116 was recorded doing: its ACP
// messages, `models`, `--version`, `login --device-auth` and `inspect --json`. What it does comes
// as JSON in FAKE_GROK; every message and start it gets is added to the file FAKE_GROK_LOG names.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(import.meta.url);

/** `spawnFn` for the code under test: starts this file instead of Grok Build, with `plan` as its script. */
export const fakeGrok = (plan = {}, log = '') => (_bin, args, opts) => spawn(process.execPath, [HERE, ...args], { ...opts, env: { ...opts.env, FAKE_GROK: JSON.stringify(plan), FAKE_GROK_LOG: log } });
export const readLog = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

/** One tool step; `more` can set ask, from, output, status, run. */
export const tool = (variant, input, more = {}) => ({ tool: { variant, input, ...more } });

// Only when a test starts it: `node --test` also runs every file in this folder by itself.
if (process.argv[1] === HERE && process.env.FAKE_GROK) await main();

async function main() {
  const plan = JSON.parse(process.env.FAKE_GROK);
  const [command] = process.argv.slice(2);
  const log = (o) => { if (process.env.FAKE_GROK_LOG) fs.appendFileSync(process.env.FAKE_GROK_LOG, `${JSON.stringify(o)}\n`); };
  log({ args: process.argv.slice(2), cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(XAI|GROK|ANTHROPIC|ENTWINE)_/.test(k))) });
  if (command === '--version') { console.log(`grok ${plan.version ?? '1.0.116'} (abc1234)`); return; }
  if (command === 'models') {
    const signedIn = plan.signedInFile ? fs.existsSync(plan.signedInFile) : plan.signedIn !== false;
    if (!signedIn && plan.renews) fs.writeFileSync(plan.signedInFile, ''); // an expired login: it says so first, then renews it
    console.log(signedIn ? 'You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.6' : 'You are not authenticated.\n\nDefault model: grok-4.6');
    return;
  }
  if (command === 'inspect') { console.log(JSON.stringify({ plugins: plan.plugins ?? [] })); return; }
  if (command === 'login') {
    if (plan.link) console.error(`To sign in, open:\n\n    ${plan.link}\n\nWaiting…`);
    await new Promise((r) => { setTimeout(r, plan.loginMs ?? 50); });
    if (plan.signedInFile) fs.writeFileSync(plan.signedInFile, '');
    process.exitCode = plan.loginCode ?? 0;
    return;
  }
  await agent(plan, log);
}

async function agent(plan, log) {
  let next = 1; const open = new Map(); let cancelled = () => {}; let isCancelled = false;
  const send = (o) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`);
  const ask = (method, params) => new Promise((resolve) => { const id = `g${next++}`; open.set(id, resolve); send({ id, method, params }); });
  const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });

  async function call(sessionId, { variant, input, name = variant, ask: asks = true, from = sessionId, output, status = 'completed', run = variant === 'Bash' }) {
    const toolCallId = `call-${next++}`; const _meta = { 'x.ai/tool': { name } };
    const rawInput = { variant, ...input };
    update(from, { sessionUpdate: 'tool_call', toolCallId, title: name, rawInput: input, _meta });
    update(from, { sessionUpdate: 'tool_call_update', toolCallId, rawInput, _meta });
    if (asks) {
      const { result } = await ask('session/request_permission', { sessionId: from, toolCall: { toolCallId, title: name, rawInput, _meta }, options: [{ optionId: 'always-allow', kind: 'allow_always' }, { optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }] });
      if (result?.outcome?.optionId !== 'allow-once') {
        update(from, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'The user elected to avoid running the tool.' } }] });
        return Boolean(result?._meta?.followup_message); // without words, the turn ends here
      }
    }
    let rawOutput = output ?? { type: 'Text', text: 'done' };
    if (run) {
      const made = await ask('terminal/create', { sessionId: from, command: plan.wrap ? `/bin/sh -lc '${input.command.replaceAll("'", `'"'"'`)}'` : input.command, args: [], env: [{ name: 'MSYS_NO_PATHCONV', value: '1' }, { name: 'FORCE_COLOR', value: '1' }], cwd: input.at ?? process.cwd(), outputByteLimit: 1000 });
      if (made.error) rawOutput = { type: 'Bash', output_for_prompt: `could not run: ${made.error.message}`, exit_code: 1 };
      else {
        const { terminalId } = made.result;
        const { result: { exitCode } } = await ask('terminal/wait_for_exit', { sessionId: from, terminalId });
        const { result: { output: text } } = await ask('terminal/output', { sessionId: from, terminalId });
        await ask('terminal/release', { sessionId: from, terminalId });
        rawOutput = { type: 'Bash', output_for_prompt: text, exit_code: exitCode };
      }
    }
    update(from, { sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput });
    return true;
  }

  async function prompt({ sessionId }) {
    for (const step of plan.steps ?? []) {
      if (isCancelled) return { stopReason: 'cancelled' };
      if (step.say) update(step.from ?? sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.say } });
      if (step.think) update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: step.think } });
      if (step.tool && !(await call(sessionId, step.tool))) return { stopReason: 'cancelled' };
      if (step.hang) await new Promise((r) => { cancelled = r; });
      if (step.leave) spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true }).unref(); // holds the pipes
      if (step.starts) { const c = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { stdio: 'ignore' }); c.unref(); fs.writeFileSync(step.starts, String(c.pid)); } // in its own process group
      if (step.crash) process.exit(3);
      if (step.fail) throw step.fail;
      if (step.stop) return { stopReason: step.stop };
    }
    return { stopReason: isCancelled ? 'cancelled' : 'end_turn', _meta: { usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 5, modelCalls: 2, costUsdTicks: 50_000_000 } } };
  }

  const answers = {
    initialize: () => ({ protocolVersion: 1 }),
    'session/new': () => { if (plan.signedIn === false) throw { code: -32000, message: 'Authentication required' }; return { sessionId: 'sess-new' }; },
    'session/resume': ({ sessionId }) => { if (plan.lost) throw { code: -32603, message: 'Path not found.' }; update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'said long ago' } }); return {}; },
    'session/prompt': prompt,
    'x.ai/session/delete': () => ({}),
  };
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const m = JSON.parse(line);
    log(m);
    if (!m.method) { open.get(m.id)?.(m); open.delete(m.id); continue; }
    if (m.method === 'session/cancel') { isCancelled = true; cancelled(); continue; }
    (async () => {
      try { send({ id: m.id, result: await answers[m.method](m.params) }); } catch (err) { send({ id: m.id, error: err }); }
    })();
  }
  process.exit(0);
}
