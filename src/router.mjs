import { AGENTS } from './transcript.mjs';

/** Parse one line of user input into an action. Pure; no I/O. */
export function parseInput(line, defaultTargets = AGENTS) {
  const s = line.trim();
  if (!s) return { kind: 'noop' };
  if (s.startsWith('/')) {
    const [name, ...rest] = s.slice(1).split(/\s+/);
    return { kind: 'command', name: name.toLowerCase(), args: rest, raw: s.slice(1 + name.length).trim() };
  }
  const m = s.match(/^@(claude|grok|both|all)\b[:,]?\s*([\s\S]*)$/i);
  if (m) {
    const who = m[1].toLowerCase();
    const targets = who === 'both' || who === 'all' ? [...AGENTS] : [who];
    return { kind: 'say', targets, text: m[2].trim() };
  }
  return { kind: 'say', targets: [...defaultTargets], text: s };
}

export const otherOf = (a) => AGENTS.find((x) => x !== a);
