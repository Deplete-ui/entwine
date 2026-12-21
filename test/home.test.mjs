// Where entwine keeps its data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('home: ENTWINE_HOME keeps everything in another folder, and leaves the usual one alone', () => {
  const user = fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-user-')); fs.mkdirSync(path.join(user, '.duet'));
  const other = path.join(user, 'elsewhere');
  const code = `import(${JSON.stringify(new URL('../src/home.mjs', import.meta.url).href)}).then((m) => console.log(m.defaultHome()))`;
  const run = (env) => execFileSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { ...process.env, USERPROFILE: user, HOME: user, ...env } }).trim();
  assert.equal(run({ ENTWINE_HOME: other }), other);
  assert.ok(fs.existsSync(path.join(user, '.duet')) && !fs.existsSync(path.join(user, '.entwine')), 'nothing is moved');
  assert.equal(run({ ENTWINE_HOME: '' }), path.join(user, '.entwine'));
});
