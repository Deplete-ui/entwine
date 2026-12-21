import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const json = (f) => JSON.parse(read(f));

test('repo: LICENSE matches package.json "license" and names its holder', () => {
  const license = read('LICENSE');
  assert.match(license, /^MIT License/);
  assert.match(license, /Copyright \(c\) \d{4} Deplete-ui/);
  assert.equal(json('package.json').license, 'MIT');
  assert.equal(json('desktop/package.json').license, 'MIT');
});

test('repo: README names both keys and links Claude Console and console.x.ai', () => {
  const readme = read('README.md');
  assert.match(readme, /Anthropic API key/);
  assert.match(readme, /xAI API key/);
  assert.match(readme, /https:\/\/console\.anthropic\.com/);
  assert.match(readme, /https:\/\/console\.x\.ai/);
  assert.doesNotMatch(readme, /duet\/bin/, 'paths are from the repo root now');
});

test('repo: Node 22 or newer, and build output is never committed', () => {
  assert.equal(json('package.json').engines.node, '>=22');
  assert.match(read('.gitignore'), /^dist\/\r?$/m);
});

test('repo: CI tests every OS on Node 22 and 24, with no secrets', () => {
  const ci = read('.github/workflows/ci.yml');
  for (const os of ['ubuntu-latest', 'macos-latest', 'windows-latest']) assert.match(ci, new RegExp(os));
  assert.match(ci, /node:\s*\[\s*22\s*,\s*24\s*\]/);
  assert.match(ci, /git config --global user\.email/, 'worktree tests commit');
  assert.doesNotMatch(ci, /secrets\./);
});

test('release: this version has its own notes in CHANGELOG.md; a version without any stops the release', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('../scripts/release-notes.mjs', import.meta.url));
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const run = (v) => spawnSync(process.execPath, [script, v], { encoding: 'utf8' });
  assert.match(run(version).stdout, /^\*\*New\*\*/);
  assert.equal(run('9.9.9').status, 1);
});
