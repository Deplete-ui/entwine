// The tools an API-driven agent (Grok) uses in a project folder: every path is confined to the
// folder before anything touches the disk, and every result is bounded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveInside, ConfineError } from '../src/agents/confine.mjs';
import { runFileTool, TOOL_DEFS, READ_ONLY } from '../src/agents/grok-tools.mjs';

const WIN = process.platform === 'win32';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-tools-'));
const root = () => { const d = path.join(tmp(), 'proj é'); fs.mkdirSync(d); return d; };
const real = (p) => fs.realpathSync.native(p);
const link = (target, at) => fs.symlinkSync(target, at, WIN ? 'junction' : 'dir');

test('confine: refuses .., sibling prefixes, absolute paths outside, UNC and device paths', () => {
  const R = root();
  const outside = [
    '../x', `${R}-2/x`, path.join(path.dirname(R), 'other', 'x'),
    '\\\\srv\\share\\x', '//srv/share/x', '\\\\?\\C:\\x', '\\\\.\\C:\\x',
    ...(WIN ? ['C:/Windows/x', 'C:x'] : ['/etc/passwd']),
  ];
  for (const p of outside) assert.throws(() => resolveInside(R, p), ConfineError, p);
  assert.equal(resolveInside(R, 'a/b.txt'), path.join(real(R), 'a', 'b.txt'));
  assert.equal(resolveInside(R, '.'), real(R));
  assert.equal(resolveInside(R, path.join(R, 'c.txt')), path.join(real(R), 'c.txt'));
});

test('confine: a new file under a new folder resolves through its deepest existing ancestor', () => {
  const R = root();
  assert.equal(resolveInside(R, 'new/dir/f.txt'), path.join(real(R), 'new', 'dir', 'f.txt'));
});

test('confine: a link out of the folder is refused, a link inside is followed', () => {
  const R = root();
  const away = tmp();
  link(away, path.join(R, 'out'));
  assert.throws(() => resolveInside(R, 'out/x'), ConfineError);
  assert.throws(() => resolveInside(R, 'out'), ConfineError);
  fs.mkdirSync(path.join(R, 'sub'));
  link(path.join(R, 'sub'), path.join(R, 'in'));
  assert.equal(resolveInside(R, 'in/f.txt'), path.join(real(R), 'sub', 'f.txt'));
});

test('confine: a link that points nowhere is refused (a write would follow it out)', () => {
  const R = root();
  const gone = path.join(tmp(), 'gone');
  fs.mkdirSync(gone);
  link(gone, path.join(R, 'dangling'));
  fs.rmdirSync(gone);
  assert.throws(() => resolveInside(R, 'dangling/f.txt'), ConfineError);
});

test('confine: case and short names fold on Windows', { skip: !WIN }, () => {
  const R = root();
  fs.mkdirSync(path.join(R, 'Sub'));
  assert.ok(resolveInside(R, 'SUB/f.txt').toLowerCase().startsWith(real(R).toLowerCase()));
  assert.ok(resolveInside(R, path.join(R.toUpperCase(), 'f.txt')).toLowerCase().startsWith(real(R).toLowerCase()));
});

test('tools: seven tool definitions, and only the read tools run without asking', () => {
  assert.deepEqual(TOOL_DEFS.map((t) => t.function.name).sort(), ['Bash', 'Edit', 'Glob', 'Grep', 'LS', 'Read', 'WebSearch', 'Write']);
  for (const t of TOOL_DEFS) assert.equal(t.type, 'function');
  assert.deepEqual([...READ_ONLY].sort(), ['Glob', 'Grep', 'LS', 'Read']);
});

test('tools: Read returns numbered lines, honours offset/limit, caps at 2000 lines and 256 KB', async () => {
  const R = root();
  fs.writeFileSync(path.join(R, 'a.txt'), 'one\ntwo\nthree\nfour\n');
  let r = await runFileTool(R, 'Read', { file_path: 'a.txt' });
  assert.equal(r.isError, false);
  assert.match(r.text, /^\s+1\tone\n\s+2\ttwo\n/);
  r = await runFileTool(R, 'Read', { file_path: 'a.txt', offset: 2, limit: 2 });
  assert.match(r.text, /^\s+2\ttwo\n\s+3\tthree/);
  assert.doesNotMatch(r.text, /four/);
  fs.writeFileSync(path.join(R, 'long.txt'), Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join('\n'));
  r = await runFileTool(R, 'Read', { file_path: 'long.txt' });
  assert.match(r.text, /2000\tline 2000/);
  assert.doesNotMatch(r.text, /\tline 2001/);
  fs.writeFileSync(path.join(R, 'wide.txt'), `${'x'.repeat(1500)}\n`.repeat(1000)); // ~1.5 MB
  r = await runFileTool(R, 'Read', { file_path: 'wide.txt' });
  assert.ok(r.text.length <= 256 * 1024 + 200, String(r.text.length));
  assert.match(r.text, /truncated/);
});

test('tools: Read of a binary file or a folder is an error result', async () => {
  const R = root();
  fs.writeFileSync(path.join(R, 'b.bin'), Buffer.from([1, 0, 2, 0]));
  assert.equal((await runFileTool(R, 'Read', { file_path: 'b.bin' })).isError, true);
  assert.equal((await runFileTool(R, 'Read', { file_path: '.' })).isError, true);
});

test('tools: Write creates folders and files; Edit needs old_string exactly once unless replace_all', async () => {
  const R = root();
  let r = await runFileTool(R, 'Write', { file_path: 'deep/er/f.txt', content: 'a-b-a' });
  assert.equal(r.isError, false);
  assert.equal(fs.readFileSync(path.join(R, 'deep', 'er', 'f.txt'), 'utf8'), 'a-b-a');
  r = await runFileTool(R, 'Edit', { file_path: 'deep/er/f.txt', old_string: 'a', new_string: 'z' });
  assert.equal(r.isError, true);
  assert.match(r.text, /2 times/);
  r = await runFileTool(R, 'Edit', { file_path: 'deep/er/f.txt', old_string: 'q', new_string: 'z' });
  assert.equal(r.isError, true);
  r = await runFileTool(R, 'Edit', { file_path: 'deep/er/f.txt', old_string: 'b', new_string: 'B' });
  assert.equal(r.isError, false);
  r = await runFileTool(R, 'Edit', { file_path: 'deep/er/f.txt', old_string: 'a', new_string: 'z', replace_all: true });
  assert.equal(r.isError, false);
  assert.equal(fs.readFileSync(path.join(R, 'deep', 'er', 'f.txt'), 'utf8'), 'z-B-z');
});

test('tools: Glob and Grep skip .git and node_modules and cap results at 200; LS caps at 500 entries', async () => {
  const R = root();
  for (const d of ['src', '.git', 'node_modules/pkg', 'many']) fs.mkdirSync(path.join(R, d), { recursive: true });
  fs.writeFileSync(path.join(R, 'src', 'a.js'), 'const needle = 1;\n');
  fs.writeFileSync(path.join(R, 'src', 'b.ts'), 'needle\n');
  fs.writeFileSync(path.join(R, '.git', 'c.js'), 'needle\n');
  fs.writeFileSync(path.join(R, 'node_modules', 'pkg', 'd.js'), 'needle\n');
  for (let i = 0; i < 600; i++) fs.writeFileSync(path.join(R, 'many', `f${i}.js`), 'needle\n');

  let r = await runFileTool(R, 'Glob', { pattern: 'src/*.{js,ts}' });
  assert.deepEqual(r.text.split('\n').sort(), ['src/a.js', 'src/b.ts']);
  r = await runFileTool(R, 'Glob', { pattern: '**/*.js' });
  assert.doesNotMatch(r.text, /\.git|node_modules/);
  assert.equal(r.text.split('\n').filter((l) => l.endsWith('.js')).length, 200);
  assert.match(r.text, /more/);

  r = await runFileTool(R, 'Grep', { pattern: 'need+le', path: 'src' });
  assert.deepEqual(r.text.split('\n').sort(), ['src/a.js:1:const needle = 1;', 'src/b.ts:1:needle']);
  r = await runFileTool(R, 'Grep', { pattern: 'needle' });
  assert.doesNotMatch(r.text, /\.git|node_modules/);
  assert.equal(r.text.split('\n').filter((l) => l.includes(':1:')).length, 200);
  r = await runFileTool(R, 'Grep', { pattern: 'NEEDLE', path: 'src', '-i': true, glob: '*.ts' });
  assert.equal(r.text, 'src/b.ts:1:needle');
  assert.equal((await runFileTool(R, 'Grep', { pattern: '(' })).isError, true);

  r = await runFileTool(R, 'LS', { path: 'many' });
  assert.equal(r.text.split('\n').filter((l) => l.endsWith('.js')).length, 500);
  assert.match(r.text, /100 more/);
  r = await runFileTool(R, 'LS', {});
  assert.match(r.text, /src\//);
});

test('tools: a glob pattern that is absolute or climbs out is an error result', async () => {
  const R = root();
  for (const pattern of ['../**/*.js', '/etc/*', 'C:/x/*']) assert.equal((await runFileTool(R, 'Glob', { pattern })).isError, true, pattern);
});

test('tools: a refused path is an error result and touches nothing', async () => {
  const R = root();
  const away = tmp();
  link(away, path.join(R, 'out'));
  const r = await runFileTool(R, 'Write', { file_path: 'out/evil.txt', content: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.text, /outside the project folder/);
  assert.equal(fs.existsSync(path.join(away, 'evil.txt')), false);
  assert.equal((await runFileTool(R, 'Write', { file_path: '../evil.txt', content: 'x' })).isError, true);
  assert.equal(fs.existsSync(path.join(path.dirname(R), 'evil.txt')), false);
  assert.equal((await runFileTool(R, 'Read', { file_path: '../../x' })).isError, true);
});

test('tools: an unknown tool or a missing field is an error result, never a throw', async () => {
  const R = root();
  assert.equal((await runFileTool(R, 'Nope', {})).isError, true);
  assert.equal((await runFileTool(R, 'Write', { file_path: 'x.txt' })).isError, true);
  assert.equal((await runFileTool(R, 'Read', {})).isError, true);
});

// ---- Task 2: running a command (Bash) ----
const { runCommand, commandEnv, killTree, caretEscape } = await import('../src/agents/command.mjs');
const NODE = `"${process.execPath}"`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 50)); }
  return !alive(pid);
}

test('command: runs in the project folder with a pinned shell', async () => {
  const R = root();
  const saved = process.env.COMSPEC;
  process.env.COMSPEC = path.join(R, 'not-a-shell.exe');
  try {
    const r = await runCommand({ cwd: R, command: WIN ? 'cd' : 'pwd' });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.exitCode, 0);
    assert.equal(r.killed, null);
    assert.equal(real(r.text.trim()), real(R));
  } finally {
    if (saved === undefined) delete process.env.COMSPEC; else process.env.COMSPEC = saved;
  }
});

test('command: a failing command is an error result with its exit code', async () => {
  const r = await runCommand({ cwd: root(), command: `${NODE} -e "process.stderr.write('bad'); process.exit(3)"` });
  assert.equal(r.isError, true);
  assert.equal(r.exitCode, 3);
  assert.match(r.text, /bad/);
});

test('command: the env carries no keys', () => {
  const env = commandEnv({ XAI_API_KEY: 'k', XAI_BASE_URL: 'u', ANTHROPIC_API_KEY: 'a', CLAUDE_CODE_OAUTH_TOKEN: 'o', ENTWINE_X: 'd', MY_GROK_KEY: 'g', PATH: 'p' });
  assert.deepEqual(env, { PATH: 'p' });
});

test('command: the command itself sees no keys', async () => {
  process.env.XAI_API_KEY_TEST_ONLY = 'leak';
  try {
    // npm test itself sets npm_package_bin_entwine, and some computers have names of their own like it: neither is a key
    const r = await runCommand({ cwd: root(), command: `${NODE} -e "console.log(Object.keys(process.env).filter(k=>/^(XAI|ENTWINE|ANTHROPIC)_|GROK/i.test(k)).join(',')||'none')"` });
    assert.equal(r.text.trim(), 'none');
  } finally { delete process.env.XAI_API_KEY_TEST_ONLY; }
});

test('command: output keeps the first and last 16 KB', async () => {
  const r = await runCommand({ cwd: root(), command: `${NODE} -e "process.stdout.write('A'.repeat(50000)+'B'.repeat(50000))"` });
  assert.equal(r.isError, false);
  assert.ok(r.text.startsWith('A'.repeat(16 * 1024)));
  assert.ok(r.text.trimEnd().endsWith('B'.repeat(16 * 1024)));
  assert.match(r.text, /67232 bytes omitted/);
  assert.ok(r.text.length < 40 * 1024);
});

test('command: a runaway past the hard cap is killed (killed:\'output\')', async () => {
  const r = await runCommand({ cwd: root(), command: `${NODE} -e "const w=()=>process.stdout.write('x'.repeat(65536),w);w()"` /* each write waits for the pipe: a sync loop never flushes on Linux */, hardCapBytes: 512 * 1024 });
  assert.equal(r.killed, 'output');
  assert.equal(r.isError, true);
  assert.match(r.text, /more than 512 KB of output/);
});

const PARENT_OF_SLEEPER = `${NODE} -e "const c=require('child_process').spawn(process.execPath,['-e','console.log(process.pid);setTimeout(()=>{},60000)'],{stdio:'inherit'});setTimeout(()=>{},60000)"`;

test('command: a timeout kills the tree', async () => {
  const r = await runCommand({ cwd: root(), command: PARENT_OF_SLEEPER, timeoutMs: 1500 });
  assert.equal(r.killed, 'timeout');
  assert.equal(r.isError, true);
  const pid = Number(r.text.match(/^\d+/m)?.[0]);
  assert.ok(pid > 0, r.text);
  assert.ok(await gone(pid), 'the grandchild outlived the timeout');
});

test('command: abort via signal kills the tree (killed:\'stop\')', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 1500);
  const t0 = Date.now();
  const r = await runCommand({ cwd: root(), command: PARENT_OF_SLEEPER, signal: ac.signal });
  assert.equal(r.killed, 'stop');
  assert.ok(Date.now() - t0 < 10_000);
  const pid = Number(r.text.match(/^\d+/m)?.[0]);
  assert.ok(pid > 0, r.text);
  assert.ok(await gone(pid), 'the grandchild outlived stop');
  const pre = new AbortController(); pre.abort();
  assert.equal((await runCommand({ cwd: root(), command: 'echo hi', signal: pre.signal })).killed, 'stop');
});

test('command: killTree uses taskkill /T /F on Windows and a group SIGTERM elsewhere', () => {
  const calls = [];
  const spawnFn = (command, args) => { calls.push({ command, args }); return { on() {} }; };
  killTree({ pid: 77, exitCode: null, kill: (s) => calls.push({ kill: s }) }, { spawnFn, platform: 'win32' });
  assert.deepEqual(calls[0], { command: 'taskkill', args: ['/pid', '77', '/T', '/F'] });
  calls.length = 0;
  killTree({ pid: 77, exitCode: null, kill: (s) => calls.push({ kill: s }) }, { spawnFn, platform: 'linux' });
  assert.deepEqual(calls, [{ kill: 'SIGTERM' }]);
});

test('command: quotes, &, pipes and %VARS% mean what they mean at a cmd prompt', { skip: !WIN }, async () => {
  const r = await runCommand({ cwd: root(), command: 'echo "a & b" & echo c|findstr c & echo %OS%' });
  assert.deepEqual(r.text.trim().split(/\r?\n/).map((l) => l.trim()), ['"a & b"', 'c', 'Windows_NT']);
});

test('command: environment values with %X% or a quote, and stray %, mean what they mean at a cmd prompt (expanded once)', { skip: !WIN }, async () => {
  const vars = { T_FOO: 'a & echo INJECTED', T_BAZ: '%T_FOO%', T_BAR: 'x"y' };
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  const atPrompt = (command) => execFileSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), ['/d', '/s', '/c', `"${command}"`],
    { windowsVerbatimArguments: true, encoding: 'utf8' });
  const lines = (t) => t.trim().split(/\r?\n/).map((l) => l.trim());
  try {
    for (const command of ['echo %T_BAZ%', 'echo %T_BAR% ^& echo two', 'echo 100% done & echo %OS%', 'echo 50%', 'echo %^OS% %OS^%', 'echo %&echo %OS%']) {
      const r = await runCommand({ cwd: root(), command });
      assert.deepEqual(lines(r.text.replace(/\n\[exit code \d+\]$/, '')), lines(atPrompt(command)), command);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('command: on Windows a command must be one line: a CR or LF is refused before anything runs (cmd drops CRs and stops at LF, so what runs would differ from what was approved)', { skip: !WIN }, async () => {
  const R = root();
  for (const command of ['echo 1%\r^&echo PWNED', 'echo 1%\r^|echo PWNED', 'echo a\necho b', 'echo a\r\n']) {
    const r = await runCommand({ cwd: R, command });
    assert.equal(r.isError, true, JSON.stringify(command));
    assert.match(r.text, /one line/);
    assert.doesNotMatch(r.text, /PWNED/);
  }
});

test('command: a %%name%% after a carriage return never expands in the outer cmd either', () => {
  assert.equal(caretEscape('echo 1%\r^&x'), 'echo 1%\r^^^&x');
});

test('command: off Windows, a group kill is forced with SIGKILL once the grace period ends', async () => {
  const sent = [];
  const killFn = (pid, sig) => { sent.push([pid, sig]); };
  killTree({ pid: 77, kill() {} }, { platform: 'linux', group: true, killFn, graceMs: 20 });
  assert.deepEqual(sent, [[-77, 'SIGTERM']]);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(sent, [[-77, 'SIGTERM'], [-77, 'SIGKILL']]);
});

test('command: off Windows, a program that ignores SIGTERM is forced too, and one that ended is left alone', async () => {
  const stop = async (after) => {
    const sent = []; const child = { pid: 77, exitCode: null, signalCode: null, kill: (s) => { sent.push(s); Object.assign(child, after); } };
    killTree(child, { platform: 'linux', graceMs: 20 });
    await new Promise((r) => setTimeout(r, 60));
    return sent;
  };
  assert.deepEqual(await stop({}), ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(await stop({ signalCode: 'SIGTERM' }), ['SIGTERM']);
});

test('tools: Read of a file that is one 600 MB line is bounded and never throws (readline would buffer the whole line)', async () => {
  const R = root();
  const file = path.join(R, 'dump.json');
  const fd = fs.openSync(file, 'w');
  const chunk = Buffer.alloc(8 * 1024 * 1024, 'x');
  try {
    for (let i = 0; i < 75; i++) fs.writeSync(fd, chunk);
    fs.writeSync(fd, '\nsecond line\n');
  } finally { fs.closeSync(fd); }
  try {
    const r = await runFileTool(R, 'Read', { file_path: 'dump.json' });
    assert.equal(r.isError, false);
    assert.ok(r.text.length < 4200, String(r.text.length));
    assert.match(r.text, /^\s+1\tx{2000}…\n\s+2\tsecond line/);
  } finally { fs.rmSync(file, { force: true }); }
});

const words = (k) => `// ${Array(k).fill('word').join(' ')}`;
const SLOW = '(\\w+\\s?)*\\('; // nested quantifiers: a model writes these to find calls

test('tools: a slow Grep never blocks the hub, and one past its deadline (or stopped) ends with an error result', async () => {
  const R = root();
  fs.writeFileSync(path.join(R, 'a.js'), `${words(8)}\n`.repeat(4)); // about a second or more, on one thread
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 50);
  try {
    const r = await runFileTool(R, 'Grep', { pattern: SLOW }, { grepTimeoutMs: 120_000 }); // slow CI machines and older V8s take far longer than a second
    assert.ok(ticks >= 10, `the event loop ticked ${ticks} times during the search`);
    assert.equal(r.text, '(no matches)');
  } finally { clearInterval(timer); }

  fs.writeFileSync(path.join(R, 'b.js'), `${words(14)}\n`); // minutes
  let t0 = Date.now();
  let r = await runFileTool(R, 'Grep', { pattern: SLOW, path: 'b.js' }, { grepTimeoutMs: 1000 });
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(r.isError, true);
  assert.match(r.text, /took longer than 1 s/);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  t0 = Date.now();
  r = await runFileTool(R, 'Grep', { pattern: SLOW, path: 'b.js' }, { signal: ac.signal });
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(r.isError, true);
  assert.match(r.text, /stopped/);
});
