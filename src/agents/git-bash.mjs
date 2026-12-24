// The bash agents' commands run with: Git's on Windows (null when Git isn't in a usual place).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { win32 as win } from 'node:path';

const WHERE_MS = 5000;
const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
let found; // looked for once: undefined until then

/** git.exe is in <Git>\cmd or <Git>\mingw64\bin; bash.exe in <Git>\bin. */
function besideGit() {
  try {
    const where = win.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe');
    const git = execFileSync(where, ['git.exe'], { encoding: 'utf8', timeout: WHERE_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0].trim();
    return [win.join(git, '..', '..', 'bin', 'bash.exe'), win.join(git, '..', '..', '..', 'bin', 'bash.exe')];
  } catch { return []; }
}

export function findBash({ env = process.env, platform = process.platform, exists = isFile, more = besideGit } = {}) {
  if (platform !== 'win32') return ['/bin/bash', '/usr/bin/bash'].find(exists) ?? '/bin/sh';
  const usual = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && win.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean).map((d) => win.join(d, 'Git', 'bin', 'bash.exe'));
  return usual.find(exists) ?? more().find(exists) ?? null;
}

export const gitBash = () => (found === undefined ? (found = findBash()) : found);
