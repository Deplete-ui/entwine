import fs from 'node:fs';
import path from 'node:path';

/**
 * Export a session to an Obsidian vault: the joint synthesis and what's still contested, with
 * frontmatter. Not the raw transcript (that stays in the JSONL log, linked from the note).
 * Notes go to <vault>/entwine/YYYY-MM-DD-<slug>.md, and a link is appended to <vault>/entwine/Index.md.
 */
export function resolveVault(explicit, env = process.env) {
  return explicit || env.ENTWINE_VAULT || env.OBSIDIAN_VAULT_PATH || null;
}

export function slugify(s, max = 60) {
  return s.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_-]+/g, '-').slice(0, max).replace(/-+$/, '') || 'session';
}

/** First sentence (or line) of the question, cut at a word boundary. */
export function titleOf(q, max = 80) {
  const first = q.trim().split('\n')[0].split(/(?<=[.?!])\s/)[0].replace(/[.:]$/, '');
  return first.length <= max ? first : `${first.slice(0, max).replace(/\s+\S*$/, '')}…`;
}

const yaml = (v) => (typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(String(v)));

/** Build the note from the log. Returns { title, body } or throws if there is nothing worth filing. */
export function buildNote(transcript, { now = new Date() } = {}) {
  const ev = transcript.events;
  const lastIdx = (pred) => { for (let i = ev.length - 1; i >= 0; i--) if (pred(ev[i])) return i; return -1; };
  const synthIdx = lastIdx((e) => e.author === 'notice' && ['merged-synthesis', 'judge'].includes(e.meta?.kind));
  if (synthIdx === -1) throw new Error('nothing to export yet: the Obsidian note holds the synthesis and the dissent, so run /collab or /synth first');
  const synth = ev[synthIdx];
  let qIdx = -1;
  for (let i = synthIdx; i >= 0; i--) if (ev[i].author === 'user' && (ev[i].meta?.mode || qIdx === -1)) { qIdx = i; if (ev[i].meta?.mode) break; }
  const question = qIdx >= 0 ? ev[qIdx].text : '(no question found)';
  const session = ev.slice(Math.max(0, qIdx), synthIdx + 1);
  const conv = [...session].reverse().find((e) => e.meta?.kind === 'convergence');
  const models = [...new Set(session.filter((e) => ['claude', 'grok'].includes(e.author) && e.meta?.model).map((e) => `${e.author}: ${e.meta.model}`))];
  const billed = session.reduce((n, e) => n + (e.meta?.billed ? e.meta.costUsd ?? 0 : 0), 0);
  const rounds = session.filter((e) => e.author === 'directive' && ['blind', 'round'].includes(e.meta?.directive)).length;
  const title = titleOf(question);
  const quoted = question.length > 1500 ? `${question.slice(0, 1500).replace(/\s+\S*$/, '')}\n… (truncated; the full question is in the transcript)` : question;
  const front = [
    '---',
    `title: ${yaml(title)}`,
    `date: ${now.toISOString().slice(0, 10)}`,
    'type: entwine-session',
    'participants: [claude, grok]',
    `models: [${models.map(yaml).join(', ')}]`,
    `rounds: ${rounds}`,
    `outcome: ${yaml(synth.meta.kind === 'judge' ? 'blind-judge' : conv?.meta.status ?? 'synthesized')}`,
    `billed_usd: ${billed.toFixed(4)}`,
    ...(transcript.file ? [`transcript: ${yaml(path.resolve(transcript.file))}`] : []),
    'tags: [entwine]',
    '---',
  ];
  const body = [
    ...front,
    '',
    `# ${title}`,
    '',
    '## Question',
    '',
    quoted.split('\n').map((l) => `> ${l}`).join('\n'),
    '',
    synth.meta.kind === 'judge' ? `## Blind review (${synth.meta.judge}, teammates relabeled A/B: A = ${synth.meta.mapping?.A}, B = ${synth.meta.mapping?.B})\n\n${synth.meta.summaryText}` : synth.meta.summaryText,
    '',
    `_Exported by entwine. The full transcript stays in the session log${transcript.file ? `: \`${path.resolve(transcript.file)}\`` : ''}._`,
    '',
  ].join('\n');
  return { title, body };
}

export function exportToVault({ vault, transcript, now = new Date() }) {
  if (!vault) throw new Error('no vault: pass --vault "<path>", or set OBSIDIAN_VAULT_PATH (or ENTWINE_VAULT)');
  if (!fs.existsSync(vault) || !fs.statSync(vault).isDirectory()) throw new Error(`vault folder not found: ${vault}`);
  const { title, body } = buildNote(transcript, { now });
  const dir = path.join(vault, 'entwine');
  fs.mkdirSync(dir, { recursive: true });
  const base = `${now.toISOString().slice(0, 10)}-${slugify(title)}`;
  let name = `${base}.md`;
  for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = `${base}-${n}.md`;
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { flag: 'wx' }); // never overwrite an existing note
  const index = path.join(dir, 'Index.md');
  if (!fs.existsSync(index)) fs.writeFileSync(index, '# entwine sessions\n\n');
  fs.appendFileSync(index, `- [[entwine/${name.replace(/\.md$/, '')}|${title.replace(/[[\]|]/g, '')}]] (${now.toISOString().slice(0, 10)})\n`);
  const isVault = fs.existsSync(path.join(vault, '.obsidian'));
  return { file, index, isVault };
}
