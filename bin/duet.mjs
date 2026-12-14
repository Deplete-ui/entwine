#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { Transcript, AGENTS } from '../src/transcript.mjs';
import { parseInput, otherOf } from '../src/router.mjs';
import { Orchestrator } from '../src/orchestrator.mjs';
import { ClaudeCodeProvider } from '../src/providers/claude-code.mjs';
import { XaiProvider } from '../src/providers/xai.mjs';
import { MockProvider } from '../src/providers/mock.mjs';
import { color } from '../src/render.mjs';

const HELP = `
duet — Claude and Grok in one terminal

  <message>              send to the default target (both, unless changed)
  @claude <message>      send to Claude only
  @grok <message>        send to Grok only
  @both <message>        send to both in parallel (independent answers)

  /debate [N] <topic>    N alternating rounds (default 2), then a synthesis
  /critique <claude|grok>  that model critiques the other's latest answer
  /synth [claude|grok]   consolidate the discussion into one final answer
  /target <claude|grok|both>  change the default target
  /model <claude|grok> <id>   switch model for a lane
  /export <file.md>      write the transcript as Markdown
  /history               print the transcript
  /help, /quit           (Ctrl-C cancels a running turn; at the prompt it exits)

  One-shot:  duet "question"            (asks both, prints, exits)
             duet --debate 2 "topic"    (runs a debate non-interactively)
  Resume:    duet --resume <session.jsonl>
`;

function parseArgv(argv) {
  const o = { positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--resume') o.resume = argv[++i];
    else if (a === '--debate') o.debate = Number(argv[++i]);
    else if (a === '--to') o.to = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '-h' || a === '--help') o.help = true;
    else o.positional.push(a);
  }
  return o;
}

const argv = parseArgv(process.argv.slice(2));
if (argv.help) { process.stdout.write(HELP); process.exit(0); }

const providers = process.env.DUET_MOCK
  ? { claude: new MockProvider('claude'), grok: new MockProvider('grok') }
  : { claude: new ClaudeCodeProvider(), grok: new XaiProvider() };

const transcript = argv.resume ? Transcript.open(argv.resume) : new Transcript({ file: argv.out || Transcript.defaultFile() });
const orch = new Orchestrator({ providers, transcript });
let defaultTargets = argv.to ? parseInput(`@${argv.to} x`).targets : [...AGENTS];

for (const a of AGENTS) {
  const problem = providers[a].check();
  if (problem) process.stderr.write(color('red', `warning: ${a} lane unavailable: ${problem}\n`, process.stderr.isTTY));
}

// ---- one-shot mode -------------------------------------------------------
if (argv.positional.length) {
  const text = argv.positional.join(' ');
  process.on('SIGINT', () => (orch.busy ? orch.abort() : process.exit(130)));
  if (argv.debate) await orch.debate(text, argv.debate);
  else {
    const a = parseInput(text, defaultTargets);
    await orch.say(a.text, a.targets);
  }
  process.stderr.write(color('dim', `\ntranscript: ${transcript.file}\n`, process.stderr.isTTY));
  process.exit(0);
}

// ---- interactive REPL ----------------------------------------------------
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
const prompt = () => {
  rl.setPrompt(color('dim', `duet[${defaultTargets.length > 1 ? 'both' : defaultTargets[0]}]> `, process.stdout.isTTY));
  rl.prompt();
};
rl.on('SIGINT', () => {
  if (orch.busy) { orch.abort(); return; }
  rl.close();
});
rl.on('close', () => {
  process.stdout.write(`\n${color('dim', `transcript: ${transcript.file}`, process.stdout.isTTY)}\n`);
  process.exit(0);
});

process.stdout.write(color('dim', `duet · claude ⇄ grok · /help for commands · log: ${transcript.file}\n`, process.stdout.isTTY));
prompt();

// Serialize input: a line typed while a turn runs waits its turn instead of racing it.
let queue = Promise.resolve();
rl.on('line', (line) => {
  queue = queue.then(() => handle(line)).catch((e) => process.stderr.write(`${e.message}\n`)).then(prompt);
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
    case 'critique': {
      const who = a.args[0] && AGENTS.includes(a.args[0]) ? a.args[0] : otherOf(transcript.events.findLast((e) => AGENTS.includes(e.author))?.author || 'grok');
      return orch.critique(who);
    }
    case 'debate': {
      const n = Number(a.args[0]);
      const rounds = Number.isInteger(n) && n > 0 ? n : 2;
      const topic = Number.isInteger(n) && n > 0 ? a.args.slice(1).join(' ') : a.raw;
      if (!topic) { process.stdout.write('usage: /debate [N] <topic>\n'); return; }
      return orch.debate(topic, rounds);
    }
    case 'synth': return orch.synthesize(AGENTS.includes(a.args[0]) ? a.args[0] : 'claude');
    case 'model': {
      const [lane, id] = a.args;
      if (!AGENTS.includes(lane) || !id) { process.stdout.write('usage: /model <claude|grok> <model-id>\n'); return; }
      providers[lane].model = id;
      process.stdout.write(`${lane} model → ${id}\n`);
      return;
    }
    case 'export': {
      const f = a.args[0] || 'duet-transcript.md';
      fs.writeFileSync(f, transcript.toMarkdown());
      process.stdout.write(`wrote ${f}\n`);
      return;
    }
    case 'history': process.stdout.write(transcript.toMarkdown() + '\n'); return;
    default: process.stdout.write(`unknown command /${a.name} (try /help)\n`);
  }
}
