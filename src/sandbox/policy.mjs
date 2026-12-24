// What a sandboxed command may change, read and reach. Pure lists: the engine that enforces them is
// in the desktop app (desktop/sandbox/), and nothing here runs a command but gitDirs.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { commandEnv } from '../agents/command.mjs';
import { isInside } from '../agents/confine.mjs';
import { splitCommand } from '../agents/shell-words.mjs';
import { isWholeDrive } from '../workspace.mjs';

const GIT_MS = 15_000;

/** Reached without a card: where the common package managers and GitHub serve downloads from. */
export const DOMAINS = [
  'registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org',
  'github.com', 'codeload.github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
  'proxy.golang.org', 'sum.golang.org', 'index.crates.io', 'static.crates.io',
];

/** In a git dir: what makes git run programs, or changes where it reads and writes. */
const GIT_RUNS = ['hooks', 'config', 'config.worktree', 'info', 'commondir', 'gitdir'];
const MODULES_DEEP = 4; // how far down .git/modules a submodule's git dir is looked for: its name may have slashes
/** In the working folder: what makes an editor or an agent run programs later. */
const FOLDER_RUNS = ['.claude/settings.json', '.claude/settings.local.json', '.claude/agents', '.claude/commands', '.claude/skills', '.claude/hooks', '.claude/plugins', '.grok', '.cursor', '.mcp.json', '.vscode', '.idea', '.husky', '.gitconfig'];
/** In the user's folder: saved logins, and the browsers' and the system's stores of them. */
const LOGINS = [
  '.ssh', '.aws', '.gnupg', '.azure', '.kube', '.config/gcloud', '.config/gh', '.docker/config.json', '.git-credentials', '.config/git/credentials',
  '.netrc', '.npmrc', '.yarnrc.yml', '.pypirc', '.cargo/credentials.toml', '.claude/.credentials.json', '.claude.json', '.grok/auth.json',
  '.mozilla', '.config/google-chrome', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge', '.local/share/keyrings',
  'Library/Keychains', 'Library/Cookies', 'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox', 'Library/Application Support/BraveSoftware', 'Library/Application Support/Microsoft Edge',
];
/** In entwine's folder: everything but these is hidden from commands. */
const SHARED = ['worktrees', 'sandbox', 'grok-plugins'];

const exists = (p) => fs.existsSync(p);
const inFolder = (dir, names) => names.map((n) => path.join(dir, ...n.split('/')));
const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const subdirs = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)); } catch { return []; } };
/** `<home>/<parts…>`, made where missing. A command may change what is in these folders: a link it left in the place of one is removed, never followed. */
function made(home, ...parts) {
  fs.mkdirSync(home, { recursive: true });
  let at = fs.realpathSync.native(home);
  for (const part of parts) {
    at = path.join(at, part);
    if (lstat(at)?.isSymbolicLink()) fs.unlinkSync(at);
    if (!lstat(at)) fs.mkdirSync(at, { recursive: true });
  }
  return at;
}
/**
 * What git looks for in a git dir and doesn't find, put there so that it changes nothing: then it can
 * be denied like the rest, and a command never gets to be first. A `commondir` of "." is the dir itself.
 */
function fill(dir) {
  try {
    for (const name of ['hooks', 'info']) fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, 'commondir'), '.\n', { flag: 'wx' });
  } catch { /* there already; or not ours to write, and then it is watched */ }
}
/** The git dirs of a repo's submodules, under its own. */
function submodules(dir, deep = MODULES_DEEP) {
  if (!deep) return [];
  return subdirs(dir).flatMap((d) => (exists(path.join(d, 'HEAD')) ? [d, ...submodules(path.join(d, 'modules'), deep - 1)] : submodules(d, deep - 1)));
}
/** `p` with links resolved, even when its last parts don't exist yet. */
function real(p) {
  try { return fs.realpathSync.native(p); } catch { /* not there: its parent may be */ }
  const parent = path.dirname(p);
  return parent === p ? p : path.join(real(parent), path.basename(p));
}

/** The git dir of `cwd`, the one its repo's worktrees share, and where its hooks are; or null outside git. */
export function gitDirs(cwd) {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--git-path', 'hooks'], { cwd, env: commandEnv(), windowsHide: true, timeout: GIT_MS, encoding: 'utf8' }, (err, out) => {
      if (err) { resolve(null); return; }
      const [gitDir, commonDir, hooks] = out.trim().split(/\r?\n/).map(real);
      resolve({ gitDir, commonDir, hooks });
    });
  });
}

/** Why a project's folder can't have the sandbox, or null. `engineFiles`: what the sandbox itself runs from. */
export function whyNot({ folder, userHome, home, engineFiles = [] }) {
  if (isWholeDrive(folder)) return 'this folder is a whole drive';
  const at = real(folder);
  if (isInside(at, real(userHome))) return 'this folder holds your whole user folder';
  const data = real(home);
  if (isInside(at, data) || isInside(data, at) || engineFiles.some((f) => isInside(at, real(f)))) return "entwine's own files are in this folder";
  return null;
}

/** Temp and package caches go to entwine's folder: the user's own may not be writable, and are never shared with a command. */
function folderEnv(tmp, cache) {
  const at = (name) => path.join(cache, name);
  return {
    TMP: tmp, TEMP: tmp, TMPDIR: tmp, TMPPREFIX: path.join(tmp, 'zsh'), // the last: zsh keeps the text of a here document (<<EOF) there, in /tmp otherwise
    npm_config_cache: at('npm'), npm_package_config_node_gyp_devdir: at('node-gyp'), npm_config_userconfig: path.join(tmp, 'npmrc'), YARN_CACHE_FOLDER: at('yarn'), COREPACK_HOME: at('corepack'), BUN_INSTALL_CACHE_DIR: at('bun'), DENO_DIR: at('deno'),
    PIP_CACHE_DIR: at('pip'), UV_CACHE_DIR: at('uv'), CARGO_HOME: at('cargo'), GOCACHE: at('go-build'), GOMODCACHE: at('go-mod'), NUGET_PACKAGES: at('nuget'), GRADLE_USER_HOME: at('gradle'),
  };
}

/**
 * The lists for one agent's commands in `cwd`. `git`: from gitDirs. `project` and `agent` name its
 * cache and temp folders under entwine's `home`. `hide`: more paths commands may not read.
 * `watch` (Windows and Linux): denied paths that don't exist yet. The engine there would put an empty
 * file in their place, so entwine looks for them itself (watch.mjs).
 */
export function sandboxPolicy({ cwd, git, project, agent, home, userHome, platform = process.platform, hide = [] }) {
  const folder = fs.realpathSync.native(cwd);
  const tmp = made(home, 'sandbox', 'tmp', createHash('sha256').update(`${project}/${agent}`).digest('hex').slice(0, 10)); // short: programs put sockets in there, and a socket's path may have about 100 characters
  const cache = made(home, 'sandbox', 'cache', project);
  const gits = git ? [...new Set([git.gitDir, git.commonDir])] : [];
  const pointer = path.join(folder, '.git');
  const refusesNew = platform === 'darwin'; // the only one that can refuse a file that doesn't exist and leave no trace of it
  const modules = git ? submodules(path.join(git.commonDir, 'modules')) : [];
  if (git && !refusesNew) for (const d of [git.commonDir, ...modules]) fill(d);
  const denied = [
    ...[...gits, ...(git ? subdirs(path.join(git.commonDir, 'worktrees')) : []), ...modules].flatMap((d) => inFolder(d, GIT_RUNS)),
    ...(gits.includes(pointer) ? [] : [pointer]), // a worktree's .git file says which git dir it uses; and no repo starts here unasked (startsRepo)
    ...(git?.hooks && isInside(folder, git.hooks) ? [git.hooks] : []), // core.hooksPath may name a folder of the project
    ...inFolder(folder, FOLDER_RUNS),
  ].filter((p, i, all) => all.indexOf(p) === i);
  const windows = platform === 'win32';
  const data = real(home);
  const ours = exists(data) ? fs.readdirSync(data).filter((n) => !SHARED.includes(n)).map((n) => path.join(data, n)) : [];
  return {
    cwd: folder,
    allowWrite: [...new Set([folder, ...gits, tmp, cache])],
    denyWrite: refusesNew ? denied : denied.filter(exists),
    watch: refusesNew ? [] : denied.filter((p) => !exists(p) && real(p) === p), // where a link of the user's leads is not a command's to change anyway
    // On Windows commands run as another user, who can read nothing in the user's folder that the setup didn't open.
    denyRead: windows ? [] : [...inFolder(real(userHome), LOGINS), ...ours, ...hide.map(real)].filter(exists),
    domains: DOMAINS,
    env: { ...folderEnv(tmp, cache), NODE_USE_ENV_PROXY: '1' }, // without it Node's own fetch doesn't look for the engine's proxy, the only way out
  };
}

const programOf = (word = '') => path.win32.basename(word).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
const SSH_REMOTE = /^(?:ssh:\/\/|git\+ssh:\/\/|[\w.-]+@[\w.-]+:)/;
const REGISTRY = ['publish', 'unpublish', 'deprecate', 'dist-tag', 'login', 'logout', 'adduser', 'token', 'owner', 'access', 'org', 'team', 'whoami'];

function gitSubcommand(args) {
  for (let i = 0; i < args.length; i++) {
    if (GIT_VALUE_FLAGS.has(args[i])) i++;
    else if (!args[i].startsWith('-')) return args[i];
  }
  return '';
}

/** Whether `command` makes the folder it runs in a git repo, whose hooks and config decide what later runs: that takes a yes, and runs outside. */
export function startsRepo(command, shell = 'sh') {
  return splitCommand(command, shell).segments.some(({ words: [first, ...args] }) => {
    if (programOf(first) !== 'git') return false;
    const verb = gitSubcommand(args); const after = args.slice(args.indexOf(verb) + 1);
    const places = after.filter((a, i) => !a.startsWith('-') && !['-b', '--initial-branch', '--template', '--separate-git-dir', '--object-format'].includes(after[i - 1]));
    return verb === 'init' ? !places.length || places[0] === '.' : verb === 'clone' && places[1] === '.';
  });
}

/**
 * Whether `command` can only work with the user's saved logins, which a sandboxed command can't
 * read: it runs outside instead, and only after the user allowed exactly this command.
 */
export function needsSignIn(command, shell = 'sh') {
  return splitCommand(command, shell).segments.some(({ words: [first, ...args] }) => {
    const name = programOf(first);
    if (name === 'git') return gitSubcommand(args) === 'push' || args.some((a) => SSH_REMOTE.test(a));
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) return REGISTRY.includes(args.find((a) => !a.startsWith('-')));
    if (['docker', 'podman'].includes(name)) return ['push', 'login'].includes(args.find((a) => !a.startsWith('-')));
    return ['gh', 'ssh', 'scp', 'sftp', 'twine'].includes(name);
  });
}
