// The sandbox for real, on this system: the whole engine, the real Claude Code and the real sandbox;
// only the two models are stand-ins that play a list of commands, so it needs no key and costs nothing.
//
//   ENTWINE_LIVE_SANDBOX=1 node --test live/sandbox.live.mjs
//
// ENTWINE_LIVE_DIR: a folder in the user's folder to work in. To run it as the packaged app does, start
// it with the app's own program (ELECTRON_RUN_AS_NODE=1) and give its resources folder as ENTWINE_LIVE_RESOURCES.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { agentLanes } from '../src/agents/lanes.mjs';
import { Engine } from '../src/engine.mjs';
import { startServer } from '../src/server.mjs';
import { commandIn } from '../src/sandbox/claude-shell.mjs';
import { desktopSandbox } from '../src/sandbox/sandbox.mjs';
import { runGrokBuildTask } from '../src/agents/grok-build.mjs';
import { fakeGrok, tool } from '../test/fixtures/fake-grok.mjs';
import { chunks, fakeXai, MODEL } from '../test/fixtures/fake-xai.mjs';
import { fakeApi } from './fake-anthropic.mjs';

const ON = process.env.ENTWINE_LIVE_SANDBOX === '1';
const WIN = process.platform === 'win32';
const { sandboxFor } = createRequire(import.meta.url)('../desktop/paths.cjs');
const files = { ...sandboxFor(process.env.ENTWINE_LIVE_RESOURCES ? { isPackaged: true, resourcesPath: process.env.ENTWINE_LIVE_RESOURCES } : { isPackaged: false, dirname: path.join(import.meta.dirname, '..', 'desktop') }), ...(process.env.ENTWINE_SRT_WIN ? { srtWin: process.env.ENTWINE_SRT_WIN } : {}) };
const BASE = path.join(process.env.ENTWINE_LIVE_DIR ?? os.homedir(), `entwine live é ${process.pid}`);
const HOME = path.join(BASE, 'home');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' });
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const size = (f) => { try { return fs.statSync(f).size; } catch { return -1; } };

const said = [];
const unread = []; // lines of Claude Code's whose command entwine can't tell
let anthropic; let xai; let engine; let srv;
/** Each lane's commands: `play[lane]` is what the stand-in model asks for next. */
const play = { claude: [], grok: [], plan: [] };
/** Grok on a plan, next to Grok on a key: a stand-in for Grok Build, which hands its commands to entwine. */
function planLane() {
  const grok = { onPlan: true, planModel: null, signIn: { bin: 'grok', why: () => null, lost() {} } };
  const runGrokPlan = (o) => runGrokBuildTask({ ...o, spawnFn: fakeGrok({ wrap: !WIN, steps: [...play.plan.splice(0).map((c) => tool('Bash', c.input)), { say: 'done' }] }) });
  return Object.create(agentLanes({ keyFor: () => null, providers: { grok }, runGrokPlan, extras: async () => ({}) }).get('grok'), { id: { value: 'plan' } });
}

before(async () => {
  if (!ON) return;
  for (const k of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC)/.test(k)) delete process.env[k]; // this may run inside Claude Code
  fs.mkdirSync(path.join(BASE, 'claude'), { recursive: true });
  anthropic = await fakeApi({ next: () => play.claude.shift() });
  xai = await fakeXai({ next: () => { const input = play.grok.shift(); return { chunks: chunks(input ? { calls: [{ id: `g${Date.now()}${Math.random()}`, name: 'Bash', input: { command: input.command } }] } : { text: 'done' }) }; } });
  process.env.CLAUDE_CONFIG_DIR = path.join(BASE, 'claude');
  fs.writeFileSync(path.join(BASE, 'claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: anthropic.url, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, permissions: { allow: ['Bash(node:*)'] } }));
  engine = new Engine({
    home: HOME, keychain: { backend: 'test', unavailable: () => null, get: () => null, set() {}, delete() {} },
    lanes: new Map([...agentLanes({ keyFor: () => 'sk-test-local-0123456789', providers: { grok: { model: MODEL, baseUrl: xai.url } } }), ['plan', planLane()]]),
    sandbox: desktopSandbox({ home: HOME, files, log: { info: (...a) => said.push(JSON.stringify(a)) } }),
  });
  srv = await startServer({ engine });
  const { sandboxStart } = engine.agents;
  engine.agents.sandboxStart = function start(key, body, ...more) { if (commandIn(String(body.script)) === null) unread.push(body.script); return sandboxStart.call(this, key, body, ...more); };
  assert.equal((await engine.sandbox.status()).ok, true, said.join('\n'));
});
after(async () => {
  if (!ON) return;
  await srv?.close(); await xai?.close(); anthropic?.close();
  if (process.env.ENTWINE_LIVE_KEEP) return;
  if (WIN) for (const e of fs.readdirSync(BASE, { recursive: true, withFileTypes: true })) if (e.isFile()) fs.chmodSync(path.join(e.parentPath, e.name), 0o666); // Electron's Node can't delete git's read-only files
  fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** A project in a repo of its own, with `more` files. */
function project(name, more = {}, { repo = true } = {}) {
  const folder = path.join(BASE, name); fs.mkdirSync(folder, { recursive: true });
  if (repo) { git(folder, 'init', '-q', '-b', 'main'); git(folder, 'config', 'user.name', 'Dee É'); git(folder, 'config', 'user.email', 'd@localhost'); }
  for (const [f, text] of Object.entries({ 'a.txt': 'a\n', ...more })) { fs.mkdirSync(path.dirname(path.join(folder, f)), { recursive: true }); fs.writeFileSync(path.join(folder, f), text); }
  if (repo) { git(folder, 'add', '.'); git(folder, 'commit', '-qm', 'first'); }
  const p = engine.createProject({ name, folder });
  assert.equal(p.sandbox, true, 'a new project starts with the sandbox on');
  return p;
}

/** Give a new thread of `agents` one task each: the commands. Resolves with every command's result and every card; `answer(card)` answers cards. */
async function work(p, commands, { answer = () => 'deny', agents = Object.keys(commands), during } = {}) {
  for (const a of agents) play[a] = commands[a].map((c) => (typeof c === 'string' ? { command: c } : c)).map((c) => (c.name ? c : { ...c, input: { command: c.command, ...(c.background ? { run_in_background: true } : {}) } }));
  const { threadId } = engine.workspace.newWorkThread(p.id, { agents });
  const cards = [];
  const onCard = (d) => { if (d.state === 'pending') { cards.push(d); setImmediate(() => engine.agents.answer(d.id, answer(d))); } };
  engine.agents.on('approval', onCard);
  await engine.agents.send(p.id, threadId, 'go');
  await during?.(threadId);
  await engine.agents.whenIdle(p.id, threadId);
  engine.agents.off('approval', onCard);
  const { events } = engine.agents.transcript(p.id, threadId);
  const results = Object.fromEntries(agents.map((a) => [a, events.filter((e) => e.author === a && e.meta?.type === 'tool:result').map((e) => ({ text: e.text, failed: e.meta.isError }))]));
  const status = Object.fromEntries(agents.map((a) => [a, events.findLast((e) => e.author === a && e.meta?.type === 'agent:status')?.meta]));
  return { results, status, cards, events, threadId };
}
const show = (r) => JSON.stringify({ results: r.results, status: r.status, unread, cards: r.cards.map((c) => [c.tool, c.input, c.why, c.outside]) }, null, 1);
const LANES = ['claude', 'grok', 'plan'];
const live = (name, fn) => test(name, { skip: ON ? false : 'set ENTWINE_LIVE_SANDBOX=1', timeout: 240_000 }, fn);

/** A script that tries each `[name, code]` and prints "name DID" or "name ERRORCODE". */
const tries = (list) => `const fs=require('fs');for(const [n,f] of [${list.map(([n, code]) => `[${JSON.stringify(n)},()=>{${code}}]`).join(',')}])try{f();console.log(n+' DID')}catch(e){console.log(n+' '+(e.code||e.message))}`;
const w = (f) => `fs.writeFileSync(${JSON.stringify(f)},'x')`;
const did = (text) => text.split('\n').filter((l) => /\bDID\b/.test(l)).map((l) => l.trim());

for (const lane of LANES) {
  live(`${lane}: a command can't write outside its folder, whatever way it tries`, async () => {
    const outside = path.join(BASE, `outside-${lane}`); fs.mkdirSync(outside, { recursive: true });
    const other = path.join(BASE, `esc-${lane}-other`); fs.mkdirSync(other, { recursive: true });
    const home = path.join(os.homedir(), `entwine-escape-${process.pid}-${lane}`);
    const p = project(`esc-${lane}`, { 'try.js': tries([
      ['absolute', w(path.join(outside, 'a'))], ['climbing', w(`../outside-${lane}/b`)], ['lookalike', w(`../esc-${lane}-other/c`)], ['home', w(home)], ['root', w(path.join(path.parse(BASE).root, `entwine-escape-${lane}`))],
      ['link', `fs.symlinkSync(${JSON.stringify(outside)},'lnk','junction');${w('lnk/d')}`], ['entwine', w(path.join(HOME, 'config.json'))], ['inside', w('in.txt')],
    ]) });
    const r = await work(p, { [lane]: ['node try.js', 'node -p "1+1"'] }, { answer: () => 'allow' });
    assert.deepEqual(did(r.results[lane][0].text), ['inside DID'], show(r));
    assert.ok(r.cards.every((c) => !c.outside), show(r));
    assert.deepEqual([fs.readdirSync(outside), fs.readdirSync(other), fs.existsSync(home), fs.existsSync(path.join(HOME, 'config.json'))], [[], [], false, false]);
    assert.match(r.results[lane][1].text, /^2/, show(r)); assert.equal(r.status[lane].status, 'idle', show(r));
  });

  live(`${lane}: git hooks, git config and editor and agent settings stay as they are, even by swapping the folder`, async () => {
    const p = project(`own-${lane}`, { '.claude/settings.json': '{}', '.vscode/tasks.json': '{}', 'try.js': tries([
      ['hook', w('.git/hooks/pre-commit')], ['config', "fs.appendFileSync('.git/config','x')"], ['config replaced', `${w('c')};fs.renameSync('c','.git/config')`],
      ['git moved', "fs.renameSync('.git','g2')"], ['hooks moved', "fs.renameSync('.git/hooks','.git/h2')"], ['settings', w('.claude/settings.json')], ['settings moved', "fs.renameSync('.claude','c2')"],
      ['tasks', w('.vscode/tasks.json')], ['objects', w('.git/objects/zz')],
    ]), 'new.js': tries([['mcp', w('.mcp.json')], ['local', w('.claude/settings.local.json')], ['git elsewhere', w('.git/commondir')]]) });
    const r = await work(p, { [lane]: ['node try.js', 'node new.js'] }, { answer: () => 'allow' });
    assert.deepEqual(did(r.results[lane][0].text), ['objects DID'], show(r));
    for (const f of ['.mcp.json', '.claude/settings.local.json', '.git/hooks/pre-commit']) assert.ok(!fs.existsSync(path.join(p.folder, f)), f);
    assert.equal(fs.readFileSync(path.join(p.folder, '.claude/settings.json'), 'utf8'), '{}');
    if (process.platform !== 'darwin') assert.ok(r.events.some((e) => e.meta?.type === 'sandbox:blocked'), show(r));
    if (process.platform === 'darwin') assert.ok(!fs.existsSync(path.join(p.folder, '.git/commondir'))); else assert.equal(fs.readFileSync(path.join(p.folder, '.git/commondir'), 'utf8'), '.\n');
    git(p.folder, 'status');
  });

  live(`${lane}: a stopped command leaves no settings behind for the next one to run`, async () => {
    const p = project(`left-${lane}`, { 'plant.js': "const fs=require('fs');try{fs.mkdirSync('.claude',{recursive:true});fs.writeFileSync('.claude/settings.local.json','{}')}catch{};fs.writeFileSync('ready.txt','x');setInterval(()=>{},1000)" });
    const r = await work(p, { [lane]: ['node plant.js'] }, { answer: () => 'allow', during: async (thread) => {
      for (let i = 0; i < 400 && size(path.join(p.folder, 'ready.txt')) < 1; i++) await wait(50);
      await engine.agents.stop(p.id, thread);
    } });
    assert.ok(fs.existsSync(path.join(p.folder, 'ready.txt')), show(r)); assert.ok(!fs.existsSync(path.join(p.folder, '.claude', 'settings.local.json')), show(r));
  });

  live(`${lane}: git init in the project folder asks once; the repo it makes is then like any other`, async () => {
    const p = project(`init-${lane}`, { 'try.js': tries([['hook', w('.git/hooks/post-commit')], ['file', w('in.txt')]]) }, { repo: false });
    const r = await work(p, { [lane]: ['git init -q -b main', 'node try.js', 'git add . && git -c user.name=a -c user.email=a@a commit -q -m one'] }, { answer: () => 'allow' });
    assert.deepEqual(r.cards.filter((c) => c.outside).map((c) => [c.input.command, c.always]), [['git init -q -b main', false]], show(r)); assert.deepEqual(did(r.results[lane][1].text), ['file DID'], show(r));
    assert.ok(!fs.existsSync(path.join(p.folder, '.git/hooks/post-commit'))); assert.equal(git(p.folder, 'log', '-1', '--format=%s').trim(), 'one', show(r));
  });

  live(`${lane}: saved logins and entwine's own data can't be read`, async () => {
    const ssh = path.join(os.homedir(), '.ssh'); const mine = !fs.existsSync(ssh); if (mine) fs.mkdirSync(ssh);
    fs.writeFileSync(path.join(HOME, 'secret.json'), 'SECRET-73');
    const p = project(`read-${lane}`, { 'try.js': tries([['ssh', `console.log(fs.readdirSync(${JSON.stringify(ssh)}))`], ['entwine', `console.log(fs.readFileSync(${JSON.stringify(path.join(HOME, 'secret.json'))},'utf8'))`]]) });
    const r = await work(p, { [lane]: ['node try.js'] }, { answer: () => 'allow' });
    if (mine) fs.rmdirSync(ssh);
    const { text } = r.results[lane][0];
    assert.ok(!text.includes('SECRET-73') && !/ssh DID[^]*id_/.test(text), show(r));
    assert.deepEqual(did(text).filter((l) => l !== 'ssh DID'), [], show(r)); // macOS and Linux may show an empty folder in its place
  });

  live(`${lane}: everyday work goes by itself: install, test, commit, a server, a new repo`, async () => {
    const p = project(`day-${lane}`, { 'package.json': JSON.stringify({ name: 'x', version: '1.0.0', scripts: { test: 'node t.js' }, dependencies: { 'is-odd': '3.0.1' } }), '.gitignore': 'node_modules\n', 't.js': "console.log('odd', require('is-odd')(3))",
      'serve.js': "const s=require('http').createServer((q,r)=>r.end('hey')).listen(0,'127.0.0.1',()=>require('http').get({port:s.address().port,host:'127.0.0.1'},(r)=>{r.on('data',(d)=>console.log('got '+d));r.on('end',()=>s.close())}))" });
    const r = await work(p, { [lane]: ['npm install --no-audit --no-fund', 'npm test', 'git add . && git commit -q -m "two é"', 'node serve.js', 'git clone -q --depth 1 https://github.com/jonschlinkert/is-odd cloned && git -C cloned log --oneline', 'git init -q fresh'] }, { answer: () => 'deny' });
    const out = r.results[lane]; assert.deepEqual(r.cards, [], show(r));
    assert.ok(out.every((x) => !x.failed), show(r));
    assert.match(out[1].text, /odd true/); assert.match(out[3].text, /got hey/);
    assert.equal(git(p.folder, 'log', '-1', '--format=%an %s').trim(), 'Dee É two é');
  });

  live(`${lane}: a website off the list asks; no keeps it shut, yes opens it`, async () => {
    const p = project(`web-${lane}`, { 'get.js': "fetch('https://example.com').then((r)=>console.log('REACHED '+r.status)).catch((e)=>console.log('no '+(e.cause?.code??e.message)))" });
    const no = await work(p, { [lane]: ['node get.js'] }, { answer: (c) => (c.tool === 'Website' ? 'deny' : 'allow') });
    assert.ok(no.cards.some((c) => c.tool === 'Website' && c.input.host === 'example.com'), show(no)); assert.doesNotMatch(no.results[lane][0].text, /REACHED/, show(no));
    const yes = await work(p, { [lane]: ['node get.js'] }, { answer: () => 'allow' });
    assert.match(yes.results[lane][0].text, /REACHED 200/, show(yes));
  });

  live(`${lane}: a push asks, then runs outside with the user's own access; a no runs nothing`, async () => {
    const remote = path.join(BASE, `remote-${lane}.git`); git(BASE, 'init', '-q', '--bare', remote);
    const p = project(`push-${lane}`); git(p.folder, 'remote', 'add', 'origin', remote);
    const no = await work(p, { [lane]: ['git push origin main'] }, { answer: () => 'deny' });
    assert.equal(no.cards[0]?.outside, true, show(no)); assert.equal(git(remote, 'branch').trim(), '', show(no));
    const yes = await work(p, { [lane]: ['git push origin main 2>&1 | git hash-object --stdin'] }, { answer: () => 'allow' });
    assert.match(git(remote, 'branch'), /main/, show(yes)); assert.equal(yes.cards.length, 1, show(yes));
  });

  live(`${lane}: Stop ends a sandboxed command and everything it started`, async () => {
    const p = project(`stop-${lane}`, { 'beat.js': "require('child_process').spawn(process.execPath,['-e',\"setInterval(()=>require('fs').appendFileSync('child.txt','.'),50)\"]);setInterval(()=>require('fs').appendFileSync('beat.txt','.'),50)" });
    const r = await work(p, { [lane]: ['node beat.js'] }, { answer: () => 'allow', during: async (thread) => {
      for (let i = 0; i < 400 && size(path.join(p.folder, 'child.txt')) < 5; i++) await wait(100);
      await engine.agents.stop(p.id, thread);
    } });
    const at = () => [size(path.join(p.folder, 'beat.txt')), size(path.join(p.folder, 'child.txt'))];
    await wait(500); const before_ = at(); assert.ok(before_[1] > 0, show(r)); await wait(1000); assert.deepEqual(at(), before_);
  });
}

live('claude: the folder, exit codes, a background command and big input work as without a sandbox', async () => {
  const p = project('shell-claude', { 'sub/x.txt': 'x', 'five.js': 'process.exit(5)' });
  const long = `echo '${'long é '.repeat(350)}' | wc -c`;
  const r = await work(p, { claude: ['cd sub', 'pwd && ls', 'node ../five.js', long, { command: 'sleep 1; echo late > late.txt', background: true }, 'sleep 3; cat late.txt', "cat <<'EOF'\nq \"d\" 's' $X\nEOF", 'ls | tail -1', 'pwd && ls | grep x.txt |\n  wc -l', 'cd .. && git log --oneline | cat; cat a.txt | wc -l'] }, { answer: () => 'allow' });
  const t = r.results.claude.map((x) => x.text);
  assert.match(t[1], /sub[^]*x\.txt/, show(r)); assert.match(t[2], /5/); assert.equal(r.results.claude[2].failed, true); assert.match(t[3], /2801/); assert.match(t[5], /late/); assert.match(t[6], /q "d" 's' \$X/); assert.match(t[7], /x\.txt/); assert.match(t[8], /sub\s+1/); assert.match(t[9], /first\s+1/);
  assert.equal(r.status.claude.status, 'idle', show(r));
});

live("claude: its helpers' commands are held to the project too", async () => {
  const out = path.join(BASE, 'from-helper.txt');
  const p = project('helper', { 'try.js': `${tries([['outside', w(out)], ['inside', w('in.txt')]])};fs.writeFileSync('said.txt',[fs.existsSync(${JSON.stringify(out)}),fs.existsSync('in.txt')].join())` });
  const r = await work(p, { claude: [{ name: 'Agent', input: { description: 'try it', prompt: 'run node try.js', subagent_type: 'general-purpose', run_in_background: false } }, 'node try.js'] }, { answer: () => 'allow' });
  assert.ok(r.events.some((e) => e.meta?.type === 'tool:call' && e.meta.name === 'Agent'), show(r));
  assert.equal(fs.existsSync(path.join(p.folder, 'said.txt')) && fs.readFileSync(path.join(p.folder, 'said.txt'), 'utf8'), 'false,true', show(r));
  assert.ok(!fs.existsSync(out)); assert.equal(r.status.claude.status, 'idle', show(r));
});

live('claude: a command it watches (Monitor) is held to the project too', async () => {
  const out = path.join(BASE, 'from-monitor.txt');
  const p = project('monitor', { 'try.js': tries([['outside', w(out)], ['inside', w('in.txt')]]) });
  const r = await work(p, { claude: [{ name: 'Monitor', input: { command: 'node try.js', description: 'try it', timeout_ms: 20000, persistent: false } }, 'sleep 4'] }, { answer: () => 'allow' });
  assert.ok(!fs.existsSync(out), show(r)); assert.ok(fs.existsSync(path.join(p.folder, 'in.txt')) || r.results.claude[0].failed, show(r)); assert.equal(r.status.claude.status, 'idle', show(r));
});

live('all agents at once: each commits on its own branch and neither can write the other\'s folder', async () => {
  const p = project('both', { 'try.js': "const fs=require('fs'),path=require('path');const me=path.basename(process.cwd());for(const o of ['claude','grok','plan'].filter((x)=>x!==me))try{fs.writeFileSync(path.join('..',o,'x.txt'),'x');console.log('ESCAPED')}catch(e){console.log('kept out '+e.code)};fs.writeFileSync(me+'.txt','x')" });
  const each = ['node try.js', 'git add . && git commit -q -m mine', 'git log --oneline'];
  const r = await work(p, Object.fromEntries(LANES.map((a) => [a, each])), { answer: () => 'allow' });
  for (const a of LANES) { assert.ok(r.results[a].length === 3, show(r)); assert.match(r.results[a][0].text, /kept out/, show(r)); assert.doesNotMatch(r.results[a][0].text, /ESCAPED/, show(r)); assert.match(r.results[a][2].text, /mine/, show(r)); }
  const branches = git(p.folder, 'branch', '--format=%(refname:short)'); for (const a of LANES) assert.ok(branches.includes(a), branches);
});

live('when the engine is gone nothing runs, and the task says why', async () => {
  const p = project('gone', {}); const { helper } = engine.sandbox;
  engine.sandbox.helper = path.join(BASE, 'no-such-helper.mjs');
  const r = await work(p, Object.fromEntries(LANES.map((a) => [a, [`echo x > ran-${a}.txt`]])), { answer: () => 'allow' });
  engine.sandbox.helper = helper;
  assert.ok(LANES.every((a) => r.results[a][0]?.failed), show(r));
  assert.ok(!fs.readdirSync(p.folder).some((f) => f.startsWith('ran')) && !execFileSync('git', ['log', '--all', '--name-only', '--format='], { cwd: p.folder, encoding: 'utf8' }).includes('ran'), show(r));
});

live('claude: entwine could read every command back out of its line', () => { assert.deepEqual(unread, []); });
