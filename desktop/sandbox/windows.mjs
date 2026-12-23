// The sandbox's one-time setup on Windows, as a process of its own so the app never loads the engine.
// argv: state | install | uninstall | open <JSON list of folders>. Prints one JSON line.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkWindowsSandboxStatusAsync, grantWindowsProfileRead, installWindowsSandboxAsync, resolveSrtWin, uninstallWindowsSandbox, VENDORED_SRT_WIN_EXE } from '@anthropic-ai/sandbox-runtime';

const [verb, list] = process.argv.slice(2);
const srtWin = resolveSrtWin({ path: process.env.ENTWINE_SRT_WIN || VENDORED_SRT_WIN_EXE });
/** Saved logins the engine's own list of hidden folders leaves out. */
const HIDDEN = ['.npmrc', '.yarnrc.yml', '.pypirc', '.m2', '.gradle', 'pip', '.config\\pip', 'AppData\\Roaming\\pip', 'AppData\\Roaming\\NuGet', '.claude', '.claude.json'];
const inProfile = (p) => { const rel = path.relative(os.homedir(), p); return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null; };

const verbs = {
  state: async () => checkWindowsSandboxStatusAsync({ srtWin }),
  install: async () => installWindowsSandboxAsync({ srtWin, allowLoopback: true, elevate: true }),
  uninstall: async () => uninstallWindowsSandbox({ srtWin, elevate: true }),
  open: async () => grantWindowsProfileRead({ srtWin, include: JSON.parse(list).map(inProfile).filter(Boolean), replaceInclusions: true, exclude: HIDDEN.filter((p) => fs.existsSync(path.join(os.homedir(), p))), replaceExclusions: true }),
};
try {
  console.log(JSON.stringify({ ok: true, value: (await verbs[verb]()) ?? null }));
} catch (err) {
  console.log(JSON.stringify({ ok: false, code: err?.code ?? null, message: String(err?.message ?? err).slice(0, 800) }));
}
