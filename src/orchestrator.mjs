import { AGENTS } from './transcript.mjs';
import { Renderer } from './render.mjs';
import { otherOf } from './router.mjs';
import { guardReply } from './guard.mjs';

export class Orchestrator {
  constructor({ providers, transcript, out = process.stdout, maxContextChars = Number(process.env.DUET_MAX_CONTEXT_CHARS || 200_000) }) {
    this.providers = providers; // { claude, grok }
    this.transcript = transcript;
    this.out = out;
    this.maxContextChars = maxContextChars;
    this.controller = null;
  }

  get busy() { return this.controller !== null; }
  abort() { this.controller?.abort(); }

  /** Run one turn for each target concurrently against the same transcript snapshot. */
  async turn(targets) {
    // Hard limit, never silent truncation: the user decides what to drop (/trim).
    this.transcript.assertFits(this.maxContextChars);
    const snapshot = this.transcript.contextEvents();
    const renderer = new Renderer(this.out);
    this.controller = new AbortController();
    const { signal } = this.controller;
    try {
      const results = await Promise.allSettled(
        targets.map((name) => this.#runOne(name, snapshot, renderer.lane(name), signal)),
      );
      // Commit in a fixed order so the log is deterministic regardless of finish order.
      const ok = [];
      results.forEach((r, i) => {
        if (r.status !== 'fulfilled' || !r.value.text) return;
        const meta = { ...r.value.meta };
        // Log the CLI version only when it changes, so replays can explain behavior drift.
        if (meta.cliVersion && meta.cliVersion === this.#lastCliVersion(targets[i])) delete meta.cliVersion;
        this.transcript.append(targets[i], r.value.text, meta);
        if (!meta.aborted) ok.push(targets[i]);
      });
      return ok;
    } finally {
      this.controller = null;
    }
  }

  async #runOne(name, events, lane, signal) {
    const p = this.providers[name];
    const t0 = performance.now();
    let text = '';
    const meta = { model: p.model || undefined };
    try {
      const problem = p.check();
      if (problem) throw new Error(problem);
      for await (const d of p.stream(events, { signal })) {
        if (d.type === 'text') { text += d.text; lane.write(d.text); }
        else if (d.type === 'usage') Object.assign(meta, { inputTokens: d.inputTokens, outputTokens: d.outputTokens, costUsd: d.costUsd, model: d.model || meta.model });
        else if (d.type === 'meta') Object.assign(meta, d.cliVersion ? { cliVersion: d.cliVersion } : {});
      }
      meta.ms = Math.round(performance.now() - t0);
      if (signal.aborted) return this.#aborted(lane, text, meta);
      const g = guardReply(text, name);
      if (g.guard) meta.guard = g.guard;
      lane.end(footer(meta));
      return { text: g.text, meta };
    } catch (err) {
      if (signal.aborted) return this.#aborted(lane, text, meta);
      lane.write(`\x1b[31m[${name} error] ${err.message}\x1b[0m`);
      lane.end('');
      throw err;
    }
  }

  /** The user saw the partial text, so keep it in the log, flagged and hidden from the models. */
  #aborted(lane, text, meta) {
    meta.aborted = true;
    lane.end(text ? '[cancelled · partial kept in the log, hidden from both models]' : '[cancelled]');
    return { text, meta };
  }

  #lastCliVersion(author) {
    for (let i = this.transcript.events.length - 1; i >= 0; i--) {
      const e = this.transcript.events[i];
      if (e.author === author && e.meta?.cliVersion) return e.meta.cliVersion;
    }
    return null;
  }

  async say(text, targets) {
    this.transcript.assertFits(this.maxContextChars, text); // reject before logging the message
    this.transcript.append('user', text);
    return this.turn(targets);
  }

  /** Have `target` critique the other model's latest answer. */
  async critique(target) {
    const other = otherOf(target);
    if (!this.transcript.lastBy(other)) return [];
    this.transcript.directive(`${target}: critique ${other}'s most recent answer. What is wrong, what is missing, what would you change? Then give your improved version.`, 'critique');
    return this.turn([target]);
  }

  /** Alternating rounds; each model sees the other's latest turn. Then a synthesis. */
  async debate(topic, rounds = 2, judge = 'claude') {
    this.transcript.assertFits(this.maxContextChars, topic);
    this.transcript.append('user', topic, { mode: `debate x${rounds}` });
    for (let r = 0; r < rounds; r++) {
      for (const a of AGENTS) {
        if (r > 0 || a !== AGENTS[0]) {
          this.transcript.directive(`Round ${r + 1}: ${a}, respond to ${otherOf(a)}'s last turn. Keep what is right, challenge what is wrong, and move toward a concrete answer.`, 'debate');
        }
        const ok = await this.turn([a]);
        if (!ok.length) return; // cancelled or failed: stop the loop rather than debate with a ghost
      }
    }
    return this.synthesize(judge);
  }

  async synthesize(judge = 'claude') {
    this.transcript.directive(`${judge}: synthesize the discussion so far into one final answer. List points of agreement, any remaining disagreement with the strongest argument on each side, and a concrete recommended plan.`, 'synthesis');
    return this.turn([judge]);
  }
}

function footer(m) {
  const parts = [];
  if (m.model) parts.push(m.model);
  if (m.ms != null) parts.push(`${(m.ms / 1000).toFixed(1)}s`);
  if (m.inputTokens != null) parts.push(`${m.inputTokens}→${m.outputTokens ?? '?'} tok`);
  if (m.costUsd != null) parts.push(`$${m.costUsd.toFixed(4)}`);
  if (m.guard) parts.push(m.guard.cutChars ? `guard: cut ${m.guard.cutChars} chars at ${m.guard.reason} (shown above, not logged)` : `guard: ${m.guard.reason}`);
  return parts.length ? `[${parts.join(' · ')}]` : '';
}
