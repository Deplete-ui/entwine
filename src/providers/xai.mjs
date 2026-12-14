import { parseSSE } from '../sse.mjs';
import { projectMessages } from '../transcript.mjs';

/** Grok via the xAI API (OpenAI-compatible chat completions, SSE streaming). */
export class XaiProvider {
  constructor({ apiKey = process.env.XAI_API_KEY, model = process.env.DUET_GROK_MODEL || 'grok-4.7', baseUrl = process.env.XAI_BASE_URL || 'https://api.x.ai/v1' } = {}) {
    this.name = 'grok';
    this.apiKey = apiKey;
    this.model = model;
    this.baseUrl = baseUrl;
  }

  check() {
    return this.apiKey ? null : 'XAI_API_KEY is not set (create one at console.x.ai; a SuperGrok/X Premium plan does not include API credits).';
  }

  async *stream(events, { signal } = {}) {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        model: this.model,
        messages: projectMessages(events, 'grok'),
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const hint = res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 ? ' (run `duet doctor`)' : '';
      throw new Error(`xAI ${res.status} for model ${this.model}: ${body.slice(0, 400)}${hint}`);
    }
    for await (const data of parseSSE(res.body)) {
      if (data === '[DONE]') break;
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      const text = j.choices?.[0]?.delta?.content;
      if (text) yield { type: 'text', text };
      if (j.usage) yield { type: 'usage', inputTokens: j.usage.prompt_tokens, outputTokens: j.usage.completion_tokens, model: j.model };
    }
  }
}
