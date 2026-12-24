/**
 * Spend tracking and a hard cap that is checked BEFORE each round, using projected cost.
 *
 * Two currencies, never mixed:
 *  - billed: real money (an API key's use).
 *  - notional: what a call on the user's own plan would have cost. Shown, never capped:
 *    the plan's real limit is its usage window, not dollars.
 */
export class BudgetError extends Error {}

export class Budget {
  constructor({ maxUsd = Infinity } = {}) {
    this.maxUsd = maxUsd;
    this.billed = { claude: 0, grok: 0 };
    this.notional = { claude: 0, grok: 0 };
    this.outTokens = { claude: [], grok: [] }; // recent output sizes, for projections
  }

  record(lane, meta) {
    this.billed[lane] ??= 0; this.notional[lane] ??= 0; this.outTokens[lane] ??= []; // any lane, not only the chat pair
    if (meta.outputTokens != null) this.outTokens[lane] = [...this.outTokens[lane], meta.outputTokens].slice(-5);
    if (meta.costUsd == null) return;
    (meta.billed ? this.billed : this.notional)[lane] += meta.costUsd;
  }

  get spent() { return Object.values(this.billed).reduce((a, b) => a + b, 0); }

  expectedOut(lane) {
    const xs = this.outTokens[lane] ?? [];
    return xs.length ? Math.max(...xs) : 2000; // worst recent turn; reasoning models run long
  }

  /**
   * Throws BudgetError if running `lanes` now could push billed spend past the cap.
   * Lanes we can't price yet (Claude before its first turn) project as 0 and say so.
   */
  async assertCanAfford(providers, lanes, inputChars, what = 'this round') {
    if (this.maxUsd === Infinity || lanes.every((l) => providers[l].billed === false)) return 0;
    let projected = 0;
    for (const lane of lanes) {
      const p = providers[lane];
      if (p.billed === false) continue;
      projected += (await p.estimate?.(inputChars, this.expectedOut(lane))) ?? 0;
    }
    if (this.spent + projected > this.maxUsd) {
      throw new BudgetError(`budget: ${what} is projected at ~$${projected.toFixed(3)}; with $${this.spent.toFixed(3)} spent that would pass the $${this.maxUsd.toFixed(2)} cap. Raise the cap in Settings (in the terminal: /budget <usd>).`);
    }
    return projected;
  }

  summary() {
    const f = (n) => `$${n.toFixed(4)}`;
    const parts = [`billed ${f(this.spent)}${this.maxUsd !== Infinity ? ` of ${f(this.maxUsd)} cap` : ''} (${['grok', 'claude', ...Object.keys(this.billed).filter((k) => k !== 'grok' && k !== 'claude')].map((k) => `${k} ${f(this.billed[k])}`).join(', ')})`];
    for (const [k, usd] of Object.entries(this.notional)) if (usd) parts.push(`${k} plan usage ≈ ${f(usd)} notional (not billed)`);
    return parts.join(' · ');
  }
}
