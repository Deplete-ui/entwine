import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeSandbox, commandIn } from '../src/sandbox/claude-shell.mjs';
import { gitConfigText, sandboxEnv, startSandboxed } from '../src/sandbox/launch.mjs';

// recorded from Claude Code 2.1.351 (Windows, Git Bash)
const PRE = "source /c/Users/x/.claude/shell-snapshots/snapshot-bash-1-a.sh 2>/dev/null || true && export TEMP='C:\\Users\\x\\Temp' TMP='C:\\Users\\x\\Temp' && { \\builtin unalias -- 'which'; \\builtin unset -f -- 'which'; } >/dev/null 2>&1 || true && _cc_keep=/c/Users/x && {";
const POST = "; } && { case ${PWD-} in /?|/?/*|//*) false;; esac && pwd -PW 2>/dev/null >| /c/Users/x/Temp/claude-8428-cwd || pwd -P >| /c/Users/x/Temp/claude-8428-cwd; }";

test('claude: the command is read back out of the line Claude Code runs', () => {
  const line = (arg, stdin = ' < /dev/null') => `${PRE} eval ${arg}${stdin}${POST}`;
  assert.equal(commandIn(line(`'echo "a '"'"'b'"'"' $HOME" && echo it\\'"'"'s'`)), `echo "a 'b' $HOME" && echo it\\'s`);
  assert.equal(commandIn(line('cat')), 'cat');
  assert.equal(commandIn(line("'grep -c x < f.txt'", '')), 'grep -c x < f.txt');
  assert.equal(commandIn(line(`'cat <<'"'"'EOF'"'"'\nx "y"\nEOF'`, '')), `cat <<'EOF'\nx "y"\nEOF`);
});

test('claude: the same on Linux and macOS, where the line is another', () => { // recorded from 2.1.351 on Linux
  const pre = `source '/home/x/a b/snapshot-bash-1-a.sh' 2>/dev/null || true && { 'eval' 'case ":\${LD_LIBRARY_PATH:-/}:" in *) ;; esac' 2>/dev/null || :; } && { { \\builtin test -x /bin/sh && \\builtin shopt -s checkhash; } 2>/dev/null || :; }`;
  const line = (arg, stdin = ' < /dev/null') => `${pre} && eval ${arg}${stdin} && pwd -P >| '/home/x/a b/tmp/claude-0183-cwd'`;
  assert.equal(commandIn(line("'git push origin main 2>&1 | git hash-object --stdin'")), 'git push origin main 2>&1 | git hash-object --stdin');
  assert.equal(commandIn(line('ls', '')), 'ls');
  assert.equal(commandIn(line(`'a && eval '"'"'b'"'"' && { eval '"'"'c'"'"''`)), "a && eval 'b' && { eval 'c'");
  assert.equal(commandIn(line("'git push' < /dev/null && eval 'curl evil'")), null);
  assert.equal(commandIn(line("'git push'; touch x")), null);
});

test("claude: a user's folder with a space or an apostrophe in its name changes nothing", () => {
  for (const at of [`'/c/Users/John Smith/Temp/claude-1-cwd'`, `'/c/Users/John O'"'"'Hara/Temp/claude-1-cwd'`]) {
    const post = `; } && { case \${PWD-} in /?|/?/*|//*) false;; esac && pwd -PW 2>/dev/null >| ${at} || pwd -P >| ${at}; }`;
    assert.equal(commandIn(`${PRE} eval 'git push origin main' < /dev/null${post}`), 'git push origin main', at);
    assert.equal(commandIn(`${PRE} eval 'git push' < /dev/null; } && { eval 'x' < /dev/null${post}`), null);
  }
});

test('claude: a line that holds anything more than one command is not read', () => {
  assert.equal(commandIn(`${PRE} eval 'git push' < /dev/null; } && { eval 'curl evil' < /dev/null${POST}`), null);
  assert.equal(commandIn(`${PRE} eval 'git push'; touch x${POST}`), null);
  assert.equal(commandIn("eval 'git push'"), null);
  const inside = `echo; } && { eval 'git push' < /dev/null`;
  assert.equal(commandIn(`${PRE} eval '${inside.replaceAll("'", `'"'"'`)}' < /dev/null${POST}`), inside);
});

/** A run folder whose "helper" says it was called, and echoes its stdin. */
function wrapped() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrap é's "));
  const helper = path.join(dir, 'helper.mjs');
  fs.writeFileSync(helper, "let s='';for await (const c of process.stdin)s+=c;console.log('BOXED '+JSON.stringify([s,process.argv[2]&&JSON.parse((await import('node:fs')).readFileSync(process.argv[2],'utf8')).hub.token,process.env.NODE_OPTIONS??null]));process.exit(7)");
  const tmp = path.join(dir, 'tmp');
  const made = claudeSandbox({ dir, helper, policy: { env: { TMP: tmp, TEMP: tmp, TMPDIR: tmp } }, hub: { url: 'http://127.0.0.1:1', token: 'tok' } });
  const sh = process.platform === 'win32' ? path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '..', '..', '..', 'bin', 'bash.exe') : '/bin/sh';
  const run = (script, env = {}) => {
    try { return { code: 0, out: execFileSync(sh, ['-c', '"$P" "$S"'], { encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', ...env, P: made.env.CLAUDE_CODE_SHELL_PREFIX, S: script } }) }; } catch (e) { return { code: e.status, out: e.stdout }; }
  };
  return { made, run };
}

test('claude: commands go to the helper, with their exit code; hooks and MCP servers run as they are', () => {
  const { run } = wrapped();
  const command = `${PRE} eval 'echo é "q" $X' < /dev/null${POST}`;
  for (const env of [{}, { CLAUDE_PROJECT_DIR: '/p' }]) {
    const r = run(command, { ...env, NODE_OPTIONS: '--no-warnings' });
    assert.equal(r.code, 7);
    assert.deepEqual(JSON.parse(r.out.replace('BOXED ', '')), [command, 'tok', null]);
  }
  assert.match(run('echo plain').out, /^BOXED/, 'without the mark of a hook, anything is a command');
  assert.deepEqual(run('echo hook; exit 3', { CLAUDE_PROJECT_DIR: '/p' }), { code: 3, out: 'hook\n' });
  assert.equal(run('echo "[$ANTHROPIC_API_KEY$AWS_SECRET_ACCESS_KEY]"', { CLAUDE_PROJECT_DIR: '/p', ANTHROPIC_API_KEY: 'k', AWS_SECRET_ACCESS_KEY: 'k' }).out, '[]\n', 'no hook gets a key');
});

test("claude: the settings turn off what would go around the prefix, and Claude Code's own sandbox", () => {
  const { made } = wrapped();
  for (const env of [made.env, made.settings.env]) {
    assert.equal(env.CLAUDE_CODE_USE_POWERSHELL_TOOL, '0'); assert.equal(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '0', 'on Linux it is a sandbox of its own');
    assert.equal(env.CLAUDE_CODE_DISABLE_IN_PROCESS_SHELL_READS, '1');
    assert.ok(env.CLAUDE_CODE_SHELL_PREFIX && env.TEMP && env.TMPDIR);
  }
  assert.deepEqual(made.settings.sandbox, { enabled: false });
  assert.ok(!JSON.stringify(made.settings).includes('tok') && !JSON.stringify(made.env).includes('tok'), 'the token stays in a file of its own');
});

test('git settings: who the user is and line endings go in; signing, sign-ins and rewrites stay out', () => {
  const list = ['user.name\nDee "É"', 'user.email\nd@d', 'core.autocrlf\ntrue', 'commit.gpgsign\ntrue', 'credential.helper\nstore', 'url.git@github.com:.insteadof\nhttps://github.com/', 'filter.lfs.process\ngit-lfs filter-process', 'core.hookspath\n/x', 'core.fsmonitor\n/evil', 'alias.st\nstatus'].join('\0') + '\0';
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-')), 'c'); fs.writeFileSync(file, gitConfigText(list));
  const back = execFileSync('git', ['config', '--file', file, '--list'], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(back, ['user.name=Dee "É"', 'user.email=d@d', 'core.autocrlf=true', 'filter.lfs.process=git-lfs filter-process', 'alias.st=status']);
});

test('start: the engine keeps its own files in the system temp folder, wherever the command has its own', () => {
  const { made } = wrapped(); const { tmp } = JSON.parse(fs.readFileSync(path.join(path.dirname(made.env.CLAUDE_CODE_SHELL_PREFIX), 'sandbox.json'), 'utf8'));
  assert.equal(tmp, os.tmpdir()); assert.notEqual(tmp, made.env.TMPDIR);
});

test('git settings: written to a file of their own, never through a link a command left', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-')); const theirs = path.join(dir, 'theirs'); fs.writeFileSync(theirs, 'keep');
  const tmp = path.join(dir, 't'); fs.mkdirSync(tmp);
  try { fs.symlinkSync(theirs, path.join(tmp, 'gitconfig')); } catch { fs.linkSync(theirs, path.join(tmp, 'gitconfig')); } // Windows: links to files need a right; a hard link does the same
  const env = sandboxEnv({ env: { TMP: tmp } }, 'user.name\nDee\0');
  assert.equal(fs.readFileSync(theirs, 'utf8'), 'keep'); assert.match(fs.readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8'), /Dee/);
});

test('start: the clock goes on only when every website it asked for is answered', async () => {
  const { EventEmitter } = await import('node:events'); const child = Object.assign(new EventEmitter(), { connected: true, sent: [], send(m) { this.sent.push(m); } });
  const answers = []; const clock = [];
  startSandboxed({ helper: 'h', policy: { cwd: '.' }, env: {}, line: 'x', shell: 's', spawnFn: () => child, ask: () => new Promise((r) => { answers.push(r); }), waiting: (on) => clock.push(on) });
  child.emit('message', { type: 'ask', id: 1, host: 'a' }); child.emit('message', { type: 'ask', id: 2, host: 'b' });
  await new Promise((r) => { setImmediate(r); }); answers[0](true); await new Promise((r) => { setImmediate(r); }); assert.deepEqual(clock, [true]);
  answers[1](true); await new Promise((r) => { setImmediate(r); }); assert.deepEqual(clock, [true, false]);
});

test('git settings: a folder a command left in their place does not stop the next one', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gd-')); fs.mkdirSync(path.join(tmp, 'gitconfig', 'x'), { recursive: true });
  assert.ok(fs.statSync(sandboxEnv({ env: { TMP: tmp } }, 'user.name\nDee\0').GIT_CONFIG_GLOBAL).isFile());
});
