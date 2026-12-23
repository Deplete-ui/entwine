// A stand-in for the Anthropic API on localhost: `steps.next()` gives one step per request that carries tools
// ({ name?, input } for a tool call, { text } or nothing to end the turn).
import http from 'node:http';
export function fakeApi(steps) {
  const seen = []; let i = 0;
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => {
      if (!/\/v1\/messages(\?|$)/.test(req.url)) { res.writeHead(req.url.includes('count_tokens') ? 200 : 404, { 'content-type': 'application/json' }); res.end(req.url.includes('count_tokens') ? '{"input_tokens":10}' : '{}'); return; }
      const j = JSON.parse(b); const main = (j.tools ?? []).some((t) => t.name === 'Bash');
      const last = j.messages.at(-1); if (main && Array.isArray(last?.content)) for (const c of last.content) if (c.type === 'tool_result') seen.push({ error: Boolean(c.is_error), text: typeof c.content === 'string' ? c.content : JSON.stringify(c.content) });
      const step = main ? ((i++, steps.next()) ?? { text: 'done' }) : { text: 'ok' };
      const block = step.text !== undefined ? { type: 'text', text: '' } : { type: 'tool_use', id: `toolu_${process.pid}_${i}`, name: step.name ?? 'Bash', input: {} };
      const ev = (type, d) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      if (!j.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'msg_x', type: 'message', role: 'assistant', model: j.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage })); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      ev('message_start', { message: { id: `msg_${i}`, type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, stop_sequence: null, usage } });
      ev('content_block_start', { index: 0, content_block: block });
      ev('content_block_delta', { index: 0, delta: step.text !== undefined ? { type: 'text_delta', text: step.text } : { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } });
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason: step.text !== undefined ? 'end_turn' : 'tool_use', stop_sequence: null }, usage });
      ev('message_stop', {}); res.end();
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${srv.address().port}`, seen, close: () => { srv.closeAllConnections(); srv.close(); } })));
}
