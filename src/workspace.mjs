import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from './transcript.mjs';
import { titleOf } from './obsidian.mjs';
import { readJson, writeJson } from './json-file.mjs';

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
// Thread ids: the timestamp names Transcript.defaultFile produces (with an optional -N), or a project-style id.
const THREAD_ID = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d{1,3})?|[a-z0-9][a-z0-9-]{0,39})$/;
// Older chat sessions may have any simple file name (the CLI's --out): accepted in Chats only, never with a leading dot.
const LEGACY_CHAT_ID = /^[\w-][\w.-]{0,99}$/;
const DEFAULT_THREAD_LIMIT = 100;
const CHATS = { id: 'chats', name: 'Chats', folder: null, builtin: true };

export class WorkspaceError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Projects and their thread files under one home folder (~/.entwine by default).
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
    return [{ ...CHATS, folderMissing: false }, ...user.map(described)];
  }

  createProject({ name, folder } = {}) {
    const clean = String(name ?? '').trim();
    if (!clean) throw new WorkspaceError(400, 'a project needs a name');
    checkFolder(folder);
    const projects = this.#read();
    const base = slug(clean);
    let id = base;
    for (let n = 2; id === CHATS.id || projects.some((p) => p.id === id); n++) id = `${base}-${n}`;
    const project = { id, name: clean, folder: String(folder) };
    this.#write([...projects, project]);
    return described(project);
  }

  /** Point a project at another folder; its id, name and threads stay. */
  setFolder(id, folder) {
    if (id === CHATS.id) throw new WorkspaceError(400, 'the Chats project has no folder');
    checkFolder(folder);
    const was = this.#project(id);
    const project = { ...was, folder: String(folder), ...(was.sandbox ? sandboxOn(folder) : {}) };
    this.#write(this.#read().map((p) => (p.id === id ? project : p)));
    return described(project);
  }

  /** Auto on (the default): agents ask only before what can't be undone. Off: before every edit and command. */
  setAuto(id, on) {
    this.#project(id);
    this.#write(this.#read().map(({ ask, ...p }) => (p.id !== id ? { ...p, ...(ask ? { ask } : {}) } : { ...p, ...(on ? {} : { ask: true }) })));
    return { id, auto: Boolean(on) };
  }

  /**
   * Whether agents' commands in the project run in the sandbox (src/sandbox/), and where its folder really
   * is: a command could put a link in the folder's place. Kept here, outside the project, where none can change it.
   */
  setSandbox(id, on) {
    this.#project(id);
    this.#write(this.#read().map((p) => { if (p.id !== id) return p; const { sandbox, sandboxAt, ...rest } = p; return { ...rest, ...(on ? sandboxOn(p.folder) : {}) }; }));
    return { id, sandbox: Boolean(on) };
  }

  removeProject(id) {
    if (id === CHATS.id) throw new WorkspaceError(400, 'the Chats project cannot be removed');
    this.#project(id);
    this.#write(this.#read().filter((p) => p.id !== id));
  }

  /** The newest `limit` threads of a project: names are sorted and cut before any file is read. */
  listThreads(projectId, { limit = DEFAULT_THREAD_LIMIT } = {}) {
    const dir = this.#threadsDir(projectId);
    if (!fs.existsSync(dir)) return [];
    const ok = idPattern(projectId);
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl') && ok(f.slice(0, -6)))
      .map((f) => f.slice(0, -6))
      .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
      .slice(0, limit)
      .map((id) => ({ id, ...summarizeOrUnreadable(path.join(dir, `${id}.jsonl`)) }));
  }

  threadFile(projectId, threadId) {
    if (!idPattern(projectId)(String(threadId ?? ''))) throw new WorkspaceError(400, 'bad thread id');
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

  /** A project by id (404 if unknown). */
  project(id) {
    return this.#project(id);
  }

  /**
   * A new work thread: an agent working in the project's folder. Its first line is a header naming
   * the agent and the session id every task in the thread resumes, so the thread survives restarts.
   */
  newWorkThread(projectId, { agent = 'claude', agents = [agent] } = {}) {
    if (projectId === CHATS.id) throw new WorkspaceError(400, 'work threads need a project folder: pick or add a project');
    const p = this.#project(projectId);
    if (!isDir(p.folder)) throw new WorkspaceError(409, `the folder ${p.folder} is missing: reconnect it before starting work`);
    const sessions = Object.fromEntries(agents.map((a) => [a, crypto.randomUUID()])); // each member resumes its own session
    const [lead] = agents; const sessionId = sessions[lead];
    const { threadId, file } = this.newThreadFile(projectId);
    // a solo thread keeps the header it had before tandem work; a tandem one adds its members and their sessions
    const meta = agents.length > 1 ? { kind: 'work', agent: lead, members: agents, sessions, sessionId } : { kind: 'work', agent: lead, sessionId };
    const header = { id: crypto.randomUUID(), ts: new Date().toISOString(), author: 'thread', text: '', meta };
    fs.appendFileSync(file, JSON.stringify(header) + '\n');
    return { threadId, file, sessionId, agent: lead, agents, sessions };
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

  /** The saved projects. Only a missing registry means "none": anything else unreadable is an error, so it is never overwritten. */
  #read() {
    let list;
    try { list = readJson(this.registryFile); } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw new WorkspaceError(500, e instanceof SyntaxError ? `${this.registryFile} is not valid JSON: fix it or move it aside; nothing was changed` : `can't read ${this.registryFile} (${e.code ?? e.message}); nothing was changed`);
    }
    return Array.isArray(list) ? list.filter((p) => p && PROJECT_ID.test(p.id) && typeof p.name === 'string') : [];
  }

  #write(list) { writeJson(this.registryFile, list); }
}

/** A saved project as the app shows it. */
const described = (p) => ({ ...p, builtin: false, folderMissing: !isDir(p.folder), wholeDrive: isWholeDrive(p.folder), auto: !p.ask, sandbox: p.sandbox === true });
const sandboxOn = (folder) => ({ sandbox: true, sandboxAt: fs.realpathSync.native(folder) });

const idPattern = (projectId) => (id) => THREAD_ID.test(id) || (projectId === CHATS.id && LEGACY_CHAT_ID.test(id));

/** A work thread's members from its header: the list, else the solo agent of a thread made before tandem work. */
export function membersOf(header) {
  const m = header?.meta?.members;
  return Array.isArray(m) && m.length ? m.map(String) : [String(header?.meta?.agent ?? 'claude')];
}

const label = (id) => id.charAt(0).toUpperCase() + id.slice(1);
const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);

const summaries = new Map(); // file -> { mtimeMs, size, summary }: the sidebar asks for every thread each time an agent moves

/** Title (the first question), model-turn count and mtime of a thread file, read again only when the file changed. */
export function summarizeThread(file) {
  const { mtimeMs, size } = fs.statSync(file);
  const had = summaries.get(file);
  if (had?.mtimeMs === mtimeMs && had.size === size) return had.summary;
  const summary = { ...readSummary(file), mtime: mtimeMs };
  summaries.set(file, { mtimeMs, size, summary });
  return summary;
}

/** Torn lines are skipped. */
function readSummary(file) {
  let first = null; let turns = 0; let kind = 'chat'; let members = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e.author === 'thread' && e.meta?.kind === 'work') { kind = 'work'; members = membersOf(e); }
      if (e.author === 'user' && !first) first = e.text;
      // a work thread's tool calls and results are rows, not turns: only the agent's messages count
      if (AGENTS.includes(e.author) && (kind === 'chat' || e.meta?.type === 'agent:text')) turns++;
    } catch { /* a torn line from a crash mid-write */ }
  }
  const empty = kind === 'work' ? `New work for ${listed(members.map(label))}` : 'Empty conversation';
  return { kind, title: first ? titleOf(first, 70) : empty, turns, asked: first !== null };
}

/** A thread's summary, or a placeholder row when its file can't be read (locked or deleted mid-read). */
function summarizeOrUnreadable(file) {
  try {
    return summarizeThread(file);
  } catch (err) {
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch { /* gone */ }
    return { kind: 'chat', title: 'Unreadable thread', turns: 0, mtime, unreadable: err.code ?? 'error' };
  }
}

function slug(name) {
  const s = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return s || 'project';
}

function checkFolder(folder) {
  if (!folder || !path.isAbsolute(String(folder))) throw new WorkspaceError(400, `the folder must be a full path, like ${process.platform === 'win32' ? 'C:\\Users\\you\\code\\app' : '/home/you/code/app'}`);
  if (!isDir(String(folder))) throw new WorkspaceError(400, `no folder at ${folder}`);
}

/** D:\ or /: agents there could reach everything on it. */
export function isWholeDrive(p) {
  const full = path.resolve(String(p ?? ''));
  return full === path.parse(full).root;
}

export function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
