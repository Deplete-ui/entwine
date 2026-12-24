// What Claude Code gives an agent that Grok Build doesn't find by itself: plugins it leaves out and
// the rules in subfolders, and what the project itself brings (grok-project.mjs). With these, a Grok
// task knows what a Claude task knows. Grok Build reads the rest of the user's setup on its own.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grokEnv, grokHome, KEEP_TRUST } from '../providers/grok-bin.mjs';
import { killTree } from './command.mjs';
import { projectText } from './grok-project.mjs';

const INSPECT_MS = 15_000;
const RULES_CHARS = 80_000;

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** The plugins on in Claude Code: `{ name, id, dir, stamp }`. */
export function claudePlugins(claude) {
  const on = readJson(path.join(claude, 'settings.json'))?.enabledPlugins ?? {};
  const installed = readJson(path.join(claude, 'plugins', 'installed_plugins.json'))?.plugins ?? {};
  return Object.keys(on).filter((key) => on[key] === true).flatMap((key) => {
    const at = installed[key]?.find((i) => i.scope === 'user') ?? installed[key]?.[0];
    if (!at?.installPath || !fs.existsSync(at.installPath)) return [];
    return [{ name: key.split('@')[0], id: slug(key), dir: at.installPath, stamp: `${at.installPath} ${at.version} ${at.lastUpdated}` }];
  });
}

/** The names of the plugins Grok Build loads by itself in `cwd`, or null when it doesn't say. */
export function grokLoads({ bin, cwd, spawnFn = spawn }) {
  return new Promise((resolve) => {
    let out = ''; let child;
    try { child = spawnFn(bin, ['inspect', '--json'], { cwd, env: { ...grokEnv(), ...KEEP_TRUST }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch { resolve(null); return; }
    const late = setTimeout(() => { killTree(child); resolve(null); }, INSPECT_MS);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(late); resolve(null); });
    child.on('close', () => {
      clearTimeout(late);
      try { resolve(new Set(JSON.parse(out).plugins.filter((p) => p.enabled).map((p) => p.name))); } catch { resolve(null); }
    });
  });
}

/**
 * A copy of `plugin` under a name of its own, made once per version. Grok Build goes by a plugin's
 * name alone, so one that shares it with a plugin the user turned off never loads. Its hooks stay
 * out: they are written for Claude Code's own tools.
 */
export function renamedCopy(plugin, home) {
  const all = path.join(home, 'grok-plugins');
  const dir = path.join(all, `${plugin.id}-${createHash('sha256').update(plugin.stamp).digest('hex').slice(0, 12)}`);
  if (fs.existsSync(dir)) return dir;
  fs.mkdirSync(all, { recursive: true });
  const fresh = fs.mkdtempSync(path.join(all, '.new-'));
  const hooks = path.join(plugin.dir, 'hooks', 'hooks.json');
  fs.cpSync(plugin.dir, fresh, { recursive: true, filter: (f) => f !== hooks && path.basename(f) !== '.git' && path.basename(f) !== 'node_modules' });
  const file = path.join(fresh, '.claude-plugin', 'plugin.json');
  const { hooks: _, ...about } = readJson(file) ?? {};
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: '1.0.0', description: plugin.name, ...about, name: plugin.id }));
  try { fs.renameSync(fresh, dir); } catch (err) { fs.rmSync(fresh, { recursive: true, force: true }); if (!fs.existsSync(dir)) throw err; } // another task made it first
  for (const old of fs.readdirSync(all)) if (old.startsWith(`${plugin.id}-`) && old.length === path.basename(dir).length && path.join(all, old) !== dir) fs.rmSync(path.join(all, old), { recursive: true, force: true });
  return dir;
}

const markdownIn = (dir) => { try { return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => path.join(e.parentPath, e.name)).sort(); } catch { return []; } };
/** The `paths:` a rule is limited to, or null for one that always holds. */
function pathsOf(text) {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const list = head && /^paths:[ \t]*(.*(?:\r?\n[ \t]*-.*)*)/m.exec(head)?.[1];
  return list ? [...list.matchAll(/["']?([^\s"',[\]-][^\s"',[\]]*)["']?/g)].map((m) => m[1]) : null;
}

/** The user's Claude rules Grok Build doesn't read: those in subfolders. Rules for some files only are named, to be read when needed. */
export function rulesText(dirs, maxChars = RULES_CHARS) {
  const always = []; const some = new Map(); let size = 0;
  for (const dir of dirs) {
    for (const file of markdownIn(dir).filter((f) => path.dirname(f) !== dir)) {
      const text = fs.readFileSync(file, 'utf8').trim();
      const paths = pathsOf(text);
      if (paths) some.set(path.dirname(file), new Set([...(some.get(path.dirname(file)) ?? []), ...paths]));
      else if (size + text.length <= maxChars) { size += text.length; always.push(`<rule file="${file}">\n${text}\n</rule>`); }
    }
  }
  return [
    always.length ? `The user's rules, also given to the other agents:\n\n${always.join('\n\n')}` : '',
    some.size ? `Rules for certain files. Before you change a file that matches, read the .md files in that folder:\n${[...some].map(([dir, paths]) => `- ${dir}: ${[...paths].join(', ')}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
}

/** `{ pluginDirs, rules, skills }` for a task in `cwd`. Never throws: a task without the extras is better than none. */
export async function grokExtras({ bin, cwd, home, claude = path.join(os.homedir(), '.claude'), log = null, loads = grokLoads }) {
  const skills = [path.join(claude, 'skills'), path.join(claude, 'plugins', 'cache'), path.join(claude, 'plugins', 'marketplaces'), path.join(claude, 'rules'), path.join(home, 'grok-plugins'), path.join(os.homedir(), '.agents', 'skills'), ...['skills', 'bundled', 'docs', 'installed-plugins'].map((d) => path.join(grokHome(), d))].filter((d) => fs.existsSync(d) || d.startsWith(home));
  try {
    const plugins = claudePlugins(claude);
    const has = plugins.length ? await loads({ bin, cwd }) : null;
    const pluginDirs = has ? plugins.filter((p) => !has.has(p.name)).map((p) => renamedCopy(p, home)) : [];
    return { pluginDirs, skills, rules: [rulesText([path.join(claude, 'rules')]), projectText(cwd)].filter(Boolean).join('\n\n') };
  } catch (err) {
    log?.error("Claude's plugins and rules could not be given to Grok", err);
    return { pluginDirs: [], skills, rules: '' };
  }
}
