import { AGENTS } from './transcript.mjs';
import { Renderer } from './render.mjs';
import { otherOf } from './router.mjs';

const MAX_CONTEXT_CHARS = Number(process.env.DUET_MAX_CONTEXT_CHARS || 200_000);

export class Orchestrator {
  constructor({ providers, transcript, out = process.stdout }) {
    this.providers = providers; // { claude, grok }
    this.transcript = transcript;
    this.out = out;
    this.controller = null;
  }

  get busy() { return this.controller !== null; }
  abort() { this.controller?.abort(); }

  /** Run one turn for each target concurrently against the same transcript snapshot. */
  async turn(targets) {
    const snapshot = this.transcript.window(MAX_CONTEXT_CHARS);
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
        if (r.status === 'fulfilled' && r.value.text) {
          this.transcript.append(targets[i], r.value.text, r.value.meta);
          ok.push(targets[i]);
        }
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
      }
      meta.ms = Math.round(performance.now() - t0);
      lane.end(footer(meta, signal.aborted));
      return { text: signal.aborted ? '' : text, meta };
    } catch (err) {
      if (signal.aborted) { lane.end('[cancelled]'); return { text: '', meta }; }
      lane.write(`\x1b[31m[${name} error] ${err.message}\x1b[0m`);
      lane.end('');
      throw err;
    }
  }

  say(text, targets) {
    this.transcript.append('user', text);
    return this.turn(targets);
  }

  /** Have `target` critique the other model's latest answer. */
  critique(target) {
    const other = otherOf(target);
    if (!this.transcript.lastBy(other)) return Promise.resolve([]);
    this.transcript.append('directive', `${target}: critique ${other}'s most recent answer. What is wrong, what is missing, what would you change? Then give your improved version.`, { directive: 'critique' });
    return this.turn([target]);
  }

  /** Alternating rounds; each model sees the other's latest turn. Then a synthesis. */
  async debate(topic, rounds = 2, judge = 'claude') {
    this.transcript.append('user', topic, { directive: `debate x${rounds}` });
    for (let r = 0; r < rounds; r++) {
      for (const a of AGENTS) {
        if (r > 0 || a !== AGENTS[0]) {
          this.transcript.append('directive', `Round ${r + 1}: ${a}, respond to ${otherOf(a)}'s last turn. Keep what is right, challenge what is wrong, and move toward a concrete answer.`, { directive: 'debate' });
        }
        const ok = await this.turn([a]);
        if (!ok.length) return; // cancelled or failed: stop the loop rather than debate with a ghost
      }
    }
    return this.synthesize(judge);
  }

  synthesize(judge = 'claude') {
    this.transcript.append('directive', `${judge}: synthesize the discussion so far into one final answer. List points of agreement, any remaining disagreement with the strongest argument on each side, and a concrete recommended plan.`, { directive: 'synthesis' });
    return this.turn([judge]);
  }
}

function footer(m, aborted) {
  const parts = [];
  if (m.model) parts.push(m.model);
  if (m.ms != null) parts.push(`${(m.ms / 1000).toFixed(1)}s`);
  if (m.inputTokens != null) parts.push(`${m.inputTokens}→${m.outputTokens ?? '?'} tok`);
  if (m.costUsd != null) parts.push(`$${m.costUsd.toFixed(4)}`);
  if (aborted) parts.push('cancelled');
  return parts.length ? `[${parts.join(' · ')}]` : '';
}
