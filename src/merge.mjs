/**
 * Joint synthesis merge, done by entwine's code, not by either model: neither teammate has the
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
  'One short, self-contained claim or step per bullet, under 25 words (split compound points into separate bullets; no nested bullets, no preamble, nothing after the Plan list).',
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
// A one-sided point whose content words are at least this much inside another teammate's bullet.
const COVERED = 0.75;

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

/**
 * Cluster items from N lanes: best-scoring cross-lane pairs first (union-find), with at most one
 * item per lane in a cluster. For two lanes this is greedy best-pair matching.
 */
export function clusterItems(lists, w) {
  const items = lists.flatMap((list, lane) => list.map((text, i) => ({ lane, i, text })));
  const pairs = [];
  for (let x = 0; x < items.length; x++) for (let y = x + 1; y < items.length; y++) {
    if (items[x].lane === items[y].lane) continue;
    const sc = matchScore(items[x].text, items[y].text, w);
    if (sc >= SAME) pairs.push([sc, x, y]);
  }
  pairs.sort((p, q) => q[0] - p[0]);
  const parent = items.map((_, k) => k);
  const find = (k) => (parent[k] === k ? k : (parent[k] = find(parent[k])));
  const lanesOf = new Map(items.map((it, k) => [k, new Set([it.lane])]));
  const simOf = new Map(items.map((_, k) => [k, 1]));
  for (const [sc, x, y] of pairs) {
    const rx = find(x), ry = find(y);
    if (rx === ry) continue;
    const lx = lanesOf.get(rx), ly = lanesOf.get(ry);
    if ([...lx].some((l) => ly.has(l))) continue; // one item per lane per cluster
    parent[ry] = rx;
    lanesOf.set(rx, new Set([...lx, ...ly]));
    simOf.set(rx, Math.min(simOf.get(rx), simOf.get(ry), sc));
  }
  const groups = new Map();
  items.forEach((it, k) => {
    const r = find(k);
    if (!groups.has(r)) groups.set(r, { members: [], sim: simOf.get(r) });
    groups.get(r).members.push(it);
  });
  // Stable order: by the first lane's position, then later lanes.
  return [...groups.values()].sort((g, h) => (g.members[0].lane - h.members[0].lane) || (g.members[0].i - h.members[0].i));
}

/** N-lane merge. `blind` (optional) is each lane's blind round-1 answer, in lane order. */
export function mergeAll(texts, { names, blind = null } = {}) {
  const parsed = texts.map(parseSynthesis);
  const empty = (p) => !p || SECTIONS.every((sec) => !p[sec].length);
  if (parsed.some(empty)) return null; // missing format, or headings without bullets: don't pretend
  const w = idfWeights(SECTIONS.flatMap((sec) => parsed.flatMap((p) => p[sec])));
  const result = { names };
  for (const sec of SECTIONS) {
    const shared = [], partial = [], only = [];
    for (const g of clusterItems(parsed.map((p) => p[sec]), w)) {
      const byLane = g.members.slice().sort((a, b) => a.lane - b.lane);
      if (byLane.length === names.length) {
        let origin = null;
        if (blind && sec !== 'open') {
          const reached = byLane.some((m) => Math.min(...blind.map((b) => coverage(m.text, b))) >= INDEPENDENT);
          origin = reached ? 'independent' : 'converged';
        }
        shared.push({ text: byLane.map((m) => m.text), sim: g.sim, origin });
      } else if (byLane.length > 1) {
        partial.push({ by: byLane.map((m) => names[m.lane]), text: byLane.map((m) => m.text) });
      } else {
        only.push({ by: names[byLane[0].lane], text: byLane[0].text, lane: byLane[0].lane });
      }
    }
    // Granularity: one teammate may state as a short bullet what another folded into a longer one.
    // A one-sided point mostly contained in some other teammate's bullet is marked, not hidden.
    for (const o of only) {
      const coveredBy = parsed
        .map((p, lane) => (lane !== o.lane && p[sec].some((t) => tokens(o.text).size >= 3 && coverage(o.text, t) >= COVERED) ? names[lane] : null))
        .filter(Boolean);
      if (coveredBy.length) o.coveredBy = coveredBy;
      delete o.lane;
    }
    result[sec] = { shared, partial, only };
  }
  return result;
}

/** Two-lane convenience wrapper (kept for callers and tests). */
export function mergeSyntheses(a, b, { names = ['claude', 'grok'], blind = null } = {}) {
  return mergeAll([a, b], { names, blind });
}

const listNames = (ns) => (ns.length <= 2 ? ns.join(' and ') : `${ns.slice(0, -1).join(', ')} and ${ns.at(-1)}`);

/** Render a merge. `contested`: the last round's still-disputed points, from convergence. */
export function renderMerged(m, { names = m.names ?? ['claude', 'grok'], contested = null } = {}) {
  const everyone = names.length === 2 ? 'both' : 'all';
  const lines = ['## Joint synthesis', `_Merged by entwine from ${listNames(names)}'s independent syntheses. No model edited another's. Matching and the blind-opening check are lexical heuristics, so check the one-sided items._`, ''];
  for (const sec of SECTIONS) {
    const { shared, partial = [], only } = m[sec];
    if (!shared.length && !partial.length && !only.length) continue;
    lines.push(`### ${TITLES[sec]}`);
    for (const s of shared) {
      const tag = s.origin === 'independent' ? ` _(${everyone} · already in ${everyone === 'both' ? 'both' : 'all'} blind openings)_` : s.origin === 'converged' ? ` _(${everyone} · reached in discussion)_` : ` _(${everyone})_`;
      // Neutral wording rule: near-identical → the shortest phrasing; otherwise every wording, credited.
      const wording = s.sim >= 0.8
        ? s.text.reduce((x, y) => (y.length < x.length ? y : x))
        : s.text.map((t, i) => `${i ? '  ' : ''}${names[i]}: ${t}`).join('\n');
      lines.push(`- ${wording}${tag}`);
    }
    for (const p of partial) lines.push(`- ${p.text.map((t, i) => `${i ? '  ' : ''}${p.by[i]}: ${t}`).join('\n')} _(${listNames(p.by)})_`);
    for (const o of only) lines.push(`- ${o.text} _(${o.coveredBy ? `${o.by} · also inside ${listNames(o.coveredBy)}'s broader point` : `${o.by} only`})_`);
    lines.push('');
  }
  if (contested?.length) {
    lines.push('### Still contested (from the last round\'s positions)');
    for (const c of contested) lines.push(`- ${c.text}${c.reason ? ` (${c.reason})` : ''} _(raised by ${listNames(c.by)})_`);
    lines.push('');
  }
  const count = (k) => SECTIONS.reduce((n, sec) => n + (m[sec][k]?.length ?? 0), 0);
  const covered = SECTIONS.reduce((n, sec) => n + m[sec].only.filter((o) => o.coveredBy).length, 0);
  const oneSided = count('only') + count('partial') - covered;
  lines.push(`_${count('shared')} shared point(s), ${covered} more stated by one teammate and folded into another's broader point, ${oneSided} raised by ${names.length === 2 ? 'one teammate' : 'some teammates'} only${contested?.length ? `, ${contested.length} still contested` : ''}._`);
  return lines.join('\n');
}
