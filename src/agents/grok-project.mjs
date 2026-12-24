// The project's own instructions, rules, skills, commands and helpers, as text for Grok. Grok Build
// would only load them together with the project's hooks and MCP servers, which start programs by
// themselves; as text they can't, whatever a project says about itself.
import fs from 'node:fs';
import path from 'node:path';
import { resolveInside } from './confine.mjs';

const INSTRUCTIONS = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md', 'AGENTS.md'];
const VENDORS = ['.claude', '.grok', '.agents'];
const TEXT_CHARS = 60_000;
const LIST_CHARS = 20_000;
const ABOUT_CHARS = 400;
const KINDS = [
  ['skills', "The project's skills. When one fits the task or the user names it, read its file and follow it"],
  ['commands', "The project's commands. When the user names one, read its file and do what it says"],
  ['agents', "The project's helpers. To use one, give a helper the text of its file along with the job"],
];

/** The folders whose instructions hold in `cwd`: from the top of its repository (or itself) down to it. */
function foldersFor(cwd) {
  const up = [cwd];
  for (;;) {
    const at = up[0];
    if (fs.existsSync(path.join(at, '.git'))) return up;
    const above = path.dirname(at);
    if (above === at) return [cwd];
    up.unshift(above);
  }
}

/** The text of a file really inside `root`, or null: a link must not bring in the user's other files. */
function textIn(root, file) {
  try {
    const real = resolveInside(root, file);
    return fs.statSync(real).isFile() ? fs.readFileSync(real, 'utf8').trim() : null;
  } catch { return null; }
}
const filesIn = (dir, wanted) => {
  try { return fs.readdirSync(dir, { recursive: true }).filter(wanted).sort().map((f) => path.join(dir, f)); } catch { return []; }
};

/** `name` or `description` from the head of a skill, command or helper, as one line. */
function about(text, key) {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const said = new RegExp(`^${key}:[ \\t]*(.*(?:\\r?\\n[ \\t]+.*)*)`, 'm').exec(head)?.[1] ?? '';
  return said.replace(/^[>|][+-]?\s/, '').replace(/\s+/g, ' ').trim().replace(/^(["'])(.*)\1$/, '$2').slice(0, ABOUT_CHARS);
}

function listOf(kind, root, folders) {
  const wanted = kind === 'skills' ? (f) => /^[^\\/]+[\\/]SKILL\.md$/.test(f) : (f) => f.endsWith('.md');
  return folders.flatMap((at) => VENDORS.flatMap((v) => filesIn(path.join(at, v, kind), wanted))).flatMap((file) => {
    const text = textIn(root, file);
    if (!text) return [];
    const name = about(text, 'name') || (kind === 'skills' ? path.basename(path.dirname(file)) : path.basename(file, '.md'));
    return [`- ${name}: ${about(text, 'description') || 'no description'} (${file})`];
  });
}

/** Add items while they fit; say how many did not. */
function fit(items, room, what) {
  let size = 0; const kept = items.filter((s) => { size += s.length; return size <= room; });
  return kept.length < items.length ? [...kept, `(${items.length - kept.length} more ${what} left out: too long)`] : kept;
}

/** Everything above for a task in `cwd`. */
export function projectText(cwd) {
  const folders = foldersFor(path.resolve(cwd)); const root = folders[0];
  const files = folders.flatMap((at) => [...INSTRUCTIONS.map((f) => path.join(at, f)), ...filesIn(path.join(at, '.claude', 'rules'), (f) => f.endsWith('.md'))]);
  const seen = new Set(); // CLAUDE.md and AGENTS.md often say the same
  const texts = files.flatMap((file) => {
    const text = textIn(root, file);
    if (!text || seen.has(text)) return [];
    seen.add(text);
    return [`<instructions file="${file}">\n${text}\n</instructions>`];
  });
  return [
    texts.length ? `The project's instructions, also given to the other agents:\n\n${fit(texts, TEXT_CHARS, 'files').join('\n\n')}` : '',
    ...KINDS.map(([kind, how]) => { const list = listOf(kind, root, folders); return list.length ? `${how}:\n${fit(list, LIST_CHARS, kind).join('\n')}` : ''; }),
    'Other folders may have a CLAUDE.md or AGENTS.md of their own: read it before you change files there.',
  ].filter(Boolean).join('\n\n');
}
