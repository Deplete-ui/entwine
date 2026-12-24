// The Agent Client Protocol over a child's stdin and stdout: JSON-RPC, one message per line. Both
// sides may ask. Only the transport is here; what Grok says over it is grok-build.mjs.

const DRAIN_MS = 500; // for what a program that ended left in its pipes
const METHOD_NOT_FOUND = -32601;
const INTERNAL = -32603;
export const AUTH_REQUIRED = -32000;

/** The other side answered with an error. `code` is JSON-RPC's; its data is added to the message as text. */
export class AcpError extends Error {
  constructor({ code = INTERNAL, message = 'unknown error', data } = {}) {
    const detail = typeof data === 'string' ? data : data?.detail ?? data?.message ?? (data ? JSON.stringify(data) : '');
    super([message, detail].filter(Boolean).join(': '));
    this.code = code;
  }
}

/**
 * Talk to `child`. `onUpdate(params)` gets each session/update; `onRequest(method, params)` answers
 * what the other side asks (undefined: this side has no such method; a throw: an error reply).
 * Every request still open when the child ends is rejected.
 */
export function acpClient(child, { onUpdate = () => {}, onRequest = async () => undefined } = {}) {
  let nextId = 1; let gone = null;
  const open = new Map(); // id -> { resolve, reject }
  const send = (m) => { if (!gone && child.stdin.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`); };
  const end = (why) => {
    gone ??= new Error(why);
    for (const { reject } of open.values()) reject(gone);
    open.clear();
  };

  async function answer({ id, method, params }) {
    try {
      const result = await onRequest(method, params ?? {});
      send(result === undefined ? { id, error: { code: METHOD_NOT_FOUND, message: `entwine has no ${method}` } } : { id, result });
    } catch (err) { send({ id, error: { code: INTERNAL, message: String(err.message) } }); }
  }

  function read(line) {
    let m;
    try { m = JSON.parse(line); } catch { return; } // not ours: a stray log line
    if (m?.method && m.id !== undefined) { answer(m); return; }
    if (m?.method) { if (m.method === 'session/update') onUpdate(m.params ?? {}); return; }
    const waiting = open.get(m?.id);
    if (!waiting) return;
    open.delete(m.id);
    if (m.error) waiting.reject(new AcpError(m.error)); else waiting.resolve(m.result);
  }
  let part = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { // by newlines only: readline also breaks at U+2028, which JSON leaves as it is
    const lines = (part + d).split('\n');
    part = lines.pop();
    lines.forEach(read);
  });
  child.on('exit', () => setTimeout(() => { child.stdout.destroy(); child.stderr?.destroy(); }, DRAIN_MS)); // something it started may still hold them
  child.stdin.on('error', () => {}); // it may be gone before it has read everything: its end says so
  child.on('error', (err) => end(err.message));
  child.on('close', (code) => end(`it ended early (code ${code})`));

  return {
    request: (method, params) => (gone ? Promise.reject(gone) : new Promise((resolve, reject) => { const id = nextId++; open.set(id, { resolve, reject }); send({ id, method, params }); })),
    notify: (method, params) => send({ method, params }),
  };
}

/** What callbacks push, for one reader, in order. A function in it runs when everything before it has been dealt with. */
export function mailbox() {
  const items = []; let wake = () => {}; let closed = false;
  return {
    push: (item) => { items.push(item); wake(); },
    close: () => { closed = true; wake(); },
    async* [Symbol.asyncIterator]() {
      for (;;) {
        while (items.length) { const item = items.shift(); if (typeof item === 'function') item(); else yield item; }
        if (closed) return;
        await new Promise((r) => { wake = r; });
      }
    },
  };
}
