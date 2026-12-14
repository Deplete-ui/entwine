/**
 * Joint synthesis merge, done by duet's code, not by either model: neither teammate has the
 * final say over the other. Each writes a synthesis in a fixed format; we match their items
 * lexically and show what both concluded, what only one raised (credited), and, using the blind
 * opening, whether a shared conclusion was reached independently or converged on in discussion.
 *
 * Matching is lexical (stemmed word overlap), so it's a heuristic: it errs toward listing two
 * paraphrases separately rather than wrongly merging different claims.
 */
export const SECTIONS = ['agreed', 'open', 'plan'];
const TITLES = { agreed: 'Agreed', open: 'Open questions', plan: 'Plan' };

export const SYNTH_FORMAT = [
  'Use exactly these three Markdown headings, each followed by a bullet list:',
  '## Agreed',
  '## Open questions',
  '## Plan',
  'One short, self-contained claim or step per bullet (no nested bullets, no preamble, nothing after the Plan list).',
].join('\n');

const STOP = new Set('the a an and or but of to in on for with at by from as is are be been being it its this that these those we you they i our your their not no yes can could should would will may might must do does did have has had than then so if into about over under more most less least very just also only use using via per each both either any all some such which who what when where why how there here was were ship build write add start make keep move implement create'.split(' ')); // generic plan verbs carry no content

export function stem(w) {
  return w.replace(/(ingly|edly|ing|ed|ies|es|s|ly)$/, (m) => (m === 'ies' ? 'y' : '')).slice(0, 8);
}

export function tokens(s) {
  return new Set((s.toLowerCase().match(/[a-z0-9][a-z0-9+#.-]*/g) ?? []).map((w) => w.replace(/[.-]+$/, '')).filter((w) => w.length > 2 && !STOP.has(w)).map(stem));
}

export function similarity(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return (2 * inter) / (A.size + B.size);
}

/** Share of `item`'s content words that also appear in `text`. */
export function coverage(item, text) {
  const I = tokens(item), T = tokens(text);
  if (!I.size) return 0;
  let hit = 0;
  for (const t of I) if (T.has(t)) hit++;
  return hit / I.size;
}

export function parseSynthesis(text) {
  const out = { agreed: [], open: [], plan: [] };
  let cur = null, found = false;
  for (const line of text.split('\n')) {
    const h = line.match(/^\s*#{1,4}\s*(.+?)\s*:?\s*$/) || line.match(/^\s*\*\*(.+?)\*\*\s*:?\s*$/);
    if (h) {
      const t = h[1].toLowerCase();
      cur = /agree/.test(t) ? 'agreed' : /open|question|disagree|unresolved/.test(t) ? 'open' : /plan|next|step|recommend/.test(t) ? 'plan' : null;
      if (cur) found = true;
      continue;
    }
    const b = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (b && cur) out[cur].push(b[1].trim());
  }
  return found ? out : null;
}

export const SAME = 0.5;     // Dice similarity to count two bullets as the same point
const SAME_SHORT = 0.7;      // IDF-weighted overlap, for short bullets only (where Dice under-matches)
const SHORT = 4;             // "short" = at most this many content words
// A shared point counts as "already in both blind openings" if, for its better-matching wording,
// at least this share of its content words appears in EACH teammate's blind answer. Calibrated
// on a live 3-round transcript (reviews/p2-collab.jsonl): synthesized bullets add elaboration
// words that were never in the openings, so a high bar marks everything "reached in discussion".
const INDEPENDENT = 0.4;

/** IDF weights over every bullet in both syntheses: distinctive words count more than "ship". */
function idfWeights(items) {
  const df = new Map();
  for (const it of items) for (const t of tokens(it)) df.set(t, (df.get(t) ?? 0) + 1);
  return (t) => Math.log(1 + items.length / (df.get(t) ?? 1));
}

/** Weighted overlap coefficient: shared weight / weight of the smaller bullet. */
function weightedOverlap(a, b, w) {
  const A = tokens(a), B = tokens(b);
  const sum = (S) => [...S].reduce((n, t) => n + w(t), 0);
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += w(t);
  const denom = Math.min(sum(A), sum(B));
  return denom ? inter / denom : 0;
}

function matchScore(a, b, w) {
  const dice = similarity(a, b);
  if (dice >= SAME) return dice;
  const short = Math.min(tokens(a).size, tokens(b).size) <= SHORT;
  const wov = short ? weightedOverlap(a, b, w) : 0;
  return wov >= SAME_SHORT ? SAME : dice; // counts as a match, ranked below clear Dice matches
}

export function mergeSyntheses(a, b, { names = ['claude', 'grok'], blind = null } = {}) {
  const pa = parseSynthesis(a), pb = parseSynthesis(b);
  const empty = (p) => SECTIONS.every((sec) => !p[sec].length);
  if (!pa || !pb || empty(pa) || empty(pb)) return null; // headings without bullets: don't pretend
  const result = {};
  const w = idfWeights(SECTIONS.flatMap((sec) => [...pa[sec], ...pb[sec]]));
  for (const sec of SECTIONS) {
    const A = pa[sec], B = pb[sec];
    // Greedy best-pair matching above threshold.
    const pairs = [];
    A.forEach((x, i) => B.forEach((y, j) => { const s = matchScore(x, y, w); if (s >= SAME) pairs.push([s, i, j]); }));
    pairs.sort((p, q) => q[0] - p[0]);
    const usedA = new Set(), usedB = new Set(), shared = [];
    for (const [s, i, j] of pairs) {
      if (usedA.has(i) || usedB.has(j)) continue;
      usedA.add(i); usedB.add(j);
      let origin = null;
      if (blind && sec !== 'open') {
        const both = [A[i], B[j]].some((t) => Math.min(coverage(t, blind[0]), coverage(t, blind[1])) >= INDEPENDENT);
        origin = both ? 'independent' : 'converged';
      }
      shared.push({ text: [A[i], B[j]], sim: s, origin });
    }
    result[sec] = {
      shared,
      only: [
        ...A.filter((_, i) => !usedA.has(i)).map((text) => ({ by: names[0], text })),
        ...B.filter((_, j) => !usedB.has(j)).map((text) => ({ by: names[1], text })),
      ],
    };
  }
  return result;
}

export function renderMerged(m, { names = ['claude', 'grok'] } = {}) {
  const lines = ['## Joint synthesis', `_Merged by duet from ${names[0]}'s and ${names[1]}'s independent syntheses. Neither model edited the other's. Matching and the blind-opening check are lexical heuristics, so check the one-sided items._`, ''];
  for (const sec of SECTIONS) {
    const { shared, only } = m[sec];
    if (!shared.length && !only.length) continue;
    lines.push(`### ${TITLES[sec]}`);
    for (const s of shared) {
      const tag = s.origin === 'independent' ? ' _(both · already in both blind openings)_' : s.origin === 'converged' ? ' _(both · reached in discussion)_' : ' _(both)_';
      // Neutral wording rule: near-identical → the shorter phrasing; otherwise both, each credited.
      const wording = s.sim >= 0.8
        ? (s.text[0].length <= s.text[1].length ? s.text[0] : s.text[1])
        : `${names[0]}: ${s.text[0]}\n  ${names[1]}: ${s.text[1]}`;
      lines.push(`- ${wording}${tag}`);
    }
    for (const o of only) lines.push(`- ${o.text} _(${o.by} only)_`);
    lines.push('');
  }
  const counts = SECTIONS.reduce((c, s) => ({ shared: c.shared + m[s].shared.length, only: c.only + m[s].only.length }), { shared: 0, only: 0 });
  lines.push(`_${counts.shared} shared point(s), ${counts.only} raised by one teammate only._`);
  return lines.join('\n');
}
