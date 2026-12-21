/**
 * Post-hoc speaker guard. Models sometimes keep going and write the next participant's turn,
 * or open with their own speaker label. API stop sequences can't fix this here: any reply that
 * quotes the transcript (reviews, debates) contains the same strings, so a stop would cut it.
 *
 * Rules:
 * - Strip a leading self-label ("[claude]:", "claude:", "<you>") on the first line.
 * - Cut the reply at the first line that *starts* with another participant's label or a entwine
 *   structural tag, but only outside fenced code blocks and outside Markdown quote lines.
 *   A tag in the middle of a line, inside ``` fences, or in a "> " quote is legitimate quoting.
 */
const NAMES = ['claude', 'grok', 'user', 'entwine directive', 'entwine notice', 'system'];

function speakerAt(line) {
  const s = line.trimStart();
  let m = s.match(/^\[([a-z ]+)\]\s*:?/i);
  if (m && NAMES.includes(m[1].toLowerCase())) return m[1].toLowerCase();
  m = s.match(/^<(user|you|peer|file|entwine-directive|entwine-notice|transcript)\b[^>]*>/i);
  if (m) return `<${m[1].toLowerCase()}>`;
  return null;
}

export function guardReply(text, self) {
  let out = text;
  let stripped = null;

  // 1. Leading self-label.
  const first = out.match(/^\s*(\[[a-z]+\]\s*:?\s*|<you>\s*)/i);
  if (first) {
    const label = first[1].replace(/[[\]*:<>\s]/g, '').toLowerCase();
    if (label === self || label === 'you') { out = out.slice(first[0].length); stripped = first[1].trim(); }
  }
  out = out.replace(/\s*<\/you>\s*$/i, '');

  // 2. First forged turn outside fences/quotes.
  const lines = out.split('\n');
  let inFence = false;
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    else if (!inFence && !/^\s*>/.test(line)) {
      const who = speakerAt(line);
      if (who && who !== self) {
        const removed = out.slice(offset);
        return {
          text: out.slice(0, offset).trimEnd(),
          guard: { reason: `forged ${who} turn`, cutChars: removed.length, stripped },
        };
      }
    }
    offset += line.length + 1;
  }
  return { text: out, guard: stripped ? { reason: `stripped self-label ${stripped}`, cutChars: 0, stripped } : null };
}
