// What a sandboxed command may change, read and reach. Pure lists: the engine that enforces them is
// in the desktop app (desktop/sandbox/), and nothing here runs a command but gitDirs.
import { execFile } from 'node:child_process';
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

/** In a git dir: what makes git run programs, or changes where it writes. */
const GIT_RUNS = ['hooks', 'config', 'config.worktree', 'info'];
/** In the working folder: what makes an editor or an agent run programs later. */
const FOLDER_RUNS = ['.claude/settings.json', '.claude/settings.local.json', '.claude/agents', '.claude/commands', '.claude/skills', '.claude/hooks', '.mcp.json', '.vscode', '.idea', '.husky'];
/** In the user's folder: saved logins, and the browsers' and the system's stores of them. */
const LOGINS = [
  '.ssh', '.aws', '.gnupg', '.azure', '.kube', '.config/gcloud', '.config/gh', '.docker/config.json', '.git-credentials', '.config/git/credentials',
  '.netrc', '.npmrc', '.yarnrc.yml', '.pypirc', '.cargo/credentials.toml', '.claude/.credentials.json', '.claude.json',
  '.mozilla', '.config/google-chrome', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge', '.local/share/keyrings',
  'Library/Keychains', 'Library/Cookies', 'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox', 'Library/Application Support/BraveSoftware', 'Library/Application Support/Microsoft Edge',
];
/** In entwine's folder: everything but these is hidden from commands. */
const SHARED = ['worktrees', 'sandbox'];

const exists = (p) => fs.existsSync(p);
const inFolder = (dir, names) => names.map((n) => path.join(dir, ...n.split('/')));
const made = (dir) => { fs.mkdirSync(dir, { recursive: true }); return fs.realpathSync.native(dir); };
/** `p` with links resolved, even when its last parts don't exist yet. */
function real(p) {
  try { return fs.realpathSync.native(p); } catch { /* not there: its parent may be */ }
  const parent = path.dirname(p);
  return parent === p ? p : path.join(real(parent), path.basename(p));
}

/** The git dir of `cwd` and the one its repo's worktrees share, or null outside git. */
export function gitDirs(cwd) {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { cwd, env: commandEnv(), windowsHide: true, timeout: GIT_MS, encoding: 'utf8' }, (err, out) => {
      if (err) { resolve(null); return; }
      const [gitDir, commonDir] = out.trim().split(/\r?\n/).map(real);
      resolve({ gitDir, commonDir });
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
    TMP: tmp, TEMP: tmp, TMPDIR: tmp,
    npm_config_cache: at('npm'), npm_config_devdir: at('node-gyp'), npm_config_userconfig: path.join(tmp, 'npmrc'), YARN_CACHE_FOLDER: at('yarn'), COREPACK_HOME: at('corepack'), BUN_INSTALL_CACHE_DIR: at('bun'), DENO_DIR: at('deno'),
    PIP_CACHE_DIR: at('pip'), UV_CACHE_DIR: at('uv'), CARGO_HOME: at('cargo'), GOCACHE: at('go-build'), GOMODCACHE: at('go-mod'), NUGET_PACKAGES: at('nuget'), GRADLE_USER_HOME: at('gradle'),
  };
}

/**
 * The lists for one agent's commands in `cwd`. `git`: from gitDirs. `project` and `task` name its
 * cache and temp folders under entwine's `home`. `hide`: more paths commands may not read.
 * `watch` (Windows): denied paths that don't exist yet. The engine there would create an empty file
 * in their place, so they are checked after each command instead.
 */
export function sandboxPolicy({ cwd, git, project, task, home, userHome, platform = process.platform, hide = [] }) {
  const folder = fs.realpathSync.native(cwd);
  const tmp = made(path.join(home, 'sandbox', 'tmp', project, task));
  const cache = made(path.join(home, 'sandbox', 'cache', project));
  const gits = git ? [...new Set([git.gitDir, git.commonDir])] : [];
  const pointer = path.join(folder, '.git');
  const denied = [
    ...gits.flatMap((d) => inFolder(d, GIT_RUNS)),
    ...(git && !gits.includes(pointer) && exists(pointer) ? [pointer] : []), // a worktree's .git file says which git dir it uses
    ...inFolder(folder, FOLDER_RUNS),
  ];
  const windows = platform === 'win32';
  const data = real(home);
  const ours = exists(data) ? fs.readdirSync(data).filter((n) => !SHARED.includes(n)).map((n) => path.join(data, n)) : [];
  return {
    cwd: folder,
    allowWrite: [...new Set([folder, ...gits, tmp, cache])],
    denyWrite: windows ? denied.filter(exists) : denied,
    watch: windows ? denied.filter((p) => !exists(p)) : [],
    // On Windows commands run as another user, who can read nothing in the user's folder that the setup didn't open.
    denyRead: windows ? [] : [...inFolder(real(userHome), LOGINS), ...ours, ...hide.map(real)].filter(exists),
    domains: DOMAINS,
    env: folderEnv(tmp, cache),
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
