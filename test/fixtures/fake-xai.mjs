// A loopback stand-in for the xAI API: /models answers with a price row, and each
// /chat/completions request gets the next scripted reply as an SSE stream.
import http from 'node:http';

export const MODEL = 'grok-test';
// $2 per million input tokens, $10 per million output tokens (xAI's units are 1e-10 USD per token).
export const PRICE = { id: MODEL, prompt_text_token_price: 20000, completion_text_token_price: 100000 };
export const USAGE = { prompt_tokens: 1000, completion_tokens: 100 }; // $0.003 at PRICE

/**
 * The stream chunks for one reply: optional text, optional tool calls (arguments split into
 * `split` pieces, or a raw `args` string), then usage.
 */
export function chunks({ text = '', calls = [], usage = USAGE, split = 1 } = {}) {
  const out = [];
  if (text) out.push({ choices: [{ index: 0, delta: { role: 'assistant', content: text } }] });
  calls.forEach((c, index) => {
    const args = c.args ?? JSON.stringify(c.input ?? {});
    const size = Math.ceil(args.length / split) || 1;
    for (let i = 0; i < Math.max(1, split); i++) {
      const piece = args.slice(i * size, (i + 1) * size);
      const fn = i === 0 ? { name: c.name, arguments: piece } : { arguments: piece };
      out.push({ choices: [{ index: 0, delta: { tool_calls: [{ index, ...(i === 0 ? { id: c.id, type: 'function' } : {}), function: fn }] } }] });
    }
  });
  out.push({ choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }] });
  if (usage) out.push({ choices: [], usage, model: MODEL });
  return out;
}

/**
 * Script items: { chunks } (a normal reply), { chunks, drop: true } (connection cut after them),
 * { status, body } (an HTTP error), { hold: true } (never answers). `holdModels`: /models never answers.
 */
export async function fakeXai(script, { price = PRICE, holdModels = false } = {}) {
  const requests = [];
  const models = { count: 0 };
  const held = [];
  let next = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url.endsWith('/models')) {
        models.count++;
        if (holdModels) { held.push(res); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: price ? [price] : [] }));
        return;
      }
      requests.push({ auth: req.headers.authorization, body: JSON.parse(body || '{}') });
      const item = script.next ? script.next() : script[next++];
      if (!item) { res.writeHead(500); res.end('script exhausted'); return; }
      if (item.hold) { held.push(res); return; }
      if (item.status) { res.writeHead(item.status, { 'content-type': 'application/json' }); res.end(item.body ?? ''); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const c of item.chunks) res.write(`data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`);
      if (item.drop) { res.flushHeaders(); setTimeout(() => res.socket.destroy(), 30); return; }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  return {
    url,
    requests,
    models,
    close: () => new Promise((r) => { for (const res of held) res.destroy(); server.closeAllConnections(); server.close(() => r()); }),
  };
}
