import { similarity, SAME } from './merge.mjs';

/**
 * Convergence detection across N teammates, done in code.
 *
 * From round 2 on, each teammate ends its answer with a "### Positions" block. entwine diffs the
 * blocks: the contested set is every DISAGREE point, deduplicated across teammates. The group
 * has converged when every teammate posted a block and none disputes anything. A teammate that
 * omits the block counts as "unknown", which never triggers an early stop.
 */
export const POSITIONS_FORMAT = [
  'End your answer with a "### Positions" section saying where you now stand, one bullet per point:',
  '- AGREE: <a point you and your teammate now share>',
  '- DISAGREE: <a point you still dispute> | <one-line reason>',
  'If nothing is still in dispute, write "- DISAGREE: none". Be honest: only say none if you mean it.',
].join('\n');

export function parsePositions(text) {
  const lines = text.split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*#{1,4}\s*positions\b/i.test(lines[i])) { start = i; break; }
  if (start === -1) return null;
  const agree = [], disagree = [];
  let none = false;
  for (const line of lines.slice(start + 1)) {
    const m = line.match(/^\s*(?:[-*•]|\d+[.)])\s*\**(AGREE|DISAGREE)\**\s*:\s*(.+)$/i);
    if (!m) continue;
    const body = m[2].trim();
    if (m[1].toUpperCase() === 'AGREE') { agree.push(body); continue; }
    if (/^(none|nothing)\b[.!]?$/i.test(body)) { none = true; continue; }
    const [point, ...why] = body.split(/\s+[|—–]\s+|\s+-{1,2}\s+/);
    disagree.push({ text: point.trim(), reason: why.join(' ').trim() || null });
  }
  return { agree, disagree, none: none && !disagree.length };
}

/**
 * answers: [{ name, text }] for one round, any number of teammates.
 * Returns { status: 'converged' | 'contested' | 'unknown', contested: [{ text, reason, by }], missing }.
 */
export function assessConvergence(answers) {
  const missing = [];
  const contested = [];
  for (const { name, text } of answers) {
    const p = parsePositions(text);
    if (!p) { missing.push(name); continue; }
    for (const d of p.disagree) {
      const same = contested.find((c) => similarity(c.text, d.text) >= SAME);
      if (same) { if (!same.by.includes(name)) same.by.push(name); }
      else contested.push({ text: d.text, reason: d.reason, by: [name] });
    }
  }
  const status = missing.length ? 'unknown' : contested.length ? 'contested' : 'converged';
  return { status, contested, missing };
}

/** The "still disagree on X?" probe for the next round. */
export function probeFor(contested) {
  if (!contested.length) return '';
  return `\nStill contested after the last round:\n${contested.map((c, i) => `${i + 1}. ${c.text} (raised by ${c.by.join(' and ')})`).join('\n')}\nFor each one, say whether you still disagree and why. If your teammate has convinced you, say so plainly.`;
}
