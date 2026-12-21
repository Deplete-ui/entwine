// The hub's approval bridge: a tiny stdio MCP server that Claude Code starts for a work thread
// (--mcp-config) and asks before any action that needs permission (--permission-prompt-tool
// mcp__hub__approve). Each request is forwarded to the hub over loopback HTTP with this run's agent
// token, and the user's answer is returned. Anything other than a clear answer from the hub is a
// deny. stdout carries JSON-RPC only; diagnostics go to stderr.
import http from 'node:http';
import readline from 'node:readline';

const URL_ = process.env.HUB_APPROVE_URL;
const TOKEN = process.env.HUB_APPROVE_TOKEN;

const TOOL = {
  name: 'approve',
  description: 'Ask the person in the entwine hub to allow or deny a tool call.',
  inputSchema: {
    type: 'object',
    properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
    required: ['tool_name', 'input'],
  },
};

/** Called by the hook in claude-agent.mjs, never by the model. */
const BEFORE_EDIT = {
  name: 'before_edit',
  description: 'Internal to entwine: its own hook calls this before an edit. Never call it.',
  inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, notebook_path: { type: 'string' } } },
};

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const deny = (message) => ({ behavior: 'deny', message });

/** POST to the hub and wait as long as the user takes: node:http has no headers timeout (fetch does, 300 s). */
function askHub(args, { needsInput = true } = {}) {
  return new Promise((resolve) => {
    if (!URL_ || !TOKEN) return resolve(deny('entwine hub approval is not configured for this run.'));
    const body = JSON.stringify(args);
    const req = http.request(URL_, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${TOKEN}` },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(deny(`entwine hub refused the approval request (${res.statusCode}).`));
        let d;
        try { d = JSON.parse(text); } catch { return resolve(deny('entwine hub sent an unreadable answer.')); }
        if (!needsInput && ['allow', 'ask'].includes(d?.behavior)) return resolve({ behavior: d.behavior, message: d.message });
        if (d?.behavior === 'allow' && d.updatedInput && typeof d.updatedInput === 'object') return resolve({ behavior: 'allow', updatedInput: d.updatedInput });
        if (d?.behavior === 'deny') return resolve(deny(String(d.message || 'Denied in the entwine hub.')));
        return resolve(deny('entwine hub sent an answer that is neither allow nor deny.'));
      });
    });
    req.setTimeout(0);
    req.on('error', (e) => resolve(deny(`entwine hub is not reachable (${e.code ?? e.message}).`)));
    req.end(body);
  });
}

async function handle(m) {
  if (m.id === undefined || m.id === null) return; // a notification: no reply
  if (m.method === 'initialize') {
    return send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'hub', version: '1' } } });
  }
  if (m.method === 'tools/list') return send({ id: m.id, result: { tools: [TOOL, BEFORE_EDIT] } });
  if (m.method === 'tools/call') {
    if (m.params?.name === BEFORE_EDIT.name) {
      const d = await askHub({ hook: BEFORE_EDIT.name, input: m.params.arguments ?? {} }, { needsInput: false });
      const out = d.behavior === 'allow' ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.behavior, permissionDecisionReason: d.message } }; // allow: no say, so Claude Code asks or not as usual
      return send({ id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
    }
    if (m.params?.name !== 'approve') return send({ id: m.id, error: { code: -32602, message: `unknown tool ${m.params?.name}` } });
    const decision = await askHub(m.params.arguments ?? {});
    return send({ id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(decision) }] } });
  }
  return send({ id: m.id, result: {} });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { process.stderr.write('approve-mcp: ignored a non-JSON line\n'); return; }
  handle(m).catch((e) => { process.stderr.write(`approve-mcp: ${e.message}\n`); if (m.id != null) send({ id: m.id, error: { code: -32603, message: 'internal error' } }); });
});
