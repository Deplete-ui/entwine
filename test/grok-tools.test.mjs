// The tools an API-driven agent (Grok) uses in a project folder: every path is confined to the
// folder before anything touches the disk, and every result is bounded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveInside, ConfineError } from '../src/agents/confine.mjs';
import { runFileTool, TOOL_DEFS, READ_ONLY } from '../src/agents/grok-tools.mjs';

const WIN = process.platform === 'win32';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'duet-tools-'));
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
  assert.deepEqual(TOOL_DEFS.map((t) => t.function.name).sort(), ['Bash', 'Edit', 'Glob', 'Grep', 'LS', 'Read', 'Write']);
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
