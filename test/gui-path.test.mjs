// Step 7, Task 5b: started from the Dock or a launcher, the app (and every agent's tools) still
// finds node, git and claude, by taking PATH, and only PATH, from the user's login shell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { guiPath, MARK } from '../src/gui-path.mjs';

const LAUNCHD = '/usr/bin:/bin:/usr/sbin:/sbin';
const shellSays = (stdout, extra = {}) => { const calls = []; return { calls, run: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { status: 0, stdout, ...extra }; } }; };

test('gui-path: with launchd\'s minimal PATH, the login shell\'s folders come first and nothing is lost', () => {
  const { run, calls } = shellSays(`Last login: today\nwelcome banner\n${MARK}/opt/homebrew/bin:/Users/u/.local/bin:/usr/bin:/bin${MARK}`);
  const p = guiPath({ platform: 'darwin', env: { PATH: LAUNCHD, SHELL: '/bin/zsh' }, run });
  assert.equal(p, '/opt/homebrew/bin:/Users/u/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  assert.equal(calls[0].cmd, '/bin/zsh');
  assert.deepEqual(calls[0].args.slice(0, 1), ['-ilc']);
  assert.ok(calls[0].opts.timeout <= 3000);
});

test('gui-path: only PATH changes: the shell is asked for $PATH alone, and the result is a string', () => {
  const { run, calls } = shellSays(`${MARK}/a:/b${MARK}`);
  const p = guiPath({ platform: 'linux', env: { PATH: '/usr/bin', SHELL: '/bin/bash', ANTHROPIC_API_KEY: 'from-shell' }, run });
  assert.equal(typeof p, 'string');
  const script = calls[0].args[1];
  assert.match(script, /\$PATH/);
  assert.ok(!/ANTHROPIC|env\b|export/.test(script), script);
});

test('gui-path: a slow or broken shell, or output without the markers, leaves PATH as it was', () => {
  for (const r of [{ error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), status: null, stdout: '' }, { status: 1, stdout: '' }, { status: 0, stdout: 'no markers here' }]) {
    assert.equal(guiPath({ platform: 'darwin', env: { PATH: LAUNCHD, SHELL: '/bin/zsh' }, run: () => r }), LAUNCHD);
  }
  assert.equal(guiPath({ platform: 'darwin', env: { PATH: LAUNCHD, SHELL: '/bin/zsh' }, run: () => { throw new Error('ENOENT'); } }), LAUNCHD);
});

test('gui-path: Windows keeps its PATH and no shell runs', () => {
  let ran = false;
  assert.equal(guiPath({ platform: 'win32', env: { PATH: 'C:\\x' }, run: () => { ran = true; } }), 'C:\\x');
  assert.equal(ran, false);
});

test('gui-path: for real, node and git resolve after the merge from a launchd-like PATH', { skip: process.platform === 'win32' && 'needs a POSIX login shell' }, () => {
  const p = guiPath({ env: { ...process.env, PATH: LAUNCHD } });
  for (const tool of ['node', 'git']) {
    const r = spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { env: { PATH: p }, encoding: 'utf8' });
    assert.equal(r.status, 0, `${tool} not found on ${p}`);
  }
});

test('gui-path: the desktop shell merges PATH before the engine (and claude) loads', () => {
  const main = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'main.cjs'), 'utf8');
  const merge = main.indexOf("process.env.PATH = guiPath()");
  assert.ok(merge > 0, 'main.cjs sets PATH from guiPath()');
  assert.ok(merge < main.indexOf("load('engine.mjs')"));
});

test('gui-path: the shell is killed with SIGKILL at the timeout (an interactive shell ignores SIGTERM)', () => {
  const { run, calls } = shellSays(`${MARK}/a${MARK}`);
  guiPath({ platform: 'darwin', env: { PATH: '/usr/bin', SHELL: '/bin/zsh' }, run });
  assert.equal(calls[0].opts.killSignal, 'SIGKILL');
});
