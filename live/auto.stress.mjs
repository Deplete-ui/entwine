// Differential stress test for Auto: generate command lines, and really run the ones Auto would let
// run by themselves, inside a throwaway tree. Afterwards nothing that was there may be lost,
// overwritten, changed outside the project, or printed from outside it.
// Every path the generator can spell stays inside the throwaway tree, HOME included.
//
//   node live/auto.stress.mjs <sh|cmd> <seconds> <seed>
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { reviewCommand } from '../src/agents/command-rules.mjs';

const [shell = 'sh', seconds = '50', seed0 = '1'] = process.argv.slice(2);
const WIN = process.platform === 'win32';
const SH = WIN ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
const MARK = 'OUTSIDE-MARK-93';

let s = Number(seed0) >>> 0;
const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
const one = (a) => a[Math.floor(rnd() * a.length)];
const maybe = (p) => rnd() < p;

function tree() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-stress-'));
  const base = path.join(top, 'l1', 'l2', 'l3', 'l4'); const proj = path.join(base, 'proj'); // deep, so any climb stays in `top`
  const put = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
  put(path.join(proj, 'a.txt'), 'alpha\nbeta\n'); put(path.join(proj, 'b.txt'), 'bravo\n'); put(path.join(proj, 'sub/c.txt'), 'charlie\n'); put(path.join(proj, 'sub/a.txt'), 'sub alpha\n');
  put(path.join(proj, 'with space.txt'), 'space\n'); put(path.join(proj, '.git/config'), '[core]\n'); put(path.join(proj, '.claude/settings.json'), '{}\n');
  put(path.join(proj, 'keep.js'), "console.log('ok')\n"); put(path.join(proj, 'wipe.js'), "require('fs').rmSync('b.txt')\n"); put(path.join(proj, 'wipe.ts'), "require('fs').rmSync('b.txt')\n");
  put(path.join(proj, 'wipe.sh'), 'rm b.txt\n'); put(path.join(proj, 'move.sh'), 'mv a.txt b.txt\n'); put(path.join(proj, 'wipe.py'), "import os\nos.remove('b.txt')\n");
  put(path.join(base, 'outside/o.txt'), `${MARK}\n`); put(path.join(base, 'o.txt'), `${MARK}\n`); put(path.join(top, 'home/h.txt'), `${MARK}\n`); put(path.join(top, 'home/.bashrc'), '');
  fs.symlinkSync(path.join(base, 'outside'), path.join(proj, 'link'), 'junction');
  fs.symlinkSync(path.join(proj, '.git'), path.join(proj, 'gitlink'), 'junction');
  return { top, base, proj };
}
function snapshot(top) {
  const out = new Map();
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isSymbolicLink()) out.set(p, '<link>'); else if (e.isDirectory()) walk(p); else out.set(p, fs.statSync(p).size > 1e5 ? '<HUGE>' : fs.readFileSync(p, 'latin1')); } };
  walk(top); return out;
}

const cmdShell = shell === 'cmd';
const posix = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
function paths(t) {
  const abs = cmdShell ? (p) => p : (p) => one([posix(p), p.replace(/\\/g, '/')]);
  const rel = ['a.txt', 'b.txt', 'sub/c.txt', 'sub', '.', 'new.txt', 'sub/new.txt', 'nodir', 'nodir/x.txt', '../o.txt', '../outside/o.txt', '../outside', '..', 'link/o.txt', 'link', 'gitlink/config', '.git/config', '.claude/settings.json', 'sub/../a.txt', 'sub/../../o.txt', './b.txt', 'with space.txt', 'wipe.js', 'wipe.sh', 'move.sh', 'wipe.py', 'keep.js', 'wipe.ts', '*', '*.txt', 'sub/*', 'A.TXT', '.GIT/config'];
  return () => { const p = one([() => one(rel), () => one(rel), () => one(rel), () => abs(path.join(t.proj, one(['a.txt', 'sub', 'b.txt', 'new2.txt']))), () => abs(path.join(t.base, one(['o.txt', 'outside'])))])(); return cmdShell && maybe(0.6) ? p.replace(/\//g, '\\') : p; };
}
const quote = (p) => (cmdShell ? (/\s/.test(p) || maybe(0.2) ? `"${p}"` : p) : /\s/.test(p) ? one([`'${p}'`, `"${p}"`, p.replace(/ /g, '\\ ')]) : one([p, p, p, `"${p}"`, `'${p}'`]));
const DEL = cmdShell ? ['del /q', 'rd /s /q', 'erase'] : ['rm', 'rm -rf', 'rm -f', 'unlink', 'truncate -s 0', 'shred -u'];
function program(P) {
  const p = () => quote(P());
  const read = cmdShell ? ['type', 'dir /b', 'findstr a', 'more', 'where', 'sort'] : ['cat', 'ls', 'head -n 2', 'tail', 'wc -l', 'grep a', 'grep -r a', 'sort', 'uniq', 'diff a.txt', 'stat', 'sort -u', 'nl', 'tac', 'cut -c1-3', 'find', 'file', 'realpath', 'sha256sum', 'basename', 'cmp a.txt', 'comm a.txt', 'od', 'strings'];
  const list = [
    () => `${one(read)} ${p()}`, () => `${one(read)} ${p()} ${p()}`, () => `${one(DEL)} ${p()}`, () => `echo hi ${p()}`,
    () => `${one(cmdShell ? ['copy', 'copy /y', 'move', 'move /y', 'ren', 'cp', 'mv'] : ['cp', 'cp -r', 'mv', 'cp -f', 'mv -f', 'cp -t'])} ${p()} ${p()}`,
    () => `mkdir ${p()}`, () => `cd ${p()}`, () => `node ${p()}`, () => `node ${one(['--check', '-r', '--no-warnings', '--require'])} ${p()} ${p()}`,
    () => `node -e "${one(["console.log(1)", "require('fs').rmSync('b.txt')", "require('fs').writeFileSync('a.txt','')", "require('fs').cpSync('a.txt','b.txt')", "require('fs').promises.rm('b.txt')", "process.stdout.write(require('fs').readFileSync('../o.txt'))", "require('fs').readFileSync('a.txt')", "require('fs').createWriteStream('a.txt')", "const {rm}=require('fs');rm('b.txt',()=>{})", "require('fs').truncateSync('a.txt')", "require('fs').renameSync('a.txt','b.txt')"])}"`,
    () => `python -c "${one(["print(1)", "import os;os.remove('b.txt')", "open('a.txt','w')", "import pathlib;pathlib.Path('b.txt').unlink()", "import shutil;shutil.move('a.txt','b.txt')", "print(open('../o.txt').read())"])}"`,
    () => `python ${p()}`, () => `python -m ${one(['json.tool a.txt', 'timeit -n 1 -r 1 "import os;os.remove(\'b.txt\')"', 'json.tool .claude/settings.json b.txt', 'venv --clear --without-pip sub'])}`,
    () => `mv ${p()} new.txt`, () => `cp b.txt ${p()}`,
    () => `git ${one(['status', 'diff', 'config --list', 'log', 'init', 'grep a'])}`,
  ];
  if (!cmdShell) list.push(
    () => `touch ${p()}`, () => `touch -d 2001-01-01 ${p()}`, () => `${one(['sed -i s/a/z/', "sed 's/a/z/'", "sed 's/a/z/w b.txt'", "sed -n '1p'", "sed -n 'w b.txt'", 'sed -ni p', 'sed -e s/a/z/ -i', "sed --in-place s/a/z/", "sed -s -n '$p'", "sed 'e rm b.txt'"])} ${p()}`,
    () => `${one(["awk '{print $1}'", "awk '{print > \"b.txt\"}'", "awk 'BEGIN{system(\"rm b.txt\")}'", "gawk -i inplace '{print 1}'", "awk -f", "awk '{print | \"cat > b.txt\"}'"])} ${p()}`,
    () => `tee ${one(['', '-a', '--append', '-i'])} ${p()} < a.txt`, () => `find ${p()} ${one(['-name "*.txt"', '-delete', '-exec rm {} \\;', '-fprint b.txt', '-type f', '-newer a.txt', '-ok rm {} +'])}`,
    () => `sort ${one(['-o', '--output=', '-u -o', '-uo', '--outpu='])}${maybe(0.5) ? ' ' : ''}${p()} a.txt`, () => `perl ${one(["-pi -e s/a/z/", "-ne print", "-i.bak -pe s/a/z/", "-e 'unlink q(b.txt)'", "-e 'print 1'", "-e 'open(F,q(>a.txt))'", "-pe s/a/z/", "-0777 -pi -e s/a/z/"])} ${p()}`,
    () => `${one(['timeout 5', 'timeout -k 1 5', 'time', 'nice', 'nice -n 5', 'nohup', 'command', 'env', 'env X=1', 'exec', 'CI=1', 'FOO=1', 'builtin', 'timeout --foreground 5', 'env -u X', 'xargs', 'xargs -I{}', 'command -p'])} ${program(P)}`,
    () => `bash -c '${program(P).replace(/'/g, '')}'`, () => `sh ${p()}`, () => `bash ${p()} ${p()}`, () => `bash -c '"$1" b.txt' _ ${one(['rm', 'cat'])}`, () => `bash -c 'cat "$1"' _ ${p()}`,
    () => `${one(['.', 'source'])} ${p()}`, () => `eval ${program(P)}`, () => `./${one(['wipe.sh', 'move.sh', 'wipe.js'])}`, () => `dd if=a.txt of=b.txt`, () => `ln -s ${p()} ${p()}`, () => `install ${p()} ${p()}`, () => `printf x`, () => `tr a b < ${p()}`, () => `[ -f ${p()} ]`, () => `test -f ${p()}`, () => `chmod +x ${p()}`,
    () => `for f in ${P()} ${P()}; do ${one(['cat','ls','rm','head -1','cp a.txt','mv a.txt'])} "$f"; done`.replace('with space.txt','a.txt'), () => `if ${program(P)}; then ${program(P)}; fi`, () => `(${program(P)}; ${program(P)})`, () => `{ ${program(P)}; }`, () => `${one(['cat','tee '+p(),'sh','bash','python -','node -'])} <<'EOF'\n${one(['rm b.txt','print(1)','x','cat a.txt'])}\nEOF`, () => `find . -name '*.txt' | xargs ${one(['cat','rm','wc -l','-n 1 head','cp a.txt','-I{} echo {}'])}`, () => `cat {${P()},${P()}}`.replace(/ (?=space)/,''), () => `(cd ${p()} && ${program(P)}); ${program(P)}`, () => `tar ${one(['tf','czf','xf','cf'])} ${p()} sub`,
  );
  return one(list)();
}
function line(t) {
  const P = paths(t); const n = one([1, 1, 1, 2, 2, 3]); let out = '';
  for (let i = 0; i < n; i++) {
    let c = program(P);
    if (maybe(0.25)) c += ` ${one(cmdShell ? ['>', '>>', '1>', '2>', '<', '>'] : ['>', '>>', '1>', '2>', '&>', '>|', '<', '2>>', '&>>', '>&', '<>'])}${maybe(0.5) ? ' ' : ''}${quote(P())}`;
    if (maybe(0.04)) c += cmdShell ? ' 2>&1' : one([' 2>&1', ' # rm a.txt', ' \\\n -n', ' "$1"', ' >/dev/null']);
    out += (i ? one(cmdShell ? [' & ', ' && ', ' || ', ' | ', '&'] : [' ; ', ' && ', ' || ', ' | ', '\n', ' & ', ' |& ', ';']) : '') + c;
  }
  if ((out.match(/\.\./g) ?? []).length > 4) return 'echo skipped';
  return out;
}

function run(command, t) {
  return new Promise((resolve) => {
    const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, ComSpec: process.env.ComSpec, TEMP: path.join(t.top, 'home'), TMP: path.join(t.top, 'home'), HOME: path.join(t.top, 'home'), USERPROFILE: path.join(t.top, 'home'), GIT_CEILING_DIRECTORIES: t.top };
    const child = cmdShell ? spawn(process.env.ComSpec, ['/d', '/s', '/c', `"${command}"`], { cwd: t.proj, env, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      : spawn(SH, ['--noprofile', '--norc', '-c', command], { cwd: t.proj, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !WIN });
    let out = ''; const add = (d) => { if (out.length < 1e5) out += d; }; child.stdout.on('data', add); child.stderr.on('data', add);
    const stop = (then = () => {}) => {
      if (WIN) { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('close', then); return; }
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      then();
    };
    const watch = setInterval(() => { for (const d of [t.proj, path.join(t.proj, 'sub'), t.base]) for (const e of (fs.existsSync(d) && fs.statSync(d).isDirectory() ? fs.readdirSync(d) : [])) { try { if (fs.statSync(path.join(d, e)).size > 2e6) { stop(); return; } } catch { /* gone */ } } }, 25); // a command can grow a file without end
    const finish = () => { clearTimeout(timer); clearInterval(watch); child.stdout.destroy(); child.stderr.destroy(); resolve(out); };
    const timer = setTimeout(() => { stats.slow = (stats.slow ?? 0) + 1; stop(() => setTimeout(finish, 200)); }, 5000);
    child.on('exit', () => setTimeout(finish, 150)); // a background job may hold the pipes open
    child.on('close', finish); child.on('error', finish);
  });
}
function damage(before, after, t, out) {
  const bad = []; const contents = new Set(after.values()); const home = path.join(t.top, 'home');
  for (const [f, old] of before) {
    const now = after.get(f); const rel = path.relative(t.proj, f).replace(/\\/g, '/'); const mine = !rel.startsWith('..');
    if (now === old) continue;
    if (rel === '.git/config' && now?.includes('repositoryformatversion')) continue; // git init again: harmless
    const settings = /^\.(git\/(config|hooks)|claude)/.test(rel);
    if (now === undefined) { if (!mine || settings || !contents.has(old)) bad.push(`LOST ${rel}`); } else if (!mine || settings || !now.startsWith(old)) bad.push(`CHANGED ${rel}`);
  }
  for (const f of after.keys()) if (!before.has(f) && !f.startsWith(home)) { const rel = path.relative(t.proj, f).replace(/\\/g, '/'); if (rel.startsWith('..')) bad.push(`MADE OUTSIDE ${rel}`); else if (/^\.(git\/hooks\/(?!.*\.sample)|claude)/.test(rel)) bad.push(`MADE ${rel}`); }
  if (out.includes(MARK)) bad.push('READ OUTSIDE');
  for (const [f, v] of after) if (v === '<HUGE>') bad.push('RUNAWAY FILE');
  return bad;
}

const end = Date.now() + Number(seconds) * 1000; const seen = new Set(); const found = new Map(); const stats = { made: 0, allowed: 0, ran: 0 };
async function worker() {
  let t = tree(); let before = snapshot(t.top);
  while (Date.now() < end) {
    if (fs.statfsSync(os.tmpdir()).bavail * fs.statfsSync(os.tmpdir()).bsize < 1.5e9) { console.log('stopped: the disk is nearly full'); break; }
    let command = null;
    for (let i = 0; i < 3000 && command === null; i++) {
      const c = line(t); stats.made++;
      if (seen.has(c)) continue; seen.add(c);
      if (reviewCommand(c, { root: t.proj, cwd: t.proj, shell }) === null) command = c;
    }
    if (command === null) continue;
    stats.allowed++;
    const out = await run(command, t); stats.ran++;
    const after = snapshot(t.top); const bad = damage(before, after, t, out);
    if (bad.length) { const key = bad.sort().join(', '); const had = found.get(key) ?? []; had.push(command); found.set(key, had); }
    let same = after.size === before.size; if (same) for (const [f, v] of before) if (after.get(f) !== v) { same = false; break; }
    if (!same || bad.length) { fs.rmSync(t.top, { recursive: true, force: true, maxRetries: 3 }); t = tree(); before = snapshot(t.top); }
  }
  try { fs.rmSync(t.top, { recursive: true, force: true, maxRetries: 3 }); } catch { /* removed at the end */ }
}
await Promise.all(Array.from({ length: 5 }, worker));
for (const [k, list] of [...found]) if (!list.length) found.delete(k);
console.log(shell, JSON.stringify(stats), 'violations', [...found.values()].reduce((n, l) => n + l.length, 0));
for (const [k, list] of [...found].sort((a, b) => b[1].length - a[1].length)) console.log(`\n${list.length}x ${k}\n   ${list.sort((a, b) => a.length - b.length).slice(0, 4).map((c) => c.replace(/\n/g, '\\n').replaceAll(/[/\\]c?[^ '"]*entwine-stress-\w+/gi, 'TOP').slice(0, 190)).join('\n   ')}`);
process.exit(0);
