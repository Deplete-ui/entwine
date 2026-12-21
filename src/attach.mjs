// Files in chats: "@path" in a message attaches that file of the project to the conversation, the
// same text for both models. Chats have no tools, so this is how they see code. Only files inside
// the project folder, only text, never ones that hold secrets.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveInside } from './agents/confine.mjs';

const FILE_CHARS = 100_000;
const TOTAL_CHARS = 150_000;
const MENTION = /(?<![\w.@/\\])@(?:"([^"\n]+)"|([^\s"'`<>|,;]+))/g;
const LOOKS_LIKE_FILE = /\.(?:[cm]?[jt]sx?|json|md|txt|css|scss|html?|py|rb|go|rs|java|kt|swift|cs|cpp|c|h|php|sh|ps1|ya?ml|toml|sql|xml|csv|vue|svelte|log)$/i;
const SECRET_NAME = /^(\.env(\..*)?|\.envrc|.*\.tfvars(\.json)?|.*\.tfstate(\..*)?|.*adminsdk.*\.json|service[-_]?account.*\.json|.*\.(pem|key|p12|pfx|jks|keystore|kdbx)|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials(\..*)?|secrets?\.[^.]+)$/i;
const SECRET_TEXT = /sk-ant-[\w-]{20,}|xai-[\w-]{20,}|\bsk-(?:proj-)?[\w-]{32,}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_\w{30,}|\bgithub_pat_\w{20,}|:\/\/[^\s/:@]+:(?!(?:password|passwd|pass|pwd|postgres|secret|root|x+)@)[^\s/@$<{]{3,}@|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', 'target', '$RECYCLE.BIN', 'System Volume Information']);
const WALK_ENTRIES = 20_000;
const WALK_MS = 1500;
const LIST_FOR_MS = 15_000;
const n = (v) => v.toLocaleString('en-US');

export class AttachError extends Error { constructor(message) { super(message); this.status = 400; } }

/** The paths a message names with @, in order, once each. `sure` when it can only mean a file. */
export function mentionedPaths(text) {
  const seen = new Map();
  for (const [, quoted, bare] of String(text).matchAll(MENTION)) {
    const p = quoted ?? bare.replace(/[.:!?)\]}]+$/, '');
    if (p && !seen.has(p)) seen.set(p, { path: p, sure: quoted !== undefined || LOOKS_LIKE_FILE.test(p) });
  }
  return [...seen.values()];
}

/** One file's text, or an AttachError saying why it can't be sent. */
function readText(p, full, size) {
  if (SECRET_NAME.test(path.basename(full)) || SECRET_NAME.test(path.basename(p))) throw new AttachError(`${p} looks like it holds secrets, so entwine won't send it to the models`);
  const tooLong = new AttachError(`${p} is too long to attach (at most ${n(FILE_CHARS)} characters): paste the part that matters`);
  if (size > FILE_CHARS * 4) throw tooLong;
  const raw = fs.readFileSync(full);
  if (raw.includes(0)) throw new AttachError(`${p} isn't a text file, so it can't be attached`);
  const text = raw.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (text.length > FILE_CHARS) throw tooLong;
  if (SECRET_TEXT.test(text)) throw new AttachError(`${p} contains something that looks like a key, so entwine won't send it to the models`);
  return text;
}

/** The files a message attaches: `[{ path, text, hash }]`. Throws an AttachError (nothing is sent) when a named file can't be attached. */
export function readAttachments(folder, message) {
  const out = [];
  for (const { path: p, sure } of mentionedPaths(message)) {
    let full; let stat;
    try {
      full = resolveInside(folder, p);
      stat = fs.statSync(full);
    } catch (err) {
      if (sure) throw new AttachError(err.code === 'ENOENT' ? `there is no file ${p} in this project, so nothing was sent` : `${p} can't be attached: ${err.message}`);
      continue; // @claude, @types/node, a handle…
    }
    if (!stat.isFile()) { if (sure) throw new AttachError(`${p} is a folder: name a file in it`); continue; }
    const rel = path.relative(fs.realpathSync.native(folder), full).split(path.sep).join('/');
    if (rel.toLowerCase().split('/').includes('.git')) throw new AttachError(`${p} is one of git's own files, which can hold passwords, so entwine won't send it`);
    if (out.some((f) => f.path === rel)) continue;
    const text = readText(p, full, stat.size);
    out.push({ path: rel, text, hash: crypto.createHash('sha256').update(text).digest('hex') });
    if (out.reduce((sum, f) => sum + f.text.length, 0) > TOTAL_CHARS) throw new AttachError(`those files are too long together (at most ${n(TOTAL_CHARS)} characters)`);
  }
  return out;
}

/** File names to offer while the user types @: a bounded walk, kept a few seconds so typing stays quick. */
export class FileFinder {
  #lists = new Map(); // folder -> { at, files }

  async find(folder, query, { limit = 10 } = {}) {
    const q = String(query ?? '').toLowerCase().replace(/\\/g, '/');
    const score = (f) => { const p = f.toLowerCase(); const base = p.slice(p.lastIndexOf('/') + 1); return base.startsWith(q) ? 0 : base.includes(q) ? 1 : p.includes(q) ? 2 : 9; };
    return (await this.#list(folder)).map((f) => [score(f), f]).filter(([s]) => s < 9)
      .sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || (a[1] < b[1] ? -1 : 1)).slice(0, limit).map(([, f]) => f);
  }

  #list(folder) {
    const had = this.#lists.get(folder);
    if (had && Date.now() - had.at < LIST_FOR_MS) return had.files;
    const files = walk(folder);
    this.#lists = new Map([[folder, { at: Date.now(), files }]]); // only the open project's
    return files;
  }
}

async function walk(folder) {
  const files = []; const queue = ['']; const end = Date.now() + WALK_MS;
  let seen = 0;
  while (queue.length && seen < WALK_ENTRIES && Date.now() < end) { // nearest folders first
    const dir = queue.shift();
    let entries;
    try { entries = await fs.promises.readdir(path.join(folder, dir), { withFileTypes: true }); } catch { continue; } // unreadable: leave it out
    for (const e of entries) {
      seen++;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) queue.push(rel); } else if (e.isFile() && !SECRET_NAME.test(e.name)) files.push(rel);
    }
  }
  return files;
}
