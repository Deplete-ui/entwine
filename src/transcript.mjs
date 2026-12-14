import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const AGENTS = ['claude', 'grok'];

/** Append-only canonical event log. Source of truth for every provider's view. */
export class Transcript {
  constructor({ file = null, events = [] } = {}) {
    this.file = file;
    this.events = events;
  }

  static open(file) {
    const events = fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    return new Transcript({ file, events });
  }

  static defaultFile(dir = path.join(os.homedir(), '.duet', 'sessions')) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    return path.join(dir, `${stamp}.jsonl`);
  }

  append(author, text, meta = {}) {
    const ev = { id: crypto.randomUUID(), ts: new Date().toISOString(), author, text, meta };
    this.events.push(ev);
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, JSON.stringify(ev) + '\n');
    }
    return ev;
  }

  lastBy(author) {
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].author === author) return this.events[i];
    return null;
  }

  /** Most recent events whose total text fits in maxChars (cheap context guard). */
  window(maxChars) {
    const out = [];
    let used = 0;
    for (let i = this.events.length - 1; i >= 0; i--) {
      used += this.events[i].text.length;
      if (used > maxChars && out.length) break;
      out.unshift(this.events[i]);
    }
    return out;
  }

  toMarkdown() {
    return this.events
      .map((e) => `### ${e.author}${e.meta?.directive ? ` _(${e.meta.directive})_` : ''}\n\n${e.text}\n`)
      .join('\n');
  }
}

export function systemPrompt(self, other) {
  return [
    `You are ${self}, one of two AI assistants in a shared terminal chat called duet.`,
    `The participants are: the user (a human), ${self} (you), and ${other} (another AI model from a different lab).`,
    `Turns in the transcript are tagged with their speaker, e.g. [user], [${other}].`,
    `Reply only as yourself. Do not prefix your reply with a speaker tag and do not write turns for anyone else.`,
    `When ${other} has spoken, engage with its points directly: agree briefly where it is right, push back with reasons where it is wrong.`,
    `Be concise and concrete.`,
  ].join(' ');
}

/**
 * Project the canonical log into an OpenAI-style chat array for `self`.
 * Own turns -> assistant; everyone else -> user, tagged by speaker. Adjacent user-role
 * turns are merged so strict-alternation APIs stay happy.
 */
export function projectMessages(events, self) {
  const other = AGENTS.find((a) => a !== self);
  const msgs = [{ role: 'system', content: systemPrompt(self, other) }];
  for (const e of events) {
    if (e.author === self) {
      msgs.push({ role: 'assistant', content: e.text });
      continue;
    }
    const tag = e.author === 'directive' ? '[duet directive]' : `[${e.author}]`;
    const content = `${tag}: ${e.text}`;
    const last = msgs[msgs.length - 1];
    if (last.role === 'user') last.content += `\n\n${content}`;
    else msgs.push({ role: 'user', content });
  }
  return msgs;
}

/** Single-prompt rendering for providers that take one prompt string (Claude Code -p). */
export function projectPrompt(events, self) {
  const body = events
    .map((e) => `[${e.author === 'directive' ? 'duet directive' : e.author}]: ${e.text}`)
    .join('\n\n');
  return `<transcript>\n${body}\n</transcript>\n\nWrite ${self}'s next turn.`;
}
