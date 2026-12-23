import { parseSSE } from '../sse.mjs';
import { projectMessages } from '../transcript.mjs';

const PRICE_TIMEOUT_MS = 10_000; // a /models lookup still unanswered after this gives up (cost unknown)

/** xAI could not answer. `retry`: it broke off in the middle, so the same call may well work. */
export class ApiError extends Error {
  constructor(message, { retry = false } = {}) { super(message); this.retry = retry; }
}

/**
 * The parsed chunks of one streamed completion. Throws ApiError when xAI reports an error in the
 * stream or the stream ends before the reply does; a cut after that loses only the usage.
 */
export async function* completionChunks(body, signal) {
  let finished = false;
  try {
    for await (const data of parseSSE(body)) {
      if (data === '[DONE]') break;
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      if (j.error) throw new ApiError(`xAI reported an error mid-reply: ${String(j.error.message ?? JSON.stringify(j.error)).slice(0, 400)}`, { retry: true });
      if (j.choices?.[0]?.finish_reason) finished = true;
      yield j;
    }
  } catch (err) {
    if (signal?.aborted || err instanceof ApiError) throw err;
    if (!finished) throw new ApiError(`the connection to xAI dropped mid-reply (${err.message})`, { retry: true });
  }
  if (!finished) throw new ApiError('the stream from xAI ended before the reply did', { retry: true });
}

/**
 * Grok via the xAI API (OpenAI-compatible chat completions, SSE streaming).
 * Cost is computed from xAI's own published per-token prices (GET /v1/models), fetched once per
 * session, so there is no hard-coded price table to drift. Reasoning tokens are billed as output.
 */
export class XaiProvider {
  constructor({
    apiKey = process.env.XAI_API_KEY,
    model = process.env.ENTWINE_GROK_MODEL || 'grok-4.7',
    effort = process.env.ENTWINE_GROK_EFFORT || null,
    baseUrl = process.env.XAI_BASE_URL || 'https://api.x.ai/v1',
    fetchFn = globalThis.fetch,
  } = {}) {
    this.name = 'grok';
    this.apiKey = apiKey;
    this.model = model;
    this.effort = effort;
    this.baseUrl = baseUrl;
    this.fetchFn = fetchFn;
    this.billed = true; // API usage is always real money
    this.prices = new Map(); // model -> price row | null
    this.lookups = new Map(); // model -> the lookup in flight, so overlapping calls share one fetch
  }

  check() {
    return this.apiKey ? null : 'XAI_API_KEY is not set (create one at console.x.ai; a SuperGrok/X Premium plan does not include API credits).';
  }

  /**
   * xAI price row for the current model, or null if unavailable. An answer from xAI is cached per
   * model; a failed lookup (offline, an error status, `signal` aborted) is not, so the next one retries.
   */
  async pricing({ signal, timeoutMs = PRICE_TIMEOUT_MS } = {}) {
    const model = this.model;
    if (this.prices.has(model)) return this.prices.get(model);
    if (!this.lookups.has(model)) {
      const lookup = this.#lookup(model, timeoutMs).finally(() => this.lookups.delete(model));
      this.lookups.set(model, lookup);
    }
    const shared = this.lookups.get(model);
    if (!signal) return shared;
    // a caller's Stop ends its own wait, not the shared lookup
    return Promise.race([shared, new Promise((r) => { if (signal.aborted) r(null); else signal.addEventListener('abort', () => r(null), { once: true }); })]);
  }

  async #lookup(model, timeoutMs) {
    try {
      const res = await this.fetchFn(`${this.baseUrl}/models`, { headers: { authorization: `Bearer ${this.apiKey}` }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null;
      const row = (await res.json()).data?.find((m) => m.id === model || m.aliases?.includes(model)) ?? null;
      this.prices.set(model, row);
      return row;
    } catch {
      return null; // pricing is best-effort; the budget reports it can't price grok
    }
  }

  /** USD for one call. xAI prices are integers in units of 1e-10 USD per token. */
  static cost(usage, p) {
    if (!p || !usage) return undefined;
    const long = usage.prompt_tokens > (p.long_context_threshold ?? Infinity);
    const unit = 1e-10;
    const inP = (long ? p.prompt_text_token_price_long_context : p.prompt_text_token_price) ?? p.prompt_text_token_price;
    const cachedP = (long ? p.cached_prompt_text_token_price_long_context : p.cached_prompt_text_token_price) ?? inP;
    const outP = (long ? p.completion_text_token_price_long_context : p.completion_text_token_price) ?? p.completion_text_token_price;
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    const out = (usage.completion_tokens ?? 0) + (usage.completion_tokens_details?.reasoning_tokens ?? 0);
    return ((usage.prompt_tokens - cached) * inP + cached * cachedP + out * outP) * unit;
  }

  /** Projected worst-case USD for a call: no cache hits, output like recent turns. */
  async estimate(inputChars, expectedOutTokens) {
    const p = await this.pricing();
    if (!p) return undefined;
    return XaiProvider.cost({ prompt_tokens: Math.ceil(inputChars / 3.5), completion_tokens: expectedOutTokens }, p);
  }

  stream(events, { signal } = {}) {
    return this.#run(projectMessages(events, 'grok'), signal);
  }

  /** Fresh-context call: no transcript, no entwine persona. Used for summaries and blind judging. */
  complete(prompt, { system, signal } = {}) {
    return this.#run([{ role: 'system', content: system }, { role: 'user', content: prompt }], signal);
  }

  async *#run(messages, signal) {
    const pricing = this.pricing(); // in parallel with the completion
    const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        model: this.model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(this.effort ? { reasoning_effort: this.effort } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const hint = [400, 401, 403, 404].includes(res.status) ? ' (run `entwine doctor`)' : '';
      throw new Error(`xAI ${res.status} for model ${this.model}: ${body.slice(0, 400)}${hint}`);
    }
    for await (const j of completionChunks(res.body, signal)) {
      const text = j.choices?.[0]?.delta?.content;
      if (text) yield { type: 'text', text };
      const why = j.choices?.[0]?.finish_reason;
      if (why && why !== 'stop') yield { type: 'meta', finishReason: why };
      if (j.usage) {
        yield {
          type: 'usage',
          inputTokens: j.usage.prompt_tokens,
          outputTokens: (j.usage.completion_tokens ?? 0) + (j.usage.completion_tokens_details?.reasoning_tokens ?? 0),
          reasoningTokens: j.usage.completion_tokens_details?.reasoning_tokens,
          costUsd: XaiProvider.cost(j.usage, await pricing),
          billed: true,
          model: j.model,
        };
      }
    }
  }
}
