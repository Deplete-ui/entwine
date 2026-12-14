import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from './transcript.mjs';
import { titleOf } from './obsidian.mjs';

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
// Thread ids: the timestamp names Transcript.defaultFile produces (with an optional -N), or a project-style id.
const THREAD_ID = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d{1,3})?|[a-z0-9][a-z0-9-]{0,39})$/;
const CHATS = { id: 'chats', name: 'Chats', folder: null, builtin: true };

export class WorkspaceError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Projects and their thread files under one home folder (~/.duet by default).
 * projects.json holds the registry (name and folder per project, never secrets); each project's
 * threads are JSONL files in projects/<id>/threads/. The built-in "chats" project maps to the
 * legacy sessions/ folder, so conversations from before projects existed keep working.
 */
export class Workspace {
  constructor({ home }) {
    this.home = home;
    this.registryFile = path.join(home, 'projects.json');
  }

  listProjects() {
    const user = this.#read().sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return [{ ...CHATS, folderMissing: false }, ...user.map((p) => ({ ...p, builtin: false, folderMissing: !isDir(p.folder) }))];
  }

  createProject({ name, folder } = {}) {
    const clean = String(name ?? '').trim();
    if (!clean) throw new WorkspaceError(400, 'a project needs a name');
    if (!folder || !path.isAbsolute(String(folder))) throw new WorkspaceError(400, 'the folder must be a full path, like C:\\Users\\you\\code\\app');
    if (!isDir(String(folder))) throw new WorkspaceError(400, `no folder at ${folder}`);
    const projects = this.#read();
    const base = slug(clean);
    let id = base;
    for (let n = 2; id === CHATS.id || projects.some((p) => p.id === id); n++) id = `${base}-${n}`;
    const project = { id, name: clean, folder: String(folder) };
    this.#write([...projects, project]);
    return { ...project, builtin: false, folderMissing: false };
  }

  removeProject(id) {
    if (id === CHATS.id) throw new WorkspaceError(400, 'the Chats project cannot be removed');
    this.#project(id);
    this.#write(this.#read().filter((p) => p.id !== id));
  }

  listThreads(projectId) {
    const dir = this.#threadsDir(projectId);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl') && THREAD_ID.test(f.slice(0, -6)))
      .map((f) => ({ id: f.slice(0, -6), kind: 'chat', ...summarizeThread(path.join(dir, f)) }))
      .sort((a, b) => b.id.localeCompare(a.id));
  }

  threadFile(projectId, threadId) {
    if (!THREAD_ID.test(String(threadId ?? ''))) throw new WorkspaceError(400, 'bad thread id');
    return path.join(this.#threadsDir(projectId), `${threadId}.jsonl`);
  }

  /** A fresh thread file name. claim=false only picks the name (the engine creates the file on first write). */
  newThreadFile(projectId, { claim = true } = {}) {
    const dir = this.#threadsDir(projectId);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    let threadId = stamp;
    for (let n = 2; fs.existsSync(path.join(dir, `${threadId}.jsonl`)); n++) threadId = `${stamp}-${n}`;
    const file = path.join(dir, `${threadId}.jsonl`);
    if (claim) fs.writeFileSync(file, '', { flag: 'wx' }); // claim the name now, so a second call in the same second can't reuse it
    return { threadId, file };
  }

  #threadsDir(projectId) {
    if (projectId === CHATS.id) return path.join(this.home, 'sessions');
    this.#project(projectId);
    return path.join(this.home, 'projects', projectId, 'threads');
  }

  #project(id) {
    if (!PROJECT_ID.test(String(id ?? ''))) throw new WorkspaceError(400, 'bad project id');
    const p = this.#read().find((x) => x.id === id);
    if (!p) throw new WorkspaceError(404, 'no such project');
    return p;
  }

  #read() {
    try {
      const list = JSON.parse(fs.readFileSync(this.registryFile, 'utf8'));
      return Array.isArray(list) ? list.filter((p) => p && PROJECT_ID.test(p.id) && typeof p.name === 'string') : [];
    } catch { return []; }
  }

  #write(list) {
    fs.mkdirSync(this.home, { recursive: true });
    const tmp = `${this.registryFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.registryFile);
  }
}

/** Title (the first question), model-turn count and mtime of a thread file; torn lines are skipped. */
export function summarizeThread(file) {
  let first = null; let turns = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e.author === 'user' && !first) first = e.text;
      if (AGENTS.includes(e.author)) turns++;
    } catch { /* a torn line from a crash mid-write */ }
  }
  return { title: first ? titleOf(first, 70) : 'Empty conversation', turns, mtime: fs.statSync(file).mtimeMs };
}

function slug(name) {
  const s = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return s || 'project';
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
