// What Auto knows about commands: which programs are ordinary work, and which of their options
// delete, overwrite, discard, send out or reach outside the project. A rule answers null (fine) or
// { why, loss }: `loss` marks what can't be undone. Unknown programs always ask.
import fs from 'node:fs';
import path from 'node:path';
import { isGuarded, resolveInside } from './confine.mjs';
import { globToRegExp } from './grok-tools.mjs';
import { splitCommand } from './shell-words.mjs';

const WIN = process.platform === 'win32';
const ONE_CASE = WIN || process.platform === 'darwin'; // Foo.txt and foo.txt are one file
const MAX_DEPTH = 4; // commands inside commands (npm run → sh -c → …)
const SCRIPT_MAX = 1024 * 1024;

const loss = (why) => ({ why, loss: true });
const asks = (why) => ({ why, loss: false });
const sends = (why) => ({ why, loss: false, out: true }); // it may send data out: worth asking about even inside the project's own scripts
const DELETE = loss('it can delete files');
const DISCARD = loss('it can discard work git can\'t bring back');
const SEND = loss('it sends or publishes something outside this PC');
const REWRITE = loss('it can rewrite commits');
const INLINE = asks('it runs inline code that could change files or send data');
const OUTSIDE = { ...asks('it reaches outside the project folder'), outside: true };
const SETTINGS = asks('it changes settings that decide what later runs may do');
const VARIABLE = asks('it sets a variable that can change what runs');
const unknown = (name) => asks(`entwine doesn't know what ${name} does`);

// Code that deletes, in the languages agents write.
const DELETES = /\b(?:rmSync|rmdirSync|unlinkSync|truncateSync|rimraf|del-cli|removedirs|rmtree|Remove-Item)\b|\bos\.(?:remove|unlink|rmdir)\b|\b(?:rm|unlink|rmdir)\s*\(|\bFile\.(?:delete|unlink)\b|\bFileUtils\.rm|\brm\s+-|\bdel\s+\/|\brd\s+\/s|\bDROP\s+(?:TABLE|DATABASE|SCHEMA)\b|\bTRUNCATE\s+TABLE\b/i;
// What else inline code does that deserves a look.
const ACTS = /child_process|subprocess|os\.(?:system|popen|exec|spawn|rename|replace)|\b(?:exec|spawn|eval|fork)\w*\s*\(|write|appendFile|copyFile|rename|shutil|open\s*\([^)]*,|fetch\s*\(|https?|socket|__import__|import\s*\(|process\.(?:kill|env)|environ|\bunlink\b|truncate|symlink|\bcp(?:Sync)?\s*\(|\bopen\s+\w+\s*,|\bPath\s*\([^)]*\)\s*\.\s*(?:replace|touch|chmod)|\bsystem\b/i;
// A script clearing its own build output: the next build makes it again.
const OWN_OUTPUT = /\b(?:shx\s+)?(?:rm\s+-[rRfv]+|rimraf|del-cli)(?:\s+(?:\.\/)?(?:dist|build|out|coverage|\.next|\.nuxt|\.turbo|\.cache|\.svelte-kit|storybook-static|node_modules\/\.cache)\/?)+(?=\s*(?:&|;|$))/gm;
const PUBLISHES = /\b(?:semantic-release|release-it|gh-pages|deploy|publish)\b|\bvercel\b(?!\s+(?:dev|build|env|link)\b)/i;

const flagIn = (args, ...names) => args.some((a) => names.some((n) => a === n || (n.startsWith('--') && a.startsWith(`${n}=`))));
/** As flagIn, for options that must not slip by: programs also take a long option cut short, like --forc. */
const maybeFlag = (args, ...names) => args.some((a) => { const [head] = a.split('='); return names.some((n) => head === n || (/^--\w/.test(head) && n.startsWith(head))); });
/** A short option alone or in a cluster: -rf holds r and f. */
const short = (args, ...letters) => args.some((a) => /^-[a-zA-Z]+$/.test(a) && letters.some((l) => a.includes(l)));
const operands = (args) => args.filter((a) => !a.startsWith('-'));
/** Where the first operand is, past the options in `values`, which take the next word; -1 without one. */
function firstOperand(args, values = []) {
  let at = 0;
  while (args[at]?.startsWith('-')) at += values.includes(args[at]) ? 2 : 1;
  return at < args.length ? at : -1;
}

const READERS = ['ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'findstr', 'pwd', 'echo', 'printf', 'which', 'where', 'whoami', 'stat', 'file', 'diff', 'cmp', 'cut', 'tr', 'jq', 'basename', 'dirname', 'true', 'false', 'test', '[', 'sleep', 'du', 'df', 'uname', 'ver', 'printenv', 'seq', 'nl', 'column', 'realpath', 'readlink', 'md5sum', 'sha1sum', 'sha256sum', 'comm', 'fold', 'rev', 'tac', 'rem', 'more', 'less', 'cls', 'clear', '[[', 'ps', 'tasklist', 'get-childitem', 'get-content', 'get-item', 'get-location', 'get-command', 'get-date', 'get-filehash', 'get-process', 'gci', 'gc', 'select-object', 'select-string', 'sort-object', 'measure-object', 'format-table', 'format-list', 'out-string', 'out-null', 'out-host', 'write-output', 'write-host', 'convertfrom-json', 'convertto-json', 'compare-object', 'test-path', 'resolve-path', 'join-path', 'split-path', 'where-object', 'start-sleep'];
const TEXT_ONLY = new Set(['echo', 'printf', 'rem', 'write-output', 'write-host']); // their words are words, not paths
const DELETERS = ['rm', 'del', 'erase', 'rmdir', 'rd', 'ri', 'unlink', 'shred', 'truncate', 'remove-item', 'clear-content', 'rimraf', 'del-cli', 'trash', 'srm'];
const MAKERS = ['mkdir', 'md', 'touch'];
const DEV_TOOLS = ['tsc', 'tsx', 'ts-node', 'eslint', 'prettier', 'vitest', 'jest', 'mocha', 'ava', 'c8', 'nyc', 'playwright', 'cypress', 'vite', 'webpack', 'rollup', 'esbuild', 'parcel', 'next', 'nuxt', 'astro', 'svelte-check', 'vue-tsc', 'biome', 'stylelint', 'turbo', 'tailwindcss', 'postcss', 'sass', 'swc', 'babel', 'typedoc', 'knip', 'depcheck', 'pytest', 'tox', 'nox', 'mypy', 'ruff', 'black', 'flake8', 'isort', 'pylint', 'pyright', 'coverage', 'rspec', 'rubocop', 'phpunit', 'phpstan', 'gofmt', 'goimports', 'golangci-lint', 'rustc', 'rustfmt', 'javac', 'gcc', 'g++', 'clang', 'clang-format', 'shellcheck', 'hadolint', 'ctest', 'swiftlint'];
const TASK_RUNNERS = ['make', 'cmake', 'ninja', 'gradle', 'gradlew', 'mvn', 'mvnw', 'just', 'task', 'rake'];
const RISKY_TARGET = /clean|deploy|publish|release|uninstall|destroy|push|drop|reset|purge|wipe/i;
/** The same words, as a whole part of a name: deploy:prod, but not dropdown. */
const RISKY_NAME = /(^|[:._-])(deploy|publish|unpublish|release|uninstall|destroy|push|purge|wipe|drop|reset)($|[:._-])/i;
const ENV_OK = /^(VITE_\w+|NEXT_PUBLIC_\w+|REACT_APP_\w+|TEST_\w+|(?!(?:GIT|LD|DYLD|NPM|PYTHON|NODE|DATABASE|DB|PROD)_)[A-Z][A-Z0-9_]*_(?:URL|PORT|HOST|MODE|LEVEL|TIMEOUT|DEBUG)|CI|NODE_ENV|DEBUG|PORT|HOST|TZ|LANG|LC_\w+|NO_COLOR|FORCE_COLOR|PYTHONUNBUFFERED|PYTHONDONTWRITEBYTECODE|RUST_BACKTRACE|RUST_LOG|CGO_ENABLED|GOOS|GOARCH|VERBOSE|LOG_LEVEL)=/;

const RULES = new Map();
const rule = (names, fn) => { for (const n of [names].flat()) RULES.set(n, fn); };

/** The first operand must be a subcommand known to be ordinary work. */
const pick = (args, good, name) => {
  const sub = args.find((a) => !a.startsWith('-')) ?? args[0];
  if (sub === undefined || good.includes(sub)) return null;
  return sub === 'publish' ? SEND : sub === 'clean' ? DELETE : unknown(`${name} ${sub}`);
};

// ---- reading, deleting, building --------------------------------------------------------------
rule([...READERS, ...MAKERS], () => null);
rule(DELETERS, () => DELETE);
rule(DEV_TOOLS, () => null);
/** Coverage tools run the command after their own options. */
const COVERS = ['--extension', '--require', '--config', '--nycrc-path', '--cwd', '-r', '--reporter', '-n', '--include', '-x', '--exclude', '-o', '--reports-dir', '--report-dir', '--src', '--temp-directory', '--temp-dir', '--lines', '--branches', '--functions', '--statements'];
const coverTool = (more) => (args, ctx) => {
  const at = firstOperand(args, [...COVERS, ...more]);
  const own = args.slice(0, at < 0 ? undefined : at);
  const first = own.flatMap((a, i) => (a === '--require' || (a === '-i' && more.includes(a)) ? [own[i + 1] ?? ''] : a.startsWith('--require=') ? [a.slice(10)] : []));
  return first.map((what) => loadsFirst(what, ctx)).find(Boolean) ?? ( at < 0 || ['report', 'check-coverage'].includes(args[at]) ? null : reviewWords(args.slice(at), ctx));
};
rule('c8', coverTool(['-c']));
rule('nyc', coverTool(['-e', '-i']));
rule('coverage', (args, ctx) => {
  if (args[0] !== 'run') return null;
  let at = 1; // past its own options: what is left is what python would be given
  while (/^(-[ap]|--(?!version|help)[a-z-]+(=.*)?)$/s.test(args[at] ?? '')) at += /^--(source|omit|include|rcfile|data-file|context|concurrency|source-pkgs|source-dirs)$/.test(args[at]) ? 2 : 1;
  return RULES.get('python')(args.slice(at), ctx);
});
rule(['turbo', 'playwright'], (args) => (operands(args).some((a) => RISKY_NAME.test(a)) ? asks('its name suggests more than a build or a test') : null));
const target = (args) => (args.some((a) => RISKY_TARGET.test(a)) ? loss('that target can delete or publish things') : null);
const tasks = (args) => target(operands(args)) ?? (args.some((a) => /^(--)?install/.test(a)) ? asks('it installs outside the project folder') : null);
rule(TASK_RUNNERS, tasks);
rule('cmake', (args, ctx) => {
  const tool = args.indexOf('-E');
  if (tool >= 0 && args[tool + 1] === 'time' && args[tool + 2]) return reviewWords(args.slice(tool + 2), ctx);
  if (tool >= 0) return /^(rm|remove|remove_directory)$/.test(args[tool + 1]) ? DELETE : ['echo', 'cat', 'capabilities', 'environment', 'compare_files', 'make_directory', 'touch', 'md5sum', 'sha1sum', 'sha224sum', 'sha256sum', 'sha384sum', 'sha512sum', 'sleep', 'true', 'false'].includes(args[tool + 1]) ? null : asks('entwine can\'t tell what it runs');
  return args.some((a) => a.startsWith('-P')) ? asks('it runs a script entwine can\'t follow') : tasks(args);
});
rule('make', (args) => (maybeFlag(args, '--eval') || args.some((a) => a.startsWith('-E')) ? INLINE : tasks(args)));
rule('rake', (args) => (args.some((a) => /^(-[eEp]|--execute)/.test(a)) ? code(args.join('\n')) ?? INLINE : tasks(args)));
rule(['gradle', 'gradlew', 'mvn', 'mvnw'], (args) => target(operands(args).filter((a) => a !== 'clean'))); // their clean only clears build output
rule(['date', 'hostname'], (args) => (operands(args).some((a) => !a.startsWith('+')) || flagIn(args, '-s', '--set') ? asks('it can change a system setting') : null));
rule(['sort', 'tree'], (args, ctx) => (args.some((a) => /^--(o|comp)/.test(a) || /^-[a-zA-Z]*o/.test(a) || (ctx.shell === 'cmd' && /^\/o/i.test(a))) ? loss('it can overwrite a file') : null));
rule('uniq', (args) => (operands(args).length > 1 ? loss('it can overwrite a file') : null));
rule('rg', (args) => (args.some((a) => a.startsWith('--pre') || a.startsWith('--hostname-bin')) ? asks('it runs another program') : null));
rule('find', (args) => (args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a)) ? loss('it can delete files or run a program on each one') : null));
rule('sed', (args) => {
  if (args.some((a) => /^-[a-zA-Z]*[if]/.test(a) || a.startsWith('--in-place') || a.startsWith('--file'))) return loss('it can overwrite files');
  if (args.some((a) => a.startsWith('-') && !/^-[nErsz]+$|^-e$/.test(a)) || args.filter((a) => a === '-e').length > 1) return asks('entwine can\'t tell what that sed script does');
  const code = (args.includes('-e') ? args[args.indexOf('-e') + 1] : operands(args)[0]) ?? '';
  return /^(?:[\d,$\s]*|\/(?:[^/\\]|\\.)*\/(?:,(?:[\d$]+|\/(?:[^/\\]|\\.)*\/))?)[pd]$/.test(code) || /^s(.)(?:(?!\1).)*\1(?:(?!\1).)*\1[gIip\d]*$/.test(code) ? null : asks('entwine can\'t tell what that sed script does');
});
rule(['awk', 'gawk'], (args) => {
  const UNSURE = asks('entwine can\'t tell what that awk script does');
  let at = 0;
  while (/^-[Fv]/.test(args[at] ?? '')) at += args[at].length > 2 ? 1 : 2; // -F, or -F ','
  const code = (args[at] ?? '').replace(/>=|\|\|/g, ' ');
  const [pattern, ...actions] = code.split('{'); // before its first action a > can only compare
  return args.some((a, i) => i >= at && a.startsWith('-')) || /system|getline|[|@]/.test(code) || pattern.includes('>>') || actions.join('{').includes('>') ? UNSURE : null;
});
rule(['new-item', 'ni'], (args) => (args.some((a) => /^-f/i.test(a)) && !args.some((a) => /^directory$/i.test(a)) ? loss('it can overwrite a file') : null));
/** PowerShell's writers: Set-Content, Add-Content, Out-File. */
const psWrites = (always) => (args, ctx) => {
  let to; let appends = always;
  for (let i = 0; i < args.length; i++) {
    const [name, joined] = args[i].split(/:(.*)/s);
    if (!name.startsWith('-')) { to ??= args[i]; continue; }
    if (/^-(append|nonewline)$/i.test(name)) { appends ||= /^-a/i.test(name); continue; }
    if (!/^-(path|filepath|literalpath|value|inputobject|encoding|width)$/i.test(name)) return asks('entwine can\'t tell what it would overwrite');
    const value = joined ?? args[++i];
    if (/path$/i.test(name)) to = value;
  }
  return to ? writesTo(to, ctx, { appends }) : asks('entwine can\'t tell what it would overwrite');
};
rule(['set-content', 'out-file'], psWrites(false));
rule('add-content', psWrites(true));
rule(['cp', 'copy', 'copy-item', 'mv', 'move', 'move-item', 'ren', 'rename'], (args, ctx) => {
  const paths = (ctx.shell === 'cmd' ? args.filter((a) => !/^\/[a-z-]+$/i.test(a)) : args).filter((a) => !a.startsWith('-'));
  if (paths.length < 2 || args.some((a) => /^(-t|--t|-destination)/i.test(a))) return asks('entwine can\'t tell what it would overwrite');
  return overwrites(paths.slice(0, -1), paths.at(-1), ctx);
});
rule('ln', (args, ctx) => (args.length >= 2 && args.every((a) => a === '-s' || !a.startsWith('-')) && operands(args).length === 2 ? overwrites([operands(args)[0]], operands(args)[1], ctx) : asks('it can replace files with links')));
rule(['xcopy', 'robocopy'], (args, ctx) => {
  const [from, to, ...more] = args.filter((a) => !a.startsWith('/'));
  if (args.some((a) => /^\/(mir|purge|move?|job|log)/i.test(a))) return loss('it can delete or overwrite files');
  return from && to && !more.length ? writesTo(to, ctx) : asks('entwine can\'t tell what it would overwrite'); // into a new folder only
});
rule('tar', (args, ctx) => { // tf lists, czf makes an archive; unpacking can overwrite anything
  const mode = /^-?([a-zA-Z]+)$/.exec(args[0] ?? '')?.[1] ?? '';
  if (!/^[tcvzjJ]*f$/.test(mode) || args.slice(1).some((a) => a.startsWith('-') && !a.startsWith('--exclude='))) return asks('it can overwrite files');
  return mode.includes('t') ? null : mode.includes('c') && args[1] ? writesTo(args[1], ctx) : asks('it can overwrite files');
});
rule('unzip', (args) => (['-l', '-v', '-t'].includes(args[0]) ? null : asks('it can overwrite files')));

// ---- languages and package managers -----------------------------------------------------------
rule('tee', (args, ctx) => operands(args).map((p) => writesTo(p, ctx, { appends: flagIn(args, '--append') || short(args, 'a') })).find(Boolean) ?? null);
rule('chmod', (args) => (args.length > 1 && /^([ugoa]*\+x|7[05][05]|644)$/.test(args[0]) && !args.some((a) => a.startsWith('-')) ? null : asks('it changes who may use files')));
rule('export', (args) => (args.length && args.every((a) => ENV_OK.test(a)) ? null : VARIABLE));
rule(['source', '.'], (args) => (args.length === 1 && /(^|[\\/])\.?v?env[\\/](bin|scripts)[\\/]activate$/i.test(args[0]) ? null : asks('it runs a script entwine can\'t follow')));
rule('git', (args, ctx) => git(args, ctx));
rule(['npm', 'pnpm'], (args, ctx) => packages(args, ctx));
rule(['yarn', 'bun'], (args, ctx) => packages(args, ctx, { runsMore: true }));
rule(['npx', 'pnpx', 'bunx'], (args, ctx) => runner(args, ctx));
rule('deno', (args, ctx) => (['test', 'check', 'fmt', 'lint', 'info', 'doc', 'bench', '--version'].includes(args[0]) ? null : script(args[0] === 'run' ? args.slice(1) : args, ctx, { inline: ['eval'], fine: [], loads: ['--import', '--require', '--preload'] })));
const TS_FILES = ['.ts', '.tsx', '.mts', '.js', '/index.ts', '/index.js']; // src/index may be src/index.ts
const JS_INLINE = ['-e', '-p', '-pe', '--eval', '--print'];
const JS_LOADS = ['-r', '--require', '--import', '--loader', '--experimental-loader', '--test-reporter', '--test-global-setup'];
const JS_VALUES = ['-C', '--conditions', '--title', '--input-type', '--test-name-pattern', '--test-skip-pattern', '--test-reporter-destination', '--watch-path', '--env-file', '--env-file-if-exists', '--tsconfig'];
rule('node', (args, ctx) => script(args, ctx, { inline: JS_INLINE, fine: ['--test', '--check', '-c', '--version', '-v', '--help'], loads: JS_LOADS, values: JS_VALUES }));
rule('tsx', (args, ctx) => script(args[0] === 'watch' ? args.slice(1) : args, ctx, { inline: JS_INLINE, fine: ['--test', '--version', '-v', '--help', '-h'], loads: JS_LOADS, values: JS_VALUES, tries: TS_FILES }));
rule('ts-node', (args, ctx) => script(args, ctx, { inline: JS_INLINE, fine: ['--version', '-v', '-vv', '-vvv', '--help', '-h', '--showConfig'], loads: JS_LOADS, tries: TS_FILES, values: ['--transpiler', '-P', '--project', '-O', '--compilerOptions', '-C', '--compiler', '-I', '--ignore', '-D', '--ignoreDiagnostics', '--cwd'] }));
rule(['python', 'python3', 'py'], (args, ctx) => {
  const m = args.indexOf('-m');
  if (m >= 0 && m === args.findIndex((a) => !/^-[uBsSOE]+$/.test(a))) {
    const mod = args[m + 1] ?? '';
    if (mod === 'pip') return pip(args.slice(m + 2));
    if (mod === 'venv' && maybeFlag(args, '--clear')) return DELETE;
    if (mod === 'json.tool' && operands(args.slice(m + 2)).length > 1) return writesTo(operands(args.slice(m + 2))[1], ctx);
    if (mod === 'coverage') return RULES.get('coverage')(args.slice(m + 2), ctx);
    return ['pytest', 'unittest', 'venv', 'json.tool', 'compileall', 'http.server', 'doctest', 'black', 'ruff', 'mypy', 'flake8', 'isort', 'build'].includes(mod) ? null : unknown(`python -m ${mod}`);
  }
  return script(args, ctx, { inline: ['-c'], fine: ['--version', '-V', '--help'] });
});
rule('php', (args, ctx) => script(args, ctx, { inline: ['-r'], fine: ['--version', '-v', '-l'] }));
rule(['perl', 'ruby'], (args, ctx) => {
  const has = (letter) => args.some((a) => new RegExp(`^-(?![MmI-])[a-zA-Z0-9]*${letter}`).test(a));
  if (has('i')) return loss('it can overwrite files'); // -pi, -i.bak
  if (!has('e')) return script(args, ctx, { inline: [], fine: ['--version', '-v', '-c'] });
  const code = args.join('\n');
  return DELETES.test(code) ? DELETE : ACTS.test(code) || /`|%x|\bqx\b/.test(code) ? INLINE : null;
});
rule(['pip', 'pip3'], (args) => pip(args));
rule(['uv', 'poetry', 'pipenv'], (args, ctx) => {
  if (args[0] === 'run') return args[1] && !args[1].startsWith('-') ? reviewWords(args.slice(1), ctx) : asks('entwine can\'t tell what it runs');
  if (args[0] === 'pip') return pip(args.slice(1));
  return ['install', 'add', 'remove', 'sync', 'lock', 'show', 'tree', 'check', 'init', 'venv', 'export', '--version'].includes(args[0]) ? null : asks('it may publish or change settings');
});
rule('cargo', (args) => pick(args, ['build', 'b', 'check', 'c', 'test', 't', 'run', 'r', 'clippy', 'fmt', 'add', 'doc', 'bench', 'tree', 'metadata', 'update', 'new', 'init', 'fix', 'nextest', 'version', '--version'], 'cargo'));
rule('go', (args) => pick(args, ['build', 'test', 'vet', 'fmt', 'mod', 'run', 'get', 'list', 'version', 'doc', 'tool'], 'go'));
rule('dotnet', (args) => (args.some((a) => /PublishProfile|DeployOnBuild|WebPublish/i.test(a)) ? SEND : pick(args, ['publish', 'build', 'test', 'run', 'restore', 'new', 'add', 'list', 'format', 'sln', '--version', '--info'], 'dotnet')));
rule('composer', (args) => pick(args, ['install', 'require', 'update', 'test', 'show', 'validate', 'dump-autoload'], 'composer'));
rule('bundle', (args, ctx) => (args[0] === 'exec' ? reviewWords(args.slice(1), ctx) : pick(args, ['install', 'add', 'update', 'list', 'show', 'check'], 'bundle')));

// ---- other machines and this one --------------------------------------------------------------
rule('gh', (args) => {
  const words = []; // gh <what> <do>, wherever -R says which repository
  for (let i = 0; i < args.length && words.length < 2; i++) {
    if (/^(-R|--repo)$/.test(args[i])) i++;
    else if (/^(-R|--repo=)./.test(args[i])) continue;
    else if (args[i].startsWith('-')) break;
    else words.push(args[i]);
  }
  if (!words.length) return args.every((a) => ['--version', '--help'].includes(a)) ? null : SEND;
  return ['status', 'search', 'version', 'help'].includes(words[0]) || ['view', 'list', 'status', 'diff', 'checks', 'watch'].includes(words[1]) ? null : SEND;
});
rule('docker', (args) => {
  const sub = args[0] === 'compose' ? args.slice(1) : args;
  const ok = ['ps', 'images', 'logs', 'inspect', 'build', 'version', 'info', 'up', 'config', 'top', 'stats'].includes(sub.find((a) => !a.startsWith('-')));
  return ok && !flagIn(args, '--push', '--rm') ? null : asks('it can remove or run containers');
});
const nullDevice = (p) => /^(\/dev\/null|nul)$/i.test(p);
const CURL_ALONE = ['--silent', '--show-error', '--location', '--fail', '--head', '--include', '--verbose', '--compressed', '--no-progress-meter', '--version'];
const CURL_WITH_VALUE = ['-m', '--max-time', '--connect-timeout', '-A', '--user-agent', '--retry'];
/** Whether a curl option only shapes a plain GET, with the value it was given. */
const curlFine = (a, value) => CURL_WITH_VALUE.includes(a)
  || (['-w', '--write-out'].includes(a) && !/^@|%output\{/.test(value)) // those read a file, or write one
  || (['-H', '--header'].includes(a) && !value.startsWith('@'))
  || (['-X', '--request'].includes(a) && /^(GET|HEAD)$/i.test(value))
  || (['-o', '--output'].includes(a) && nullDevice(value));
rule('curl', (args) => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-') || /^-[sSLfiIvkNg]+$/.test(a) || CURL_ALONE.includes(a)) continue;
    const [, letter, stuck] = /^-[sSLfiIvkNg]*([mAwHXo])(.*)$/s.exec(a) ?? []; // -so /dev/null, -m5
    const [long, joined] = a.split(/=(.*)/s);
    const given = letter ? stuck : joined;
    if (!curlFine(letter ? `-${letter}` : long, given || (args[i + 1] ?? ''))) return sends('it can send data out or overwrite a file');
    if (!given) i++;
  }
  return null;
});
rule(['wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'scp', 'rsync', 'sftp', 'ftp', 'ssh'], () => sends('it downloads to, or sends from, this PC'));
rule(['sudo', 'su', 'doas', 'runas'], () => asks('it asks for administrator rights'));
rule(['kill', 'pkill', 'killall', 'taskkill', 'stop-process', 'spps'], () => asks('it ends programs, maybe ones you are using'));
rule(['format', 'diskpart', 'shutdown', 'reboot', 'reg', 'regedit', 'sc', 'schtasks', 'icacls', 'takeown', 'chown', 'setx', 'netsh', 'bcdedit', 'mkfs', 'dd', 'crontab', 'systemctl', 'launchctl'], () => loss('it changes this PC, not just the project'));

// ---- programs that run other commands ---------------------------------------------------------
rule(['sh', 'bash', 'zsh', 'dash'], (args, ctx) => {
  const at = args.findIndex((a) => /^-[a-z]*c$/.test(a));
  if (at >= 0) return args[at + 1] ? inner(args[at + 1], { ...ctx, shell: 'sh' }) : INLINE;
  if (args.every((a) => a === '-') && ctx.input) return ctx.input.exact ? inner(ctx.input.text, { ...ctx, shell: 'sh' }) : INLINE; // bash <<'EOF'
  return script(args, ctx, { inline: ['-s'], fine: ['--version'], shell: 'sh' });
});
rule('cmd', (args, ctx) => {
  const at = args.findIndex((a) => /^\/[ck]$/i.test(a));
  return at >= 0 && args[at + 1] ? inner(args.slice(at + 1).join(' '), { ...ctx, shell: 'cmd' }) : INLINE;
});
rule(['powershell', 'pwsh'], (args, ctx) => {
  const rest = args.filter((a) => !/^-(noprofile|nologo|noninteractive)$/i.test(a));
  return /^-c(ommand)?$/i.test(rest[0] ?? '') && rest[1] ? inner(rest.slice(1).join(' '), { ...ctx, shell: 'powershell' }) : INLINE;
});
rule('env', (args, ctx) => (!args.length ? null : args[0].startsWith('-') ? asks('entwine can\'t tell what it runs') : reviewWords(args, { ...ctx, shell: 'sh' })));
rule('set', (args, ctx) => (ctx.shell === 'cmd' ? !args.length || ENV_OK.test(args.join(' ')) : ctx.shell === 'sh' && args.length && args.every((a) => /^[-+][euxo]+$|^pipefail$/.test(a))) ? null : VARIABLE);
rule('if', (args, ctx) => { // cmd: if [not] exist file command
  const rest = ctx.shell === 'cmd' ? args.slice(args.findIndex((a) => !/^(\/i|not)$/i.test(a))) : [];
  if (!/^(exist|defined|errorlevel)$/i.test(rest[0] ?? '') || !rest[2]) return asks('entwine can\'t tell what it runs');
  return (/^exist$/i.test(rest[0]) && !stays(rest[1], ctx) ? OUTSIDE : null) ?? reviewWords(rest.slice(2), ctx);
});
rule('fc', (args, ctx) => (ctx.shell === 'cmd' ? null : unknown('fc')));
/** Programs that list this project's files, and ones that only narrow such a list. */
const LISTS = ([base, ...args]) => (base === 'find' && !args.some((a) => /^-(printf|ls)/.test(a))) || (base === 'git' && (args[0] === 'ls-files' || (args[0] === 'diff' && args.includes('--name-only')))) || (['rg', 'grep'].includes(base) && (short(args, 'l') || args.includes('--files'))) || base === 'ls';
const NARROWS = new Set(['head', 'tail', 'sort', 'uniq', 'grep']);
rule('xargs', (args, ctx) => {
  let at = 0;
  while (args[at]?.startsWith('-')) {
    if (/^(-[0rt]+|--null|--no-run-if-empty|-[nPLId].+)$/.test(args[at])) at++;
    else if (/^-[nPLId]$/.test(args[at])) at += 2;
    else return asks('entwine can\'t tell what it runs');
  }
  const run = args.slice(at); const [source, ...rest] = ctx.pipe ?? [];
  const known = source && LISTS(source) && rest.every(([base]) => NARROWS.has(base));
  return known && run.length && READERS.includes(run[0]) ? reviewWords(run, ctx) : reviewWords(run, ctx) ?? asks('entwine can\'t tell what files that touches');
});
rule('timeout', (args, ctx) => { // coreutils' "timeout 60 cmd"; Windows' own only waits
  if (ctx.shell === 'cmd' && args[0]?.startsWith('/')) return null;
  const at = firstOperand(args, ['-k', '--kill-after', '-s', '--signal']);
  const own = at < 0 ? args : args.slice(0, at);
  if (own.some((a) => a.startsWith('-') && !/^(-[ks].*|-[vfp]|--(kill-after|signal)(=.*)?|--(verbose|foreground|preserve-status|help|version))$/.test(a))) return asks('entwine can\'t tell what it runs');
  return at >= 0 && args[at + 1] ? reviewWords(args.slice(at + 1), ctx) : null;
});
rule(['time', 'nice', 'nohup', 'command'], (args, ctx) => (/^-[vV]$/.test(args[0] ?? '') ? null : args.length && !args[0].startsWith('-') ? reviewWords(args, ctx) : asks('entwine can\'t tell what it runs')));

const pip = (args) => (['install', 'list', 'show', 'freeze', 'check', 'download', 'uninstall', '--version', 'index'].includes(args[0]) && !args.some((a) => /^(-t|--target|--prefix|--root)/.test(a)) ? null : asks('it can change packages outside the project'));

const GIT_PLAIN = new Set(['status', 'log', 'diff', 'show', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'describe', 'shortlog', 'cat-file', 'rev-list', 'merge-base', 'name-rev', 'count-objects', 'check-ignore', 'help', 'version', 'add', 'init', 'cherry-pick', 'revert']);
const gitRefs = (rest) => (maybeFlag(rest, '--delete') || short(rest, 'd', 'D') ? DELETE : maybeFlag(rest, '--force', '--move', '--copy') || short(rest, 'f', 'm', 'M', 'C') ? DISCARD : null);
const gitGets = (rest) => (maybeFlag(rest, '--force') || short(rest, 'f', 'c', 'u') || operands(rest).some((a) => a.startsWith('+')) ? DISCARD : null); // +ref overwrites a branch
/** checkout <path> throws edits away and looks just like a branch: only a new branch, or one name no file here has, is fine. */
function opensBranch(rest, ctx, elsewhere) {
  if (rest[0] === '-b') return rest.length <= 3 && operands(rest.slice(1)).length === rest.length - 1;
  if (rest.length !== 1 || elsewhere || ctx.moved) return false;
  return rest[0] === '-' || (/^\w[\w./~^-]*$/.test(rest[0]) && !exists(full(rest[0], ctx)));
}
const GIT = {
  grep: (rest) => (short(rest, 'O') ? asks('that git option can run programs') : null),
  fetch: gitGets, clone: gitGets, pull: gitGets,
  commit: (rest) => (maybeFlag(rest, '--amend') ? REWRITE : null),
  branch: gitRefs,
  tag: (rest) => gitRefs(rest.filter((a) => a !== '-m')),
  checkout: (rest, ctx, elsewhere) => (opensBranch(rest, ctx, elsewhere) ? null : DISCARD),
  mv: (rest) => (maybeFlag(rest, '--force') || short(rest, 'f') ? DISCARD : null), // git refuses to overwrite without it
  switch: (rest) => (maybeFlag(rest, '--force', '--force-create', '--discard-changes') || short(rest, 'f', 'C') ? DISCARD : null),
  merge: (rest) => (maybeFlag(rest, '--abort', '--quit') ? DISCARD : null),
  restore: (rest) => (flagIn(rest, '--staged') && !maybeFlag(rest, '--worktree') && !short(rest, 'W') ? null : DISCARD),
  reset: (rest) => (maybeFlag(rest, '--hard', '--merge', '--keep') || (!rest.includes('--soft') && operands(rest).some((a) => /^(HEAD[~^@]|@)/.test(a))) ? DISCARD : null), // --soft keeps every change staged
  stash: (rest) => (['drop', 'clear'].includes(operands(rest)[0]) ? DISCARD : null),
  reflog: (rest) => (['show', undefined].includes(operands(rest)[0]) ? null : DISCARD),
  worktree: (rest) => (operands(rest)[0] === 'list' ? null : asks('it changes git worktrees')),
  remote: (rest) => (['show', 'get-url', undefined].includes(operands(rest)[0]) ? null : asks('it changes where git sends work')),
  config: (rest) => (flagIn(rest, '--get', '--get-all', '--list', '-l') || (rest.length === 1 && /^[\w.-]+$/.test(rest[0])) ? null : asks('it changes git settings')),
  clean: (rest) => (rest.some((a) => a === '--dry-run' || /^-[dfxXq]*n[dfxXq]*$/.test(a)) ? null : DELETE),
  rm: () => DELETE,
  push: () => loss('it sends your work out (git push)'),
  rebase: () => REWRITE,
};

function git(args, ctx) {
  let i = 0;
  for (; args[i]?.startsWith('-'); i++) {
    if (args[i] === '--no-pager' || args[i] === '--version') continue;
    if (args[i] === '-C' && args[i + 1]) { i++; continue; } // the path itself is checked with the other arguments
    return asks('it changes how git runs, which can start other programs');
  }
  const [sub, ...rest] = args.slice(i);
  if (sub === undefined) return null;
  if (maybeFlag(rest, '--output', '--ext-diff', '--textconv', '--upload-pack', '--receive-pack', '--exec', '--open-files-in-pager', '--template', '--config', '--separate-git-dir') || rest.some((a) => a.startsWith('ext::'))) return asks('that git option can run programs or write files');
  if (GIT_PLAIN.has(sub)) return null;
  return Object.hasOwn(GIT, sub) ? GIT[sub](rest, ctx, i > 0) : unknown(`git ${sub}`);
}

const NPM_SENDS = ['publish', 'unpublish', 'deprecate', 'dist-tag', 'login', 'logout', 'adduser', 'token', 'owner', 'access', 'org', 'team'];
const NPM_PLAIN = ['install', 'i', 'ci', 'add', 'ls', 'list', 'outdated', 'view', 'info', 'show', 'why', 'explain', 'uninstall', 'remove', 'un', 'update', 'up', 'dedupe', 'init', 'fund', 'doctor', 'help', 'bin', 'root', 'pack'];
/** `runsMore`: yarn run and bun run also start a tool or a file when the project has no script of that name. */
function packages(args, ctx, { runsMore = false } = {}) {
  if (args.some((a) => ['-g', '--global', '--location=global'].includes(a)) || args[0] === 'global') return asks('it installs outside the project, for the whole PC');
  if (args.some((a) => /^(--prefix|-C|--cwd|--dir|--script-shell)/.test(a))) return asks('it works in another folder or shell');
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === undefined) return null; // bare yarn installs; the rest print help or a version
  const rest = args.slice(args.indexOf(sub) + 1);
  if (NPM_SENDS.includes(sub)) return sub === 'publish' && rest.includes('--dry-run') ? null : SEND;
  if (['run', 'run-script'].includes(sub)) {
    const elsewhere = rest.some((a) => /^(--filter|-F)(=|$)/.test(a)); // a script of another package here
    const at = firstOperand(rest, ['--filter', '-F']);
    if (!runsMore || elsewhere || at < 0 || Object.hasOwn(scriptsOf(ctx), rest[at])) return packageScript(rest[at] ?? '', ctx);
    if (exists(full(rest[at], ctx))) return scriptFile(rest[at], ctx);
    return RULES.has(rest[at]) ? reviewWords(rest.slice(at), ctx) : runner(rest.slice(at), ctx);
  }
  if (['test', 't', 'tst', 'start', 'stop', 'restart'].includes(sub)) return packageScript(sub.startsWith('t') ? 'test' : sub, ctx);
  if (['exec', 'x', 'dlx'].includes(sub)) return runner(rest, ctx);
  if (sub === 'init' && operands(rest).length) return unknown(`npm init ${operands(rest)[0]}`); // runs create-<name> from the internet
  if (NPM_PLAIN.includes(sub)) return null;
  if (sub === 'audit') return flagIn(rest, '--force') ? asks('it can change many packages at once') : null;
  return Object.hasOwn(scriptsOf(ctx), sub) ? packageScript(sub, ctx) : unknown(`that package command (${sub})`); // yarn build
}

function scriptsOf({ cwd, root }) {
  try { return JSON.parse(fs.readFileSync(resolveInside(root, path.join(cwd, 'package.json')), 'utf8')).scripts ?? {}; } catch { return {}; }
}

/** npm run x: the project's own script, so only what it would lose or publish is worth asking about. */
function packageScript(name, ctx) {
  const scripts = scriptsOf(ctx);
  if (RISKY_NAME.test(name)) return loss(`a "${name}" script can publish, deploy or delete things`);
  for (const s of [`pre${name}`, name, `post${name}`]) {
    if (typeof scripts[s] !== 'string') continue;
    const text = scripts[s].replace(OWN_OUTPUT, 'echo');
    if (PUBLISHES.test(text)) return loss(`its "${s}" script sends or publishes something`);
    if (DELETES.test(text)) return loss(`its "${s}" script can delete files`);
    const r = inner(text, { ...ctx, shell: WIN ? 'cmd' : 'sh', ownScript: true });
    if (r?.loss || r?.out) return loss(`its "${s}" script: ${r.why}`);
  }
  return null;
}

/** npx x: only tools entwine knows; anything else could be any package on the internet. */
function runner(args, ctx) {
  const rest = ['--yes', '-y', '--no-install', '--no', '--'].includes(args[0]) ? args.slice(1) : args;
  if (!rest.length) return unknown('npx on its own');
  const name = rest[0].replace(/(?<=.)@.*$/, ''); // tsc@5
  return DEV_TOOLS.includes(name) || DELETERS.includes(name) ? RULES.get(name)(rest.slice(1), ctx) : unknown(name);
}

const LOADED = new Set([...DEV_TOOLS, 'dotenv', 'tsconfig-paths', 'source-map-support', 'global-jsdom', 'jsdom-global', 'reflect-metadata', '@swc-node', '@babel', 'spec', 'tap', 'dot', 'junit', 'lcov']); // what node may load first: known tools, and its own test reporters
/** Code an interpreter loads before the rest: a file of the project is read like any script, a package has to be known. */
function loadsFirst(what, ctx) {
  if (/^\.{0,2}[\\/]|^[a-zA-Z]:[\\/]|\.[cm]?[jt]sx?$/.test(what) && !/^[a-z]{2,}:/i.test(what)) return scriptFile(what, ctx);
  return LOADED.has(what.split('/')[0]) ? null : asks('it loads extra code first');
}

/** An interpreter running a file of the project, or inline code. `loads`: options naming code to load first; `values`: others that take the next word. */
function script(args, ctx, { inline, fine, shell = null, loads = [], values = [], tries = [] }) {
  const at = args.findIndex((a) => inline.some((f) => a === f || (f.startsWith('--') && a.startsWith(`${f}=`))));
  const file = firstOperand(args, [...loads, ...values]);
  for (const [i, a] of args.slice(0, file < 0 ? undefined : file).entries()) {
    const flag = loads.find((f) => a === f || a.startsWith(f.startsWith('--') ? `${f}=` : f));
    if (ctx.ownScript && args.includes('--test')) continue; // the project's own test setup is no more read than its tests are
    const r = flag ? loadsFirst(a === flag ? args[i + 1] ?? '' : a.slice(flag.length).replace(/^=/, ''), ctx) : null;
    if (r) return r;
  }
  if (at >= 0 && (file < 0 || at < file)) {
    return code(args.slice(at).join('\n'));
  }
  if (args.slice(0, file < 0 ? undefined : file).some((a) => fine.includes(a))) return null;
  if (file < 0) return ctx.input ? (ctx.input.exact ? code(ctx.input.text) : INLINE) : asks('it runs code entwine can\'t see'); // python - <<'EOF'
  const found = exists(full(args[file], ctx)) && !isDir(full(args[file], ctx)) ? '' : tries.find((end) => exists(full(args[file] + end, ctx))) ?? '';
  return scriptFile(args[file] + found, ctx, shell);
}

const code = (text) => (DELETES.test(text) ? DELETE : ACTS.test(text) ? INLINE : null);

/** Which shell reads a script file: the one it was given to, else by its name or its first line. */
const shellOf = (name, text) => (/\.(bat|cmd)$/i.test(name) ? 'cmd' : /\.(ba|z)?sh$/i.test(name) || /^#!.*\b(ba|z|da)?sh\b/.test(text) ? 'sh' : null);

/** A shell script of the project, line by line: like npm scripts, only what it would lose or send is worth asking about. */
function shellScript(text, shell, ctx) {
  for (const raw of text.replace(OWN_OUTPUT, 'echo').split(/\r?\n/)) {
    const line = shell === 'cmd'
      ? raw.trim().replace(/^@/, '').replace(/^:.*/, '').replace(/%~?[\w*]+%?|![\w]+!/g, 'x_').replace(/[()]/g, ' & ')
      : raw.trim().replace(/^(?:function\s+)?[\w-]+\s*\(\)/, '').replace(/\$\{[^}]*\}|\$\w+|\$[@*#?!$-]/g, 'x_').replace(/\$?[(){}`]/g, ';');
    if (!line) continue;
    const r = inner(line, { ...ctx, shell, made: new Set() });
    if (r?.loss || r?.out) return loss(`that script: ${r.why}`);
  }
  return null;
}

function scriptFile(name, ctx, given = null) {
  let full;
  try { full = resolveInside(ctx.root, path.resolve(ctx.cwd, toNative(name, ctx))); } catch { return OUTSIDE; }
  try {
    if (fs.statSync(full).size > SCRIPT_MAX) return asks('that script is too long for entwine to read');
    const text = fs.readFileSync(full, 'utf8'); const shell = given ?? shellOf(full, text);
    if (DELETES.test(shell ? text.replace(OWN_OUTPUT, 'echo') : text)) return loss('that script can delete files');
    return shell ? shellScript(text, shell, ctx) : null;
  } catch { return asks('entwine can\'t find that script to read it'); }
}

// ---- paths ------------------------------------------------------------------------------------
/**
 * A path as this system reads it. On Windows, Git Bash writes C:\x as /c/x; elsewhere PowerShell still
 * takes ..\x for ../x, and a drive is never part of the project.
 */
export function nativePath(p, shell, win = WIN) {
  if (win) return shell === 'sh' ? p.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:') : p;
  return shell === 'sh' ? p : p.replaceAll('\\', '/').replace(/^[a-zA-Z]:/, '/$&');
}
const toNative = (p, { shell }) => nativePath(p, shell);
const full = (p, ctx) => path.resolve(ctx.cwd, toNative(p, ctx));
const NOWHERE = /^(\/dev\/(null|stdout|stderr|stdin)|nul|\$null)$/i;
const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/** Whether `p` is one of the files that decide what later runs may do, named directly or through a link. */
function guarded(p, ctx) {
  const f = full(p, ctx);
  if (isGuarded(ctx.root, f)) return true;
  try { return isGuarded(resolveInside(ctx.root, '.'), resolveInside(ctx.root, f)); } catch { return false; }
}

/** Whether `p` stays in the project (links followed). */
function stays(p, ctx) {
  if (NOWHERE.test(p)) return true;
  if (p.startsWith('~')) return false;
  try { resolveInside(ctx.root, full(p, ctx)); return true; } catch { return false; }
}

/** The arguments that are search patterns, small programs or messages, not paths: "/api/users" to grep, a commit message. */
function withoutText(base, args, ctx) {
  const skip = new Set();
  const after = (re) => args.forEach((a, i) => { if (re.test(a)) skip.add(i + 1); });
  // only plain switches may stand before the letter: -trust is -t with its value
  const takes = base === 'rg' ? /^(-[chHiInNoPsSuUvwxFlLabpqz0]*[ABCmgtTjMEr]|--(glob|type|type-not|max-count|context|after-context|before-context|replace))$/ : /^(-[EFGPivwxyczsonHhLlqbTUZarRI]*[ABCmdD]|--(max-count|context|after-context|before-context))$/;
  const first = () => skip.add(args.findIndex((a, i) => !a.startsWith('-') && !(/grep$|^rg$/.test(base) && takes.test(args[i - 1] ?? ''))));
  const byFlag = /^(-[a-zA-Z]*e|--regexp|--expression)$/;
  if (['grep', 'egrep', 'fgrep', 'rg', 'sed'].includes(base)) {
    if (args.some((a) => byFlag.test(a))) after(byFlag);
    else if (!args.some((a) => /^(-[a-zA-Z]*[ef]|--regexp=|--expression=|--file|--type-list)/.test(a))) first();
  } else if (['awk', 'gawk', 'jq'].includes(base)) first();
  else if (base === 'findstr' && ctx.shell === 'cmd') args.forEach((a, i) => { if (/^\/c:/i.test(a)) skip.add(i); });
  else if (base === 'git' && ['commit', 'tag', 'merge', 'stash', 'revert', 'log', 'grep'].includes(args[firstOperand(args, ['-C'])])) {
    after(/^(-[a-zA-Z]*m|--message|--grep|--author|--format|-S|-G)$/);
    args.forEach((a, i) => { if (/^--(message|grep|author|format|pretty)=|^-[aqsn]*m./.test(a)) skip.add(i); });
  }
  return args.filter((_, i) => !skip.has(i));
}

const PS_DRIVE = /^(env|hklm|hkcu|registry|cert|variable|function|alias|wsman):/i; // not files: settings, keys, variables

/** Options that take a path, stuck to others before them: grep -nf/etc/passwd, make -sC../x. */
const CLUSTERED = { grep: /^-[a-df-zA-Z0-9]*?f(.+)$/s, make: /^-[a-zA-Z]*?[Cf](.+)$/s };
Object.assign(CLUSTERED, { egrep: CLUSTERED.grep, fgrep: CLUSTERED.grep, rg: CLUSTERED.grep, ninja: CLUSTERED.make });

/** Every argument that names a path has to stay in the project. */
function pathsStay(args, ctx, base = '') {
  for (const a of args) {
    if (ctx.shell === 'powershell' && PS_DRIVE.test(a.replace(/^-\w+:/, ''))) return OUTSIDE;
    if (/^file:/i.test(a)) return OUTSIDE;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(a)) continue; // a URL
    if (ctx.shell === 'cmd' && /^\/[a-z?][a-z0-9:+-]*$/i.test(a)) continue; // dir /b
    const flag = a.startsWith('-');
    const inCluster = CLUSTERED[base]?.exec(a)?.[1];
    if (inCluster && !stays(inCluster, ctx)) return OUTSIDE;
    const named = !flag ? a.replace(/^\w+=(?=~)/, '') : a.includes('=') ? a.slice(a.indexOf('=') + 1) : ctx.shell === 'powershell' && /^-\w+:/.test(a) ? a.slice(a.indexOf(':') + 1) : a.replace(/^-\w/, '');
    const v = named.replace(/^@(?=~?[\\/]|\.\.[\\/]|[a-zA-Z]:[\\/])/, ''); // @file: read its arguments from there
    const isPath = /^[~\\/]|^[a-zA-Z]:|(^|[\\/])\.\.([\\/]|$)/.test(v) || (!flag && exists(full(v, ctx)));
    if (isPath && !stays(v, ctx)) return OUTSIDE;
  }
  return null;
}

/**
 * Writing to `p`: a new file in the project is fine; an existing one would be lost (unless it only
 * grows), and so would one this command line has just written.
 */
function writesTo(p, ctx, { appends = false } = {}) {
  if (NOWHERE.test(p)) return null;
  if (!stays(p, ctx)) return OUTSIDE;
  if (guarded(p, ctx)) return SETTINGS;
  if (appends) return null;
  const file = full(p, ctx); const key = ONE_CASE ? file.toLowerCase() : file;
  if (/[*?]/.test(p) || exists(file) || ctx.made?.has(key) || (ctx.moved && !path.isAbsolute(p))) return loss('it can overwrite a file');
  ctx.making?.add(key);
  return null;
}

function overwrites(from, to, ctx) {
  if (from.some((p) => guarded(p, ctx))) return SETTINGS;
  if (!isDir(full(to, ctx))) return writesTo(to, ctx);
  if (from.some((p) => /[*?]/.test(p))) return loss('it can overwrite files');
  return from.map((p) => writesTo(path.join(to, path.basename(p)), ctx)).find(Boolean) ?? null;
}

// ---- one command line -------------------------------------------------------------------------
const inner = (command, ctx) => (ctx.depth >= MAX_DEPTH ? asks('it runs commands inside commands') : reviewCommand(command, { ...ctx, input: null, depth: (ctx.depth ?? 0) + 1 }));
const baseOf = (word) => word.split(/[\\/]/).at(-1).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');

/** One program and its arguments. */
function reviewWords(words, ctx) {
  const at = ctx.shell === 'sh' ? words.findIndex((w) => !/^\w+=/.test(w)) : 0;
  const settings = at < 0 ? words : words.slice(0, at);
  if (settings.some((w) => !ENV_OK.test(w))) return VARIABLE;
  if (at < 0 || !words.length) return null;
  const [first, ...args] = words.slice(at);
  const base = ctx.shell === 'cmd' && /^echo[.:]$/i.test(first) ? 'echo' : baseOf(first);
  const known = RULES.get(base);
  if (/[\\/]/.test(first) && !DELETERS.includes(base)) { // a file of the project, like ./gradlew
    if (!stays(first, ctx)) return OUTSIDE;
    if (!known) return pathsStay(args, ctx) ?? scriptFile(first, ctx);
  }
  if (!known) return unknown(first);
  const own = known(args, ctx);
  const strays = () => pathsStay(withoutText(base, args, ctx), ctx, base);
  if (own?.loss) return strays() ? { ...own, outside: true } : own;
  if (TEXT_ONLY.has(base)) return own;
  const setting = MAKERS.includes(base) && operands(args).some((a) => guarded(a, ctx));
  return strays() ?? (setting ? SETTINGS : own);
}

const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!']); // sh's, before a command
const ENDS = new Set(['fi', 'done']);
const LOOPS = new Set(['while', 'until', 'do']);
const FOR = /(^|[;&|\n(]\s*|\b(?:do|then|else)\s+)for\s+([A-Za-z_]\w*)\s+in\s+([\w./*?@+,=: ~-]+?)\s*[;\n]\s*do\s/;
const MAX_ROUNDS = 12;
/** A for loop over plain words, as one command line per word; null when there is none to unroll. */
function rounds(command) {
  const m = FOR.exec(command);
  const words = m ? m[3].split(/\s+/) : [];
  if (!m || words.length > MAX_ROUNDS) return null;
  const rest = command.slice(m.index + m[0].length);
  return words.map((w) => `${command.slice(0, m.index)}${m[1]}do ${rest.replace(new RegExp(`\\$\\{${m[2]}\\}|\\$${m[2]}\\b`, 'g'), () => w)}`);
}

/** Whether a file this program only adds to is also what it (or the programs feeding it) reads: it would grow until the disk is full. */
function feedsItself(words, redirects, ctx) {
  const base = baseOf(words[0] ?? '');
  const slashed = (p) => full(p, ctx).replaceAll('\\', '/');
  const grown = [...redirects.filter((r) => r.op === '>>').map((r) => r.target), ...(base === 'tee' ? operands(words.slice(1)) : [])];
  if (!grown.length) return null;
  const read = [...(base === 'tee' || TEXT_ONLY.has(base) ? [] : operands(words.slice(1))), ...redirects.filter((r) => r.op === '<').map((r) => r.target), ...ctx.pipe.flatMap(([from, ...args]) => (TEXT_ONLY.has(from) ? [] : operands(args)))];
  const covers = (a, b) => globToRegExp(slashed(a)).test(slashed(b)); // either may be a wildcard
  return grown.some((g) => read.some((r) => covers(r, g) || covers(g, r))) ? asks('it feeds a file into itself, which can fill the disk') : null;
}

const CDS = ['cd', 'chdir', 'pushd', 'set-location', 'sl'];
const UNSURE_FOLDER = asks('entwine can\'t tell which folder it would work in');
const MAX_FOLDERS = 8;

/**
 * The folders a command may be in once a `cd` ran. `&&` proves it worked; after anything else it may
 * have failed (or run in a subshell), so what follows is judged in the old folder as well.
 */
class Folders {
  constructor(cwd) { this.now = [cwd]; this.before = []; this.sure = true; }
  /** The end of one program: whatever `next` joins it to the one after. */
  passed(next) {
    if (next !== '&&') { this.now = [...new Set([...this.now, ...this.before])]; this.before = []; }
    this.sure = next === ';'; // only then does the next one surely run, in this shell
  }
  moved(to, next, plain) {
    const works = plain && this.sure && next !== '|' && next !== '&' && to.every(isDir);
    if (!works) this.before = [...this.before, ...this.now];
    this.now = [...new Set(to)];
  }
}

/** Null when the whole command line is ordinary work in the project, else `{ why, loss, outside? }`: a loss first, else the first reason; `outside` when any part reaches outside the project folder. */
export function reviewCommand(command, ctx) {
  if (!command.trim()) return asks('there is no command to read');
  const base = { depth: 0, made: new Set(), ...ctx };
  const each = base.shell === 'cmd' || base.shell === 'powershell' ? null : rounds(command);
  const { segments, problem } = each ? { segments: [] } : splitCommand(command, base.shell);
  if (problem) return asks(problem);
  const found = each ? each.map((c) => inner(c, base)) : reviewSegments(segments, base);
  const first = found.find((r) => r?.loss) ?? found.find((r) => r?.out) ?? found.find(Boolean) ?? null;
  return first && found.some((r) => r?.outside) ? { ...first, outside: true } : first;
}

function reviewSegments(segments, base) {
  const found = [];
  const folders = new Folders(base.cwd);
  const branches = segments.some((s) => s.grouped || KEYWORDS.has(s.words[0]));
  const loops = segments.some((s) => LOOPS.has(s.words[0]));
  let pipe = []; // the programs feeding this one
  for (const { words: all, redirects, next, input = null, value } of segments) {
    let words = all;
    if (base.shell !== 'cmd' && base.shell !== 'powershell') {
      while (KEYWORDS.has(words[0])) words = words.slice(1);
      if (ENDS.has(words[0]) && words.length === 1) words = [];
    }
    const making = new Set();
    const here = folders.now.map((cwd) => ({ ...base, cwd, input, pipe, making }));
    for (const ctx of here) {
      found.push(feedsItself(words, redirects, ctx));
      for (const { op, target } of redirects) found.push(op === '<' ? (stays(target, ctx) ? null : OUTSIDE) : writesTo(target, ctx, { appends: op === '>>' }));
    }
    if (CDS.includes((words[0] ?? '').toLowerCase())) found.push(changeFolder(words, here, folders, { next, plain: !branches, loops }));
    else if (!(value && words.length === 1)) for (const ctx of here) found.push(reviewWords(words, ctx)); // "text" only prints itself in PowerShell
    for (const file of making) base.made.add(file);
    pipe = next === '|' ? [...pipe, [baseOf(words[0] ?? ''), ...words.slice(1), ...redirects.filter((r) => r.op === '<').map((r) => r.target)]] : [];
    folders.passed(next);
  }
  return found;
}

function changeFolder(words, here, folders, { next, plain, loops }) {
  const { shell } = here[0];
  const to = words.slice(1).find((w) => !(shell === 'cmd' && /^\/d$/i.test(w)));
  if (to === undefined && shell === 'cmd') return null; // cmd's bare cd prints the folder; sh's goes home
  if (to === undefined || to === '-' || !here.every((ctx) => stays(to, ctx))) return OUTSIDE;
  if (loops || /[*?]/.test(to) || here.length > MAX_FOLDERS) return UNSURE_FOLDER;
  folders.moved(here.map((ctx) => full(to, ctx)), next, plain);
  return null;
}
