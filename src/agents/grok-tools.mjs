// The file tools the hub runs for an API-driven agent (Grok), with Claude Code's names and input
// fields so approval cards, "Always" rules and file-change rows treat both lanes alike. Every path
// goes through resolveInside first; every result is bounded. `Bash` is defined here but run by
// command.mjs. Results are { text, isError }; nothing here throws.
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Worker } from 'node:worker_threads';
import { resolveInside } from './confine.mjs';

const WIN = process.platform === 'win32';
export const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'LS']);

const READ_LINES = 2000;
const READ_CHARS = 256 * 1024;
const LINE_CHARS = 2000;
const MATCH_CAP = 200;
const LS_CAP = 500;
const GREP_FILE_MAX = 1024 * 1024;
const GREP_TOTAL_MAX = 64 * 1024 * 1024;
const WALK_MAX = 50_000; // entries looked at by one Glob or Grep
const GREP_MS = 15_000; // a Grep still running after this is stopped
const GREP_LINE = 4000; // characters of a line a pattern is tested against
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const REACHES_OUT = /^([a-zA-Z]:)?[\\/]|(^|[\\/])\.\.([\\/]|$)/;

const fn = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });

/** The OpenAI-style `tools` array sent with every request. */
export const TOOL_DEFS = [
  fn('Read', 'Read a text file in the project folder, with line numbers. Up to 2000 lines per call; use offset to read on.',
    { file_path: str('Path of the file, relative to the project folder'), offset: num('First line to read, from 1'), limit: num('How many lines (at most 2000)') }, ['file_path']),
  fn('Write', 'Create or overwrite a file in the project folder.',
    { file_path: str('Path of the file, relative to the project folder'), content: str('The whole new content') }, ['file_path', 'content']),
  fn('Edit', 'Replace text in a file. old_string must appear exactly once unless replace_all is true.',
    { file_path: str('Path of the file'), old_string: str('Exact text to replace'), new_string: str('Replacement text'), replace_all: { type: 'boolean', description: 'Replace every occurrence' } }, ['file_path', 'old_string', 'new_string']),
  fn('Bash', 'Run a shell command in the project folder (cmd.exe on Windows, sh elsewhere). Output is capped; runs stop after 120 s.',
    { command: str('The command line'), description: str('What it does, in a few words') }, ['command']),
  fn('Glob', 'Find files by glob pattern (**, *, ?, {a,b}), relative to path. Skips .git and node_modules.',
    { pattern: str('Glob pattern, e.g. src/**/*.js'), path: str('Folder to search from (default: the project folder)') }, ['pattern']),
  fn('Grep', 'Search file contents with a JavaScript regular expression. Output: path:line:text.',
    { pattern: str('Regular expression'), path: str('File or folder to search (default: the project folder)'), glob: str('Only files matching this glob, e.g. *.js'), '-i': { type: 'boolean', description: 'Ignore case' } }, ['pattern']),
  fn('WebSearch', 'Search the web and get a short answer with sources. Costs a few cents.', { query: str('What to find out, as a full question') }, ['query']),
  fn('LS', 'List a folder. Folders end with /.', { path: str('Folder (default: the project folder)') }, []),
];

class ToolInputError extends Error {}
const need = (input, field) => {
  const v = input?.[field];
  if (typeof v !== 'string' || (field !== 'content' && field !== 'new_string' && !v)) throw new ToolInputError(`${field} is required (a string)`);
  return v;
};
const ok = (text) => ({ text, isError: false });
const fail = (text) => ({ text, isError: true });
const relOf = (root, full) => path.relative(fs.realpathSync.native(root), full).split(path.sep).join('/') || '.';
const posInt = (v, dflt) => (Number.isInteger(v) && v > 0 ? v : dflt);

/** A glob pattern as an anchored RegExp over '/'-separated relative paths. */
export function globToRegExp(glob) {
  let re = '';
  let inBrace = false;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/' || glob[i + 2] === '\\') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') { re += '(?:'; inBrace = true; }
    else if (c === '}' && inBrace) { re += ')'; inBrace = false; }
    else if (c === ',' && inBrace) re += '|';
    else if (c === '/' || c === '\\') re += '/';
    else re += c.replace(/[.+^$()|[\]{}]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, WIN ? 'i' : '');
}

/** Files under `base`, depth first, never through links, skipping .git and node_modules below it. */
function* walk(base, state) {
  const stack = [base];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => (a.name < b.name ? 1 : -1)); // popped in name order
    for (const d of entries) {
      if (++state.seen > WALK_MAX) { state.cut = true; return; }
      const full = path.join(dir, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name)) stack.push(full); } else if (d.isFile()) yield full;
    }
  }
}

const isBinary = (buf) => buf.includes(0);
function head(file, n = 8192) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(n); return b.subarray(0, fs.readSync(fd, b, 0, n, 0)); } finally { fs.closeSync(fd); }
}

const CHUNK = 64 * 1024;

/**
 * The file's lines, each cut to `keep` characters (`long` says it was cut), read in chunks so a
 * huge line is never held whole (readline would buffer it, and past ~512 MB throw).
 */
async function* cappedLines(file, keep) {
  const fh = await fs.promises.open(file, 'r');
  const decoder = new StringDecoder('utf8');
  const buf = Buffer.alloc(CHUNK);
  let cur = ''; let long = false;
  function* feed(text) {
    for (let pos = 0; ;) {
      const nl = text.indexOf('\n', pos);
      const piece = text.slice(pos, nl === -1 ? text.length : nl);
      if (!long) {
        const room = keep - cur.length;
        if (piece.length > room) { cur += piece.slice(0, room); long = true; } else cur += piece;
      }
      if (nl === -1) return;
      yield { text: cur.replace(/\r$/, ''), long };
      cur = ''; long = false; pos = nl + 1;
    }
  }
  try {
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, null);
      if (!bytesRead) break;
      yield* feed(decoder.write(buf.subarray(0, bytesRead)));
    }
    yield* feed(decoder.end());
    if (cur || long) yield { text: cur.replace(/\r$/, ''), long };
  } finally {
    await fh.close();
  }
}

async function read(root, input) {
  const file = resolveInside(root, need(input, 'file_path'));
  if (fs.statSync(file).isDirectory()) return fail(`${input.file_path} is a folder: use LS to list it`);
  if (isBinary(head(file))) return fail(`${input.file_path} looks like a binary file: not shown`);
  const offset = posInt(input.offset, 1);
  const limit = Math.min(posInt(input.limit, READ_LINES), READ_LINES);
  const out = [];
  let n = 0; let size = 0; let note = '';
  for await (const line of cappedLines(file, LINE_CHARS)) {
    n++;
    if (n < offset) continue;
    if (out.length >= limit) { note = `[truncated: more lines follow; read on with offset ${n}]`; break; }
    const row = `${String(n).padStart(6)}\t${line.text}${line.long ? '…' : ''}`;
    if (size + row.length + 1 > READ_CHARS) { note = `[truncated at 256 KB; read on with offset ${n}]`; break; }
    out.push(row); size += row.length + 1;
  }
  if (!out.length) return ok(n === 0 ? '(empty file)' : `(the file has ${n} lines; offset ${offset} is past the end)`);
  return ok([...out, ...(note ? [note] : [])].join('\n'));
}

function write(root, input) {
  const file = resolveInside(root, need(input, 'file_path'));
  const content = need(input, 'content');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return ok(`Wrote ${Buffer.byteLength(content)} bytes to ${relOf(root, file)}`);
}

function edit(root, input) {
  const file = resolveInside(root, need(input, 'file_path'));
  let from = need(input, 'old_string');
  let to = need(input, 'new_string');
  if (from === to) return fail('old_string and new_string are the same');
  const rel = relOf(root, file);
  const raw = fs.readFileSync(file);
  if (!isUtf8(raw)) return fail(`${rel} is not UTF-8 text: saving an edit would damage the rest of it`);
  const text = raw.toString('utf8');
  if (/\r\n/.test(text) && (!text.includes(from) || !/(?<!\r)\n/.test(text))) [from, to] = [from, to].map((s) => s.replace(/\r?\n/g, '\r\n')); // Read shows lines without their \r
  const count = text.split(from).length - 1;
  if (count === 0) return fail(`old_string was not found in ${rel}`);
  if (count > 1 && !input.replace_all) return fail(`old_string appears ${count} times in ${rel}: include more context to make it unique, or set replace_all`);
  fs.writeFileSync(file, input.replace_all ? text.split(from).join(to) : text.replace(from, () => to));
  return ok(`Edited ${rel} (${input.replace_all ? count : 1} replacement${(input.replace_all ? count : 1) === 1 ? '' : 's'})`);
}

const folder = (root, p) => {
  const dir = resolveInside(root, p ?? '.');
  if (!fs.statSync(dir).isDirectory()) throw new ToolInputError(`${p} is not a folder`);
  return dir;
};
const capped = (lines, total, what, cut) => [
  ...lines,
  ...(total > lines.length ? [`[and ${total - lines.length} more ${what}: narrow the search]`] : []),
  ...(cut ? ['[stopped early: too many files to look through; search a smaller folder]'] : []),
].join('\n');

function glob(root, input) {
  const pattern = need(input, 'pattern');
  if (REACHES_OUT.test(pattern)) return fail('the pattern must be relative and stay inside the project folder (no leading / or drive, no ..)');
  const base = folder(root, input.path);
  const re = globToRegExp(pattern);
  const state = { seen: 0, cut: false };
  const hits = []; let total = 0;
  for (const f of walk(base, state)) {
    if (!re.test(path.relative(base, f).split(path.sep).join('/'))) continue;
    if (++total <= MATCH_CAP) hits.push(relOf(root, f));
  }
  return ok(total ? capped(hits, total, 'files', state.cut) : '(no files match)');
}

/** Grep on this thread. Run it through grep() (a worker) from the hub: a pattern can take minutes. */
export function grepSync(root, input) {
  try { return grepOnce(root, input); } catch (err) { return fail(err.message); }
}

function grepOnce(root, input) {
  let re;
  try { re = new RegExp(need(input, 'pattern'), input['-i'] ? 'i' : ''); } catch (err) {
    if (err instanceof ToolInputError) throw err;
    return fail(`invalid regular expression: ${err.message}`);
  }
  const target = resolveInside(root, input.path ?? '.');
  const only = typeof input.glob === 'string' && input.glob ? globToRegExp(input.glob) : null;
  const onlyName = only && !/[\\/]/.test(input.glob);
  const state = { seen: 0, cut: false };
  const files = fs.statSync(target).isDirectory() ? walk(target, state) : [target];
  const base = fs.statSync(target).isDirectory() ? target : path.dirname(target);
  const hits = []; let total = 0; let scanned = 0;
  for (const f of files) {
    if (only && !only.test(onlyName ? path.basename(f) : path.relative(base, f).split(path.sep).join('/'))) continue;
    let buf;
    try { if (fs.statSync(f).size > GREP_FILE_MAX) continue; buf = fs.readFileSync(f); } catch { continue; }
    if (isBinary(buf)) continue;
    if ((scanned += buf.length) > GREP_TOTAL_MAX) { state.cut = true; break; }
    const rel = relOf(root, f);
    buf.toString('utf8').split(/\r?\n/).forEach((line, i) => {
      if (!re.test(line.length > GREP_LINE ? line.slice(0, GREP_LINE) : line)) return;
      if (++total <= MATCH_CAP) hits.push(`${rel}:${i + 1}:${line.length > 300 ? `${line.slice(0, 300)}…` : line}`);
    });
  }
  return ok(total ? capped(hits, total, 'matches', state.cut) : '(no matches)');
}

function ls(root, input) {
  const dir = folder(root, input?.path);
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  if (!entries.length) return ok('(empty folder)');
  const shown = entries.slice(0, LS_CAP).map((d) => (d.isSymbolicLink() ? `${d.name}@` : d.isDirectory() ? `${d.name}/` : d.name));
  return ok(capped(shown, entries.length, 'entries', false));
}

/** Grep in a worker thread, ended by its deadline or by `signal` (Stop) without blocking the hub. */
function grep(root, input, { signal, grepTimeoutMs = GREP_MS } = {}) {
  if (signal?.aborted) return Promise.resolve(fail('the search was stopped'));
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./grep-worker.mjs', import.meta.url), { workerData: { root, input }, execArgv: [] } /* not the parent's flags (Electron's, --input-type) */);
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      resolve(r);
    };
    const secs = grepTimeoutMs / 1000;
    const timer = setTimeout(() => finish(fail(`the search took longer than ${secs} s and was stopped: narrow the pattern or the path`)), grepTimeoutMs);
    const onAbort = () => finish(fail('the search was stopped'));
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', finish);
    worker.once('error', (err) => finish(fail(`the search failed: ${err.message}`)));
    worker.once('exit', (code) => finish(fail(`the search ended without a result (exit ${code})`)));
  });
}

const TOOLS = { Read: read, Write: write, Edit: edit, Glob: glob, Grep: grep, LS: ls };

/** Run one file tool in the project folder `root`. Never throws: problems are error results. `opts.signal` stops a Grep. */
export async function runFileTool(root, name, input = {}, opts = {}) {
  const tool = TOOLS[name];
  if (!tool) return fail(name === 'Bash' ? 'Bash runs through runCommand' : `unknown tool ${name}`);
  try {
    return await tool(root, input && typeof input === 'object' ? input : {}, opts);
  } catch (err) {
    return fail(err.message);
  }
}
