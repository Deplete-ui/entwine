// The sandbox's one-time setup on Windows, as a process of its own so the app never loads the engine.
// argv: state | install | uninstall | open <JSON list of folders> | tidy. Prints one JSON line.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkWindowsSandboxStatusAsync, getWindowsSandboxUserStatusAsync, grantWindowsProfileRead, installWindowsSandboxAsync, resolveSrtWin, uninstallWindowsSandbox, VENDORED_SRT_WIN_EXE } from '@anthropic-ai/sandbox-runtime';

const [verb, list] = process.argv.slice(2);
const srtWin = resolveSrtWin({ path: process.env.ENTWINE_SRT_WIN || VENDORED_SRT_WIN_EXE });
/** Saved logins the engine's own list of hidden folders leaves out. */
const HIDDEN = ['.npmrc', '.yarnrc.yml', '.pypirc', '.m2', '.gradle', 'pip', '.config\\pip', 'AppData\\Roaming\\pip', 'AppData\\Roaming\\NuGet', '.claude', '.claude.json'];
const inProfile = (p) => { const rel = path.relative(os.homedir(), p); return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null; };

const run = (...args) => execFileSync(srtWin.exe, [...srtWin.prependArgs, ...args], { windowsHide: true, stdio: 'pipe' });

const FORGET_AT_ONCE = 50; // a command line has a limit
/** Folders commands could change that are gone (an agent's branch, a deleted project): Windows keeps each on a list, and every command starts slower the longer it is. */
async function tidy() {
  const gone = ((await getWindowsSandboxUserStatusAsync({ srtWin })).persistentGrants?.roots ?? []).filter((p) => !fs.existsSync(p));
  for (let i = 0; i < gone.length; i += FORGET_AT_ONCE) run('acl', 'forget', '--json', ...gone.slice(i, i + FORGET_AT_ONCE));
  return gone.length;
}

/** The engine takes a project's read permission off before its write permission, which fails: what is left it can take off afterwards. */
async function uninstall() {
  try { return uninstallWindowsSandbox({ srtWin, elevate: true }); } catch (err) {
    if (err.code !== 'uninstall_failed' || (await checkWindowsSandboxStatusAsync({ srtWin })).user?.provisioned) throw err;
    run('acl', 'forget', '--all');
    run('profile', 'forget');
    return {};
  }
}

const verbs = {
  tidy,
  state: async () => checkWindowsSandboxStatusAsync({ srtWin }),
  install: async () => installWindowsSandboxAsync({ srtWin, allowLoopback: true, elevate: true }),
  uninstall,
  open: async () => grantWindowsProfileRead({ srtWin, include: JSON.parse(list).map(inProfile).filter(Boolean), replaceInclusions: true, exclude: HIDDEN.filter((p) => fs.existsSync(path.join(os.homedir(), p))), replaceExclusions: true }),
};
try {
  console.log(JSON.stringify({ ok: true, value: (await verbs[verb]()) ?? null }));
} catch (err) {
  console.log(JSON.stringify({ ok: false, code: err?.code ?? null, message: String(err?.message ?? err).slice(0, 800) }));
}
