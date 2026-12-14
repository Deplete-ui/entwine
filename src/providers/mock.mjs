/** Offline provider for tests and demos (DUET_MOCK=1). Streams a canned reply word by word. */
export class MockProvider {
  constructor(name, { delayMs = 5, reply } = {}) {
    this.name = name;
    this.model = `mock-${name}`;
    this.delayMs = delayMs;
    this.reply = reply || ((events) => `${name} heard: ${events.at(-1)?.text ?? ''}`);
  }
  check() { return null; }
  async *stream(events, { signal } = {}) {
    for (const w of this.reply(events).split(/(?<= )/)) {
      if (signal?.aborted) return;
      await new Promise((r) => setTimeout(r, this.delayMs));
      yield { type: 'text', text: w };
    }
    yield { type: 'usage', inputTokens: events.length, outputTokens: 1 };
  }
}
