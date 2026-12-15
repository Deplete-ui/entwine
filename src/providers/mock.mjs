/** Offline provider for tests and demos (ENTWINE_MOCK=1). Streams a canned reply word by word. */
export class MockProvider {
  constructor(name, { delayMs = 5, reply } = {}) {
    this.name = name;
    this.model = `mock-${name}`;
    this.delayMs = delayMs;
    this.reply = reply || ((events) => `${name} heard: ${events.at(-1)?.text ?? ''}`);
  }
  check() { return null; }
  billed = false;
  async estimate() { return 0; }
  complete(prompt, { signal } = {}) { return this.stream([{ author: 'user', text: prompt }], { signal }); }
  async *stream(events, { signal } = {}) {
    for (const w of this.reply(events).split(/(?<= )/)) {
      if (signal?.aborted) return;
      await new Promise((r) => setTimeout(r, this.delayMs));
      yield { type: 'text', text: w };
    }
    yield { type: 'usage', inputTokens: events.length, outputTokens: 1 };
  }
}
