#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import { Transcript, AGENTS } from '../src/transcript.mjs';
import { parseInput, otherOf } from '../src/router.mjs';
import { Orchestrator } from '../src/orchestrator.mjs';
import { ClaudeCodeProvider } from '../src/providers/claude-code.mjs';
import { GrokProvider } from '../src/providers/grok.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { color } from '../src/render.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { Budget } from '../src/budget.mjs';
import { Keychain, resolveKey, KEYS, validateKey } from '../src/keychain.mjs';
import { exportToVault, resolveVault } from '../src/obsidian.mjs';
import { legacyEnv } from '../src/home.mjs';

legacyEnv(); // LEGACY settings (DUET_*) still count, before any is read

// Node's fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY=1 is set at startup. Behind a proxy
// (corporate network, cloud sandbox) that silently breaks the Grok lane, so re-launch once with it.
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY && !process.env.ENTWINE_NO_REEXEC) {
  const [maj, min] = process.versions.node.split('.').map(Number);
  const quiet = maj > 21 || (maj === 21 && min >= 3) || (maj === 20 && min >= 11) ? ['--disable-warning=UNDICI-EHPA'] : [];
  const child = spawn(process.execPath, [...quiet, ...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
  });
  process.on('SIGINT', () => {}); // the child owns Ctrl-C handling
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 130 : 1)));
  await new Promise(() => {}); // park this process until the child exits
}

const HELP = `
entwine — Claude and Grok as teammates in one terminal

  <message>              send to the default target (both, unless changed)
  @claude / @grok <msg>  send to one teammate
  @both <message>        both answer in parallel, without seeing each other's answer

  /collab [N] <topic>    group project: a blind round (parallel, independent), then N-1 rounds
                         where both answer each other in parallel, then a joint synthesis
                         (default N=2; /debate is an alias)
  /review <claude|grok>  that teammate reviews the other's latest answer and builds on it
  /synth                 joint synthesis: both write one independently, entwine merges and credits
  /synth judge           opt-in neutral review: fresh context, teammates relabeled A/B,
                         and the judge role rotates between the two models
  /trim [--no-summary]   drop old context in one logged cut, keeping a rotating-teammate summary
  /budget [usd]          show spend, or set the cap on billed spend
  /lane [claude|grok]    on narrow terminals, switch which answer streams live (Tab does the same);
                         on wide ones every teammate is shown side by side (--no-panes to opt out)
  /target <claude|grok|both>  change the default target
  /model <claude|grok> <id>   switch model for a lane
  /doctor                diagnose the Claude CLI, the Grok sign-in or key, proxy and model
  /export <file.md>      write the transcript as Markdown
  /export obsidian       file the synthesis + dissent (not the transcript) in your Obsidian vault
  /history               print the transcript
  /help, /quit           (Ctrl-C cancels a running turn; at the prompt it exits)

  One-shot:  entwine "question"                 (asks both, prints, exits)
             entwine --collab 2 "topic"         (runs a collaboration non-interactively)
  Options:   --max-usd <n>   cap billed spend (Claude and Grok)
             --obsidian [--vault <path>]   after a one-shot run, export to the vault
                             (vault: --vault, ENTWINE_VAULT or OBSIDIAN_VAULT_PATH)
             --no-panes      status line + Tab instead of side-by-side panes
             --resume <session.jsonl>   --out <file.jsonl>   --to <claude|grok|both>
  App:       entwine serve [--port N]     the desktop app's screen, in your browser
  Keys:      entwine key set xai|anthropic | entwine key status | entwine key delete xai|anthropic
             (stored in the OS keychain; XAI_API_KEY / ANTHROPIC_API_KEY in the environment override them)
  Grok:      uses your Grok plan once Grok Build is signed in (in the app, or: grok login), else the xAI key
  Diagnose:  entwine doctor
`;

/** Read a secret without echoing it (TTY), or from piped stdin. */
async function readSecret(label) {
  if (!process.stdin.isTTY) {
    let s = '';
    for await (const c of process.stdin) s += c;
    return s.trim();
  }
  process.stderr.write(label);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve, reject) => {
    let s = '';
    const onData = (buf) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') { done(); return resolve(s.trim()); }
        if (ch === '\u0003') { done(); return reject(new Error('cancelled')); }
        if (ch === '\u007f' || ch === '\b') s = s.slice(0, -1);
        else if (ch >= ' ') s += ch;
      }
    };
    const done = () => { process.stdin.off('data', onData); process.stdin.setRawMode(false); process.stdin.pause(); process.stderr.write('\n'); };
    process.stdin.on('data', onData);
  });
}

function obsidianExport() {
  const r = exportToVault({ vault: resolveVault(argv.vault), transcript });
  process.stdout.write(`obsidian: wrote ${r.file}${r.isVault ? '' : ' (note: no .obsidian folder there; is that the vault root?)'}\n`);
}

async function keyCommand([op, name = 'xai']) {
  const kc = new Keychain();
  if (!KEYS[name]) { process.stderr.write(`unknown key "${name}" (known: ${Object.keys(KEYS).join(', ')})\n`); return 2; }
  const problem = kc.unavailable();
  if (op === 'status') {
    const r = resolveKey(name, { keychain: kc });
    process.stdout.write(`${name}: ${r.source ? `set (from ${r.source === 'env' ? KEYS[name] + ' env var' : kc.backend}), ${r.value.length} chars` : 'not set'}\nkeychain: ${kc.backend}${problem ? ` (unavailable: ${problem})` : ''}\n`);
    return 0;
  }
  if (problem) { process.stderr.write(`no usable keychain: ${problem}.\nentwine will not write keys to a plaintext file. Set ${KEYS[name]} in your environment instead.\n`); return 1; }
  if (op === 'set') {
    const { value: v, error, warning } = validateKey(name, await readSecret(`Paste your ${name} API key (input hidden): `));
    if (error) { process.stderr.write(`${error} Nothing was stored.\n`); return 1; }
    if (warning) process.stderr.write(`warning: ${warning}\n`);
    kc.set(name, v);
    process.stdout.write(`stored in ${kc.backend} as service "entwine", account "${name}"\n`);
    return 0;
  }
  if (op === 'delete') { process.stdout.write(kc.delete(name) ? 'deleted\n' : 'nothing to delete\n'); return 0; }
  process.stderr.write('usage: entwine key set|status|delete [xai|anthropic]\n');
  return 2;
}

function parseArgv(argv) {
  const o = { positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--resume') o.resume = argv[++i];
    else if (a === '--debate' || a === '--collab') o.collab = Number(argv[++i]);
    else if (a === '--max-usd') o.maxUsd = Number(argv[++i]);
    else if (a === '--no-panes') o.noPanes = true;
    else if (a === '--vault') o.vault = argv[++i];
    else if (a === '--obsidian') o.obsidian = true;
    else if (a === '--to') o.to = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--port') o.port = Number(argv[++i]);
    else if (a === '-h' || a === '--help') o.help = true;
    else o.positional.push(a);
  }
  return o;
}

const argv = parseArgv(process.argv.slice(2));
if (argv.help) { process.stdout.write(HELP); process.exit(0); }
if (argv.positional[0] === 'key') process.exit(await keyCommand(argv.positional.slice(1)));
if (argv.positional[0] === 'serve' && argv.positional.length === 1) {
  // The engine behind a local web UI: the same thing the desktop app shows, in your browser.
  const { Engine } = await import('../src/engine.mjs');
  const { startServer } = await import('../src/server.mjs');
  const s = await startServer({ engine: new Engine(), port: Number.isInteger(argv.port) ? argv.port : 0 });
  process.stdout.write(`entwine is running. Open this link (it carries a one-time token, so keep it private):\n  ${s.url}\nCtrl-C to stop.\n`);
  process.on('SIGINT', () => s.close().then(() => process.exit(0)));
  await new Promise(() => {});
}
if (argv.positional[0] === 'doctor' && argv.positional.length === 1) {
  const grok = new GrokProvider();
  await grok.signIn.refresh();
  process.exit(runDoctor({ grokModel: grok.model, grok: grok.signIn }) ? 0 : 1);
}

const providers = process.env.ENTWINE_MOCK
  ? { claude: new MockProvider('claude'), grok: new MockProvider('grok') }
  : { claude: new ClaudeCodeProvider({ apiKey: resolveKey('anthropic').value ?? null }), grok: new GrokProvider({ apiKey: resolveKey('xai').value ?? undefined }) };
providers.grok.signIn?.refresh(); // meanwhile a sign-in seen on this PC counts

const transcript = argv.resume ? Transcript.open(argv.resume) : new Transcript({ file: argv.out || Transcript.defaultFile() });
const budget = new Budget({ maxUsd: Number.isFinite(argv.maxUsd) ? argv.maxUsd : Number(process.env.ENTWINE_MAX_USD || Infinity) });
const orch = new Orchestrator({ providers, transcript, budget, ...(argv.noPanes ? { panes: false } : {}) });
let defaultTargets = argv.to ? parseInput(`@${argv.to} x`).targets : [...AGENTS];

for (const a of AGENTS) {
  const problem = providers[a].check();
  if (problem) process.stderr.write(color('red', `warning: ${a} lane unavailable: ${problem}\n`, process.stderr.isTTY));
}

// ---- one-shot mode -------------------------------------------------------
if (argv.positional.length) {
  const text = argv.positional.join(' ');
  process.on('SIGINT', () => (orch.busy ? orch.abort() : process.exit(130)));
  let code = 0;
  try {
    if (argv.collab) code = (await orch.collab(text, argv.collab))?.length ? 0 : 1;
    else {
      const a = parseInput(text, defaultTargets);
      code = (await orch.say(a.text, a.targets)).length ? 0 : 1;
    }
    if (argv.obsidian) obsidianExport();
  } catch (e) {
    process.stderr.write(color('red', `${e.message}\n`, process.stderr.isTTY));
    code = 1;
  }
  process.stderr.write(color('dim', `\n${budget.summary()}\ntranscript: ${transcript.file}\n`, process.stderr.isTTY));
  process.exit(code);
}

// ---- interactive REPL ----------------------------------------------------
// Serialize input: a line typed while a turn runs waits its turn instead of racing it.
let queue = Promise.resolve();
const COMMANDS = ['/collab', '/debate', '/review', '/critique', '/synth', '/synth judge', '/trim', '/budget', '/lane', '/target', '/model', '/doctor', '/export', '/history', '/help', '/quit', '@claude', '@grok', '@both'];
// Tab: mid-answer it swaps the live lane (and is swallowed); at the prompt it completes commands.
function completer(line) {
  if (orch.busy) { orch.swapLane(); return [[], line]; }
  const hits = COMMANDS.filter((c) => c.startsWith(line));
  return [hits.length ? hits : [], line];
}
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY, completer: process.stdin.isTTY ? completer : undefined });
const prompt = () => {
  rl.setPrompt(color('dim', `entwine[${defaultTargets.length > 1 ? 'both' : defaultTargets[0]}]> `, process.stdout.isTTY));
  rl.prompt();
};
rl.on('SIGINT', () => {
  if (orch.busy) { orch.abort(); return; }
  rl.close();
});
// Drain queued input before exiting (matters for piped scripts: stdin EOF arrives immediately).
rl.on('close', () => {
  queue.finally(() => {
    process.stdout.write(`\n${color('dim', `${budget.summary()}\ntranscript: ${transcript.file}`, process.stdout.isTTY)}\n`);
    process.exit(0);
  });
});

process.stdout.write(color('dim', `entwine · claude ⇄ grok · /help for commands · log: ${transcript.file}\n`, process.stdout.isTTY));
prompt();

rl.on('line', (line) => {
  // /lane acts immediately; everything else waits for the running turn.
  const a = parseInput(line);
  if (a.kind === 'command' && a.name === 'lane') {
    if (!orch.swapLane(AGENTS.includes(a.args[0]) ? a.args[0] : null)) process.stdout.write(orch.busy ? 'every lane is already visible (side-by-side panes)\n' : 'nothing to switch to\n');
    return;
  }
  queue = queue.then(() => handle(line)).catch((e) => process.stderr.write(color('red', `${e.message}\n`, process.stderr.isTTY))).then(() => { if (!rl.closed) prompt(); });
});

async function handle(line) {
  const a = parseInput(line, defaultTargets);
  if (a.kind === 'noop') return;
  if (a.kind === 'say') {
    if (!a.text) return;
    return orch.say(a.text, a.targets);
  }
  switch (a.name) {
    case 'help': process.stdout.write(HELP); return;
    case 'quit': case 'exit': rl.close(); return;
    case 'target': defaultTargets = parseInput(`@${a.args[0] || 'both'} x`).targets; return;
    case 'review': case 'critique': {
      const who = a.args[0] && AGENTS.includes(a.args[0]) ? a.args[0] : otherOf(transcript.events.findLast((e) => AGENTS.includes(e.author))?.author || 'grok');
      return orch.critique(who);
    }
    case 'collab': case 'debate': {
      const n = Number(a.args[0]);
      const rounds = Number.isInteger(n) && n > 0 ? n : 2;
      const topic = Number.isInteger(n) && n > 0 ? a.args.slice(1).join(' ') : a.raw;
      if (!topic) { process.stdout.write('usage: /collab [N] <topic>\n'); return; }
      return orch.collab(topic, rounds);
    }
    case 'synth': return a.args[0] === 'judge' ? orch.judge() : orch.jointSynthesis();
    case 'budget': {
      const v = Number(a.args[0]);
      if (a.args[0] && Number.isFinite(v) && v > 0) budget.maxUsd = v;
      process.stdout.write(budget.summary() + '\n');
      return;
    }
    case 'model': {
      const [lane, id] = a.args;
      if (!AGENTS.includes(lane) || !id) { process.stdout.write('usage: /model <claude|grok> <model-id>\n'); return; }
      providers[lane].model = id;
      process.stdout.write(`${lane} model → ${id}\n`);
      return;
    }
    case 'export': {
      if (a.args[0] === 'obsidian') { obsidianExport(); return; }
      const f = a.args[0] || 'entwine-transcript.md';
      fs.writeFileSync(f, transcript.toMarkdown());
      process.stdout.write(`wrote ${f}\n`);
      return;
    }
    case 'trim': {
      const n = await orch.trim({ summarize: !a.args.includes('--no-summary') });
      const over = transcript.contextChars() > orch.maxContextChars;
      if (n && over) process.stdout.write(color('red', `still over the limit: the newest turn alone is too large to keep. /export and start a fresh session, or raise ENTWINE_MAX_CONTEXT_CHARS.\n`, process.stdout.isTTY));
      process.stdout.write(n ? `trimmed ${n.meta.droppedTurns} turn(s), ${n.meta.droppedChars.toLocaleString()} chars${n.meta.summaryBy ? `, summary by ${n.meta.summaryBy}` : ''}; context now ${transcript.contextChars().toLocaleString()} / ${orch.maxContextChars.toLocaleString()} chars\n` : 'nothing to trim\n');
      return;
    }
    case 'doctor': runDoctor({ grokModel: providers.grok.model, claude: providers.claude.launch ?? undefined, grok: providers.grok.signIn ?? null }); return;
    case 'history': process.stdout.write(transcript.toMarkdown() + '\n'); return;
    default: process.stdout.write(`unknown command /${a.name} (try /help)\n`);
  }
}
