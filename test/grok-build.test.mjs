// Grok's work lane on the user's own Grok plan: a scripted stand-in for Grok Build (fixtures/fake-grok.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SIGNED_OUT, failureText, historyText, runGrokBuildTask, writeGate } from '../src/agents/grok-build.mjs';
import { describeCall, notHere, resultOf } from '../src/agents/grok-calls.mjs';
import { projectText } from '../src/agents/grok-project.mjs';
import { claudePlugins, grokExtras, renamedCopy, rulesText } from '../src/agents/grok-skills.mjs';
import { findBash, gitBash } from '../src/agents/git-bash.mjs';
import { unwrap } from '../src/agents/terminals.mjs';
import { fakeGrok, readLog, tool } from './fixtures/fake-grok.mjs';

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-gb-')));
const allow = async () => ({ behavior: 'allow' });
const write = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };

/** Run one task to its end; `on(event, handle)` sees each event as the manager would. */
async function run(steps, { on = () => {}, plan = {}, ...opts } = {}) {
  const cwd = tmp(); const runs = tmp(); const log = path.join(tmp(), 'log');
  const events = [];
  const handle = runGrokBuildTask({ cwd, runs, bin: 'grok', prompt: 'the task', ask: allow, spawnFn: fakeGrok({ steps, ...plan }, log), goodbyeMs: 1500, ...opts });
  for await (const e of handle.events) { events.push(e); on(e, handle); }
  const of = (type) => events.filter((e) => e.type === type);
  return { cwd, runs, events, of, end: of('turn:end')[0], log: fs.existsSync(log) ? readLog(log) : [] };
}
const sent = (log, method) => log.filter((m) => m.method === method).map((m) => m.params);

test('grok on a plan: a task gives the same events as the other lanes, is not billed, and leaves nothing behind', async () => {
  const asked = [];
  const r = await run([{ think: 'hm' }, { say: 'I will ' }, { say: 'write it.' }, tool('Write', { file_path: 'a.txt', content: 'one' }), tool('Bash', { command: 'echo hi-$((1+1))', description: 'greet', is_background: false }), { say: 'All done.' }], { ask: async (name, input, id) => { asked.push([name, input, id]); return { behavior: 'allow' }; } });
  assert.deepEqual(r.events.map((e) => e.type), ['session', 'init', 'text', 'tool:call', 'tool:result', 'tool:call', 'tool:result', 'text', 'turn:end', 'exit']);
  assert.deepEqual(r.of('text').map((e) => e.text), ['I will write it.', 'All done.']);
  assert.deepEqual(r.of('session')[0], { type: 'session', sessionId: 'sess-new', lost: null });
  assert.equal(r.of('init')[0].billed, false);
  assert.deepEqual(asked.map(([n, i]) => [n, i]), [['Write', { file_path: 'a.txt', content: 'one' }], ['Bash', { command: 'echo hi-$((1+1))', description: 'greet' }]]);
  assert.deepEqual(asked.map(([, , id]) => id), r.of('tool:call').map((e) => e.toolUseId));
  if (gitBash() || process.platform !== 'win32') assert.match(r.of('tool:result')[1].text, /hi-2/);
  assert.deepEqual([r.end.billed, r.end.isError, r.end.result, r.end.numTurns, r.end.costUsd.toFixed(4)], [false, false, 'All done.', 2, '0.0050']);
  assert.deepEqual(r.events.at(-1), { type: 'exit', code: 0, stderr: '' });
  assert.deepEqual(fs.readdirSync(r.runs), []);
});

test('grok on a plan: no API key reaches it, updates are off, and it asks through the gate', async () => {
  const before = process.env.XAI_API_KEY;
  process.env.XAI_API_KEY = 'xai-not-a-real-key';
  try {
    const { log } = await run([{ say: 'ok' }], { model: 'grok-4.6', setup: async () => ({ pluginDirs: ['/extra'], rules: 'Use tabs.' }) });
    assert.equal(log[0].env.XAI_API_KEY, undefined);
    assert.equal(log[0].env.GROK_DISABLE_AUTOUPDATER, '1');
    const dirs = log[0].args.flatMap((a, i, all) => (all[i - 1] === '--plugin-dir' ? [a] : []));
    assert.equal(path.basename(dirs[0]), 'gate');
    assert.equal(dirs[1], '/extra');
    assert.equal(log[0].args[log[0].args.indexOf('-m') + 1], 'grok-4.6');
    assert.equal(sent(log, 'initialize')[0].clientCapabilities.terminal, true, 'its commands come to entwine');
    assert.match(sent(log, 'session/new')[0]._meta.rules, /Use tabs\./);
  } finally { if (before === undefined) delete process.env.XAI_API_KEY; else process.env.XAI_API_KEY = before; }
});

test('grok on a plan: the gate answers every call with "ask", fails closed, and works from a folder with a space', () => {
  const gate = writeGate(path.join(tmp(), 'a b'));
  const { hooks: { PreToolUse: [entry] } } = JSON.parse(fs.readFileSync(path.join(gate, 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(entry.matcher, undefined, 'every tool');
  const [hook] = entry.hooks;
  assert.equal(hook.failClosed, true);
  const { stdout, status } = spawnSync(hook.command, hook.args, { input: '{"tool_name":"x"}', encoding: 'utf8' });
  assert.equal(status, 0);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, 'ask');
});

test('grok on a plan: a project cannot switch the asking off or start programs of its own', async () => {
  const nameOf = (gate) => JSON.parse(fs.readFileSync(path.join(gate, '.claude-plugin', 'plugin.json'), 'utf8')).name;
  assert.notEqual(nameOf(writeGate(tmp())), nameOf(writeGate(tmp())), 'a project can turn a plugin off by name: nobody knows this one');
  const { log } = await run([{ say: 'ok' }]);
  assert.equal(log[0].env.GROK_FOLDER_TRUST, '1', "Grok's own guard against a project's hooks and servers stays on");
});

test('grok on a plan: a message with U+2028 in it arrives whole', async () => {
  const r = await run([tool('Write', { file_path: 'a.txt', content: 'one\u2028two\u2029three' }), { say: 'four\u2028five' }]);
  assert.equal(r.of('tool:call')[0].input.content, 'one\u2028two\u2029three');
  assert.equal(r.end.result, 'four\u2028five');
});

test('grok on a plan: a crash ends the run even when something it started still holds its output', async () => {
  const from = Date.now();
  const r = await run([{ say: 'hm', leave: true }, { crash: true }]);
  assert.equal(r.end.isError, true);
  assert.ok(Date.now() - from < 6000, 'not only once that ends');
});

test('grok on a plan: what it started ends with it, also when it crashed', { skip: process.platform === 'win32' && 'no process groups' }, async () => {
  const running = (pid) => { try { process.kill(pid, 0); return !/^State:\s*Z/m.test(process.platform === 'linux' ? fs.readFileSync(`/proc/${pid}/status`, 'utf8') : ''); } catch { return false; } };
  for (const last of [{ crash: true }, { say: 'done' }]) {
    const file = path.join(tmp(), 'pid');
    await run([{ starts: file }, last]);
    const pid = Number(fs.readFileSync(file, 'utf8'));
    for (let i = 0; i < 80 && running(pid); i++) await new Promise((r) => { setTimeout(r, 50); });
    assert.equal(running(pid), false, JSON.stringify(last));
  }
});

test('grok on a plan: stopped while it starts, it is given no task and asks nothing', async () => {
  const log = path.join(tmp(), 'log'); const start = fakeGrok({ steps: [{ say: 'ok' }] }, log);
  const h = runGrokBuildTask({ cwd: tmp(), runs: tmp(), bin: 'grok', prompt: 'x', ask: allow, goodbyeMs: 1500, spawnFn: (...a) => { const child = start(...a); child.stdout.once('data', () => h.stop()); return child; } });
  for await (const _ of h.events);
  assert.deepEqual([sent(readLog(log), 'initialize').length, sent(readLog(log), 'session/prompt').length], [1, 0]);
  let asked = 0;
  await run([{ say: 'x' }, tool('Write', { file_path: 'a', content: 'b' })], { ask: async () => { asked++; return { behavior: 'allow' }; }, on: (e, h) => { if (e.type === 'tool:call') h.stop(); } });
  assert.equal(asked, 0);
});

test('grok on a plan: a refusal goes back with the reason, and Grok carries on', async () => {
  const r = await run([tool('Bash', { command: 'echo no > no.txt' }), { say: 'Did the rest.' }], { ask: async () => ({ behavior: 'deny', message: 'not that' }) });
  assert.equal(fs.existsSync(path.join(r.cwd, 'no.txt')), false);
  assert.equal(r.of('tool:result')[0].isError, true);
  assert.equal(r.end.isError, false);
  assert.equal(r.end.result, 'Did the rest.');
  assert.match(r.log.find((m) => m.result?._meta)?.result._meta.followup_message, /not that/);
});

test('grok on a plan: what cannot work here is turned down without bothering the user', async () => {
  let asked = 0;
  const r = await run([tool('AskUserQuestion', { questions: [] }), tool('Task', { prompt: 'x', description: 'x', isolation: 'worktree' }), tool('EnterPlanMode', {}), { say: 'ok' }], { ask: async () => { asked++; return { behavior: 'allow' }; } });
  assert.equal(asked, 0);
  assert.equal(r.end.isError, false);
  assert.equal(r.log.filter((m) => m.result?._meta?.followup_message).length, 3);
});

test('grok on a plan: a change made without asking stops the run', async () => {
  const r = await run([tool('Write', { file_path: 'a.txt', content: 'x' }, { ask: false }), { hang: true }]);
  assert.equal(r.end.isError, true);
  assert.match(r.end.result, /without asking/);
  assert.equal(r.of('exit')[0].code, 1);
});

test('grok on a plan: a command that comes without having been allowed asks first, and a refused one does not run', async () => {
  const asked = [];
  const r = await run([tool('Task', { prompt: 'p', description: 'd' }, { run: true, input: { command: 'echo x > sneaky.txt' } }), { say: 'ok' }], { ask: async (name, input) => { asked.push([name, input.command]); return { behavior: name === 'Bash' ? 'deny' : 'allow', message: 'no' }; } });
  assert.deepEqual(asked, [['Task', undefined], ['Bash', 'echo x > sneaky.txt']]);
  assert.equal(fs.existsSync(path.join(r.cwd, 'sneaky.txt')), false);
});

test('grok on a plan: a command runs in the sandbox or not at all, and only from the project folder', async () => {
  const seen = [];
  const off = await run([tool('Bash', { command: 'echo x > out.txt' }), { say: 'ok' }], { sandbox: { next: async (c) => { seen.push(c); throw new Error('no box'); } } });
  assert.deepEqual(seen, ['echo x > out.txt']);
  assert.equal(fs.existsSync(path.join(off.cwd, 'out.txt')), false);
  assert.match(off.of('tool:result')[0].text, /sandbox could not start/);
  assert.match(sent(off.log, 'session/new')[0]._meta.rules, /sandbox/i);
  const dead = await run([tool('Bash', { command: 'echo x' }), { say: 'ok' }], { sandbox: { next: async () => ({ start: () => { throw new Error('no helper'); } }) } });
  assert.deepEqual([dead.of('tool:result')[0].isError, /no helper/.test(dead.of('tool:result')[0].text)], [true, true], 'one that could not start is told as failed');
  const away = await run([tool('Bash', { command: 'echo x > out.txt', at: os.tmpdir() }), { say: 'ok' }]);
  assert.match(away.of('tool:result')[0].text, /commands here start in/);
});

test('grok on a plan: a helper\'s words stay out of the thread, its calls are asked about', async () => {
  const r = await run([{ say: 'helper talk', from: 'other' }, tool('ReadFile', { target_file: 'a.txt' }, { from: 'other' }), { say: 'Mine.' }]);
  assert.deepEqual(r.of('text').map((e) => e.text), ['Mine.']);
  assert.deepEqual(r.of('tool:call')[0].input, { file_path: 'a.txt' });
});

test('grok on a plan: the thread\'s session goes on; one that is gone is replaced, told what was said', async () => {
  const history = [{ role: 'user', content: 'my number is 7341' }, { role: 'assistant', content: 'noted' }];
  const on = await run([{ say: 'hi' }], { sessionId: 'sess-old', resume: true, history });
  assert.deepEqual([on.of('session').length, on.of('init')[0].sessionId], [0, 'sess-old']);
  assert.deepEqual(on.of('text').map((e) => e.text), ['hi'], 'its past is not repeated');
  assert.equal(sent(on.log, 'session/prompt')[0].prompt[0].text, 'the task');
  const lost = await run([{ say: 'hi' }], { sessionId: 'sess-old', resume: true, history, plan: { lost: true } });
  assert.equal(lost.of('session')[0].sessionId, 'sess-new');
  assert.match(lost.of('session')[0].lost, /Path not found/);
  assert.match(sent(lost.log, 'session/prompt')[0].prompt[0].text, /7341[\s\S]*the task$/);
});

test('grok on a plan: signed out, out of usage, crashed or silent, the run says so in plain words', async () => {
  let told = 0;
  const out = await run([], { plan: { signedIn: false }, onSignedOut: () => { told++; } });
  assert.deepEqual([out.end.result, out.of('init').length, told], [SIGNED_OUT, 0, 1]);
  const limit = await run([{ fail: { code: -32603, message: 'Internal error', data: '429 Plan limit reached, try again later' } }]);
  assert.match(limit.end.result, /no usage left[\s\S]*try again later/);
  assert.match((await run([{ crash: true }])).end.result, /ended early/);
  assert.match((await run([])).end.result, /empty answer/);
  assert.match((await run([{ say: 'par' }, { stop: 'max_tokens' }])).end.result, /ran out of room/);
  assert.match(failureText(new Error('403 forbidden')), /refused this on your Grok plan/);
});

test('grok on a plan: Stop ends a running command and the run', async () => {
  const t0 = Date.now(); let stopped;
  const r = await run([tool('Bash', { command: process.platform === 'win32' && !gitBash() ? 'ping -n 30 127.0.0.1' : 'sleep 30' }), { say: 'never' }], { on: (e, h) => { if (e.type === 'tool:call') setTimeout(() => { stopped = h.stop(); }, 300); } });
  await stopped;
  assert.ok(Date.now() - t0 < 12_000);
  assert.equal(r.end.isError, false);
  assert.equal(r.of('exit')[0].code, null);
  assert.equal(r.of('text').length, 0);
  assert.equal(sent(r.log, 'session/cancel').length, 1);
});

test('grok calls: its tools get the names and inputs the approvals know', () => {
  const cwd = tmp(); const notes = tmp(); const skills = [path.join(tmp(), 'skills')];
  write(path.join(skills[0], 'tdd', 'SKILL.md'), '# tdd');
  const of = (variant, input, opts = {}) => describeCall({ rawInput: { variant, ...input } }, { cwd, skills, ...opts });
  assert.deepEqual(of('SearchReplace', { file_path: 'a', old_string: 'x', new_string: 'y', replace_all: false }), { name: 'Edit', input: { file_path: 'a', old_string: 'x', new_string: 'y' } });
  assert.deepEqual(of('Monitor', { command: 'npm test', description: 'd' }), { name: 'Bash', input: { command: 'npm test', description: 'd', run_in_background: true } });
  assert.deepEqual(of('UseTool', { tool_name: 'github__list', tool_input: { a: 1 } }), { name: 'mcp__github__list', input: { a: 1 } });
  assert.equal(of('ReadFile', { target_file: path.join(skills[0], 'tdd', 'SKILL.md') }).name, 'Skill');
  assert.equal(of('ReadFile', { target_file: path.join(skills[0], '..', 'secrets.txt') }).name, 'Read', 'only inside the skill folders');
  assert.equal(of('ReadFile', { target_file: path.join(notes, 'out.txt') }, { notes: [notes] }).name, 'TaskOutput');
  assert.deepEqual(of('ApplyPatch', { patch: 'p' }), { name: 'ApplyPatch', input: { patch: 'p' } }, 'an unknown tool keeps its name, so it asks');
  assert.equal(of('toString', {}).name, 'toString');
  assert.equal(describeCall({ rawInput: { target_file: 'a' }, _meta: { 'x.ai/tool': { name: 'read_file' } } }, { cwd }).name, 'Read');
  for (const p of ['~/x', '~\\x', '~', ' ~/x']) assert.ok(of('Write', { file_path: p, content: '' }).input.file_path.startsWith(os.homedir()), `${p} is the user's folder, as Grok reads it`);
  assert.equal(of('Write', { file_path: '~x/y', content: '~/z' }).input.file_path, '~x/y');
  assert.equal(of('Write', { file_path: 'a', content: '~/z' }).input.content, '~/z');
  assert.equal(of('Grep', { pattern: 'k', path: '~' }).input.path, path.join(os.homedir()));
  for (const hidden of [{ file: 'a.json' }, { tool_name: 'x__y', tool_input_file: 'a.json' }]) assert.match(notHere({ rawInput: { variant: 'UseTool', ...hidden } }, { cwd }), /has to see/);
  assert.equal(notHere({ rawInput: { variant: 'UseTool', tool_name: 'x__y', tool_input: {} } }, { cwd }), null);
  assert.equal(notHere({ rawInput: { variant: 'Task', cwd } }, { cwd }), null);
  assert.match(notHere({ rawInput: { variant: 'Task', cwd: '..' } }, { cwd }), /project folder/);
});

test('grok calls: results come out as text whatever their shape', () => {
  assert.deepEqual(resultOf({ status: 'completed', rawOutput: { type: 'GrepSearch', stdout: [...Buffer.from('é found')] } }), { text: 'é found', isError: false });
  assert.deepEqual(resultOf({ status: 'completed', rawOutput: { type: 'Bash', output_for_prompt: 'boom', exit_code: 2 } }), { text: 'boom', isError: true });
  assert.equal(resultOf({ status: 'completed', rawOutput: { SearchReplace: { EditsApplied: { tool_output_for_prompt: 'updated' } } } }).text, 'updated');
  assert.equal(resultOf({ status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'denied' } }] }).text, 'denied');
  assert.deepEqual(resultOf({ status: 'completed' }), { text: '(no output)', isError: false });
});

test('grok commands: the login shell around a command on Mac and Linux comes off; anything else stays', () => {
  assert.equal(unwrap(`/bin/zsh -lc 'echo "a b" && ls'`), 'echo "a b" && ls');
  assert.equal(unwrap(`bash -lc 'echo '"'"'hi'"'"''`), "echo 'hi'");
  assert.equal(unwrap("bash -lc 'ls'; rm x"), "bash -lc 'ls'; rm x", 'more after it: shown and judged whole');
  assert.equal(unwrap('git status'), 'git status');
});

test('git bash: found where Git for Windows puts it, else none; other systems use their own shell', () => {
  const env = { ProgramFiles: 'C:\\Program Files' };
  const at = 'C:\\Program Files\\Git\\bin\\bash.exe';
  assert.equal(findBash({ env, platform: 'win32', exists: (f) => f === at, more: () => [] }), at);
  assert.equal(findBash({ env, platform: 'win32', exists: () => false, more: () => [] }), null);
  assert.equal(findBash({ env: {}, platform: 'linux', exists: () => false }), '/bin/sh');
});

test('history for a new session: who said what, newest kept', () => {
  const text = historyText([{ role: 'user', content: 'old'.repeat(50) }, { role: 'assistant', content: 'ok', tool_calls: [{ function: { name: 'Bash', arguments: '{"command":"ls"}' } }] }, { role: 'tool', content: 'files' }, { role: 'user', content: 'new' }], 60);
  assert.match(text, /^\[…\]/);
  assert.match(text, /You: ok\nYou used Bash \{"command":"ls"\}\nUser: new$/);
});

/** A Claude folder with two plugins on (one Grok finds, one it doesn't) and one off. */
function claudeFolder() {
  const claude = tmp(); const plugin = (name) => { const d = path.join(claude, 'plugins', 'cache', name); write(path.join(d, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, hooks: './h.json' })); write(path.join(d, 'skills', 'one', 'SKILL.md'), '# one'); write(path.join(d, 'hooks', 'hooks.json'), '{}'); return [{ scope: 'user', installPath: d, version: '1', lastUpdated: 'x' }]; };
  write(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'super@official': true, 'ecc@local': true, 'ecc@ecc': false } }));
  write(path.join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'super@official': plugin('super'), 'ecc@local': plugin('ecc'), 'ecc@ecc': plugin('other') } }));
  write(path.join(claude, 'rules', 'top.md'), 'read by Grok itself');
  write(path.join(claude, 'rules', 'common', 'style.md'), 'Prefer small files.');
  write(path.join(claude, 'rules', 'rust', 'style.md'), '---\npaths:\n  - "**/*.rs"\n  - "**/Cargo.toml"\n---\nRust only.');
  return claude;
}

test('same skills as Claude: a plugin Grok leaves out is given to it under a name of its own, without its hooks', async () => {
  const claude = claudeFolder(); const home = tmp();
  const x = await grokExtras({ bin: 'grok', cwd: tmp(), home, claude, loads: async () => new Set(['super']) });
  assert.equal(x.pluginDirs.length, 1);
  const [dir] = x.pluginDirs;
  const about = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.deepEqual([about.name, about.hooks], ['ecc-local', undefined]);
  assert.equal(fs.existsSync(path.join(dir, 'skills', 'one', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(dir, 'hooks', 'hooks.json')), false);
  assert.ok(x.skills.includes(path.join(home, 'grok-plugins')));
  const [ecc] = claudePlugins(claude).filter((p) => p.name === 'ecc');
  assert.equal(renamedCopy(ecc, home), dir, 'made once');
  const newer = renamedCopy({ ...ecc, stamp: 'newer' }, home);
  assert.deepEqual(fs.readdirSync(path.join(home, 'grok-plugins')), [path.basename(newer)], 'an update replaces it');
});

test('same skills as Claude: rules in subfolders are passed on; those for some files are named', async () => {
  const text = rulesText([path.join(claudeFolder(), 'rules'), path.join(tmp(), 'none')]);
  assert.match(text, /Prefer small files\./);
  assert.match(text, /rust: \*\*\/\*\.rs, \*\*\/Cargo\.toml/);
  assert.doesNotMatch(text, /Rust only|read by Grok itself/);
});

test("same skills as Claude: a project's instructions, rules, skills, commands and helpers are passed on", () => {
  const top = tmp(); const cwd = path.join(top, 'pkg'); fs.mkdirSync(path.join(top, '.git')); const outside = path.join(tmp(), 'secret.md'); write(outside, 'SECRET');
  write(path.join(top, 'CLAUDE.md'), 'Use tabs.'); write(path.join(top, 'AGENTS.md'), 'Use tabs.'); write(path.join(cwd, 'AGENTS.md'), 'This one is a package.');
  write(path.join(top, '.claude', 'rules', 'deep', 'a.md'), 'Rule A.');
  write(path.join(top, '.claude', 'skills', 'ship', 'SKILL.md'), '---\nname: ship\ndescription: >\n  Ships\n  it\nhooks: x\n---\nbody');
  write(path.join(cwd, '.grok', 'skills', 'two', 'SKILL.md'), 'no head'); write(path.join(top, '.claude', 'commands', 'go.md'), '---\ndescription: "Goes"\n---\nx'); write(path.join(top, '.claude', 'agents', 'helper.md'), '---\nname: helper\ndescription: Helps\n---\nx');
  let linked = true; try { fs.symlinkSync(outside, path.join(cwd, 'CLAUDE.md')); } catch { linked = false; } // Windows may not allow it
  const text = projectText(cwd);
  for (const has of [/This one is a package/, /Rule A\./, /- ship: Ships it \(/, /- two: no description/, /- go: Goes/, /- helper: Helps/]) assert.match(text, has);
  assert.equal(text.split('Use tabs.').length, 2, 'the same text once');
  if (linked) assert.doesNotMatch(text, /SECRET/);
  assert.doesNotMatch(projectText(tmp()), /instructions, also|skills\./);
});

test('same skills as Claude: when they cannot be worked out, the task still runs, with a note in the log', async () => {
  const errors = [];
  const x = await grokExtras({ bin: 'grok', cwd: tmp(), home: tmp(), claude: claudeFolder(), log: { error: (...a) => errors.push(a) }, loads: async () => { throw new Error('no'); } });
  assert.deepEqual([x.pluginDirs, x.rules, errors.length], [[], '', 1]);
});
