import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from './engine.mjs';

export const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const SCRIPTS = ['app', 'activity', 'avatars', 'cards', 'files', 'keys', 'markdown', 'patch', 'sandbox', 'setup', 'theme', 'thread', 'update'];
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  ...Object.fromEntries(SCRIPTS.map((s) => [`/${s}.js`, [`${s}.js`, 'text/javascript; charset=utf-8']])),
  ...Object.fromEntries(['Geist', 'GeistMono'].map((f) => [`/fonts/${f}.woff2`, [`fonts/${f}.woff2`, 'font/woff2']])),
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MAX_BODY = 1 << 20;

/** The saved theme goes on <html> before the page paints; none means follow the system. */
function themed(pathname, text, theme) {
  if (pathname !== '/' || (theme !== 'light' && theme !== 'dark')) return text;
  return text.replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`);
}

/**
 * The engine's local server: the desktop window (and, if you want, a browser tab) is a client.
 * It can spend money and read your conversations, so:
 * - it binds to loopback only;
 * - every request needs the session token: an HttpOnly cookie set by /app?k=<token>, or a
 *   Bearer header. The token is random per launch and only the launcher knows it;
 * - the Host header must be our own loopback address (blocks DNS rebinding);
 * - state-changing calls are POST + JSON with a same-origin Origin (blocks cross-site forms);
 * - the UI is served with a strict CSP and no inline script.
 */
export function startServer({ engine, host = '127.0.0.1', port = 0, token = crypto.randomBytes(32).toString('base64url'), uiDir = UI_DIR, pickFolder = null, updates = null } = {}) {
  const clients = new Set();
  engine.log?.addSecret(token); // never in the log, even inside a logged URL
  const tokenBuf = Buffer.from(token);
  const authed = (req) => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const cookie = /(?:^|;\s*)entwine_token=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const got = Buffer.from(bearer ?? cookie ?? '');
    return got.length === tokenBuf.length && crypto.timingSafeEqual(got, tokenBuf);
  };

  const onEvent = (type, data) => {
    const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(frame);
  };
  engine.on('event', onEvent);

  /** POST /agent/approve from a run's bridge (approve-mcp.mjs): a process on this machine, never a page. */
  async function agentApprove(req, res, send) {
    if (req.method !== 'POST') return send(404, 'not found');
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const agentKey = engine.agents?.authorize(bearer) ?? null;
    if (!agentKey) return send(401, 'not a running agent');
    if (req.headers.origin !== undefined) return send(403, 'agent requests never come from a page');
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return send(415, 'send JSON');
    const body = await readJson(req);
    if (body.hook === 'before_edit') return send(200, engine.agents.beforeEdit(agentKey, body));
    req.setTimeout(0); // the user may take a while to answer
    res.setTimeout(0);
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ac.abort(); }); // the bridge went away: deny, so the card doesn't linger
    const decision = body.hook === 'sandbox_start' ? await engine.agents.sandboxStart(agentKey, body, { signal: ac.signal })
      : body.hook === 'sandbox_host' ? await engine.agents.sandboxHost(agentKey, body, { signal: ac.signal })
        : body.hook === 'sandbox_done' ? engine.agents.sandboxDone(agentKey, body)
          : await engine.agents.approve(agentKey, body, { signal: ac.signal });
    if (!res.destroyed) send(200, decision);
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, body, headers = {}) => {
      const json = typeof body !== 'string' && !Buffer.isBuffer(body);
      res.writeHead(status, { 'content-type': json ? 'application/json' : 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
      res.end(json ? JSON.stringify(body) : body);
    };
    try {
      const addr = server.address();
      const allowedHosts = [`127.0.0.1:${addr.port}`, `localhost:${addr.port}`, `[::1]:${addr.port}`];
      if (!allowedHosts.includes(req.headers.host)) return send(421, 'wrong host');
      const url = new URL(req.url, `http://${req.headers.host}`);

      if (req.method === 'GET' && url.pathname === '/app') {
        const k = Buffer.from(url.searchParams.get('k') ?? '');
        if (k.length !== tokenBuf.length || !crypto.timingSafeEqual(k, tokenBuf)) return send(401, 'bad or missing token');
        return send(302, '', { location: '/', 'set-cookie': `entwine_token=${token}; HttpOnly; SameSite=Strict; Path=/` });
      }
      // An agent run's approval bridge. Its own per-run token, never the UI's; a held request until the user answers.
      if (url.pathname === '/agent/approve') return await agentApprove(req, res, send);
      if (!authed(req)) return send(401, 'entwine: open this through the entwine app (or the link `entwine serve` printed).');

      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        const raw = fs.readFileSync(path.join(uiDir, file));
        const body = type.startsWith('font/') ? raw : themed(url.pathname, raw.toString('utf8'), engine.config?.theme);
        return send(200, body, { 'content-type': type, 'content-security-policy': CSP, 'referrer-policy': 'no-referrer' });
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-content-type-options': 'nosniff' });
        res.write(`event: state\ndata: ${JSON.stringify(engine.state())}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
        req.on('close', () => { clearInterval(ping); clients.delete(res); });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') return send(200, engine.state());
      // In-app updates: the desktop app passes its updater; the CLI server has none.
      if (req.method === 'GET' && url.pathname === '/api/update') return send(200, updates?.state() ?? { status: 'off' });
      if (req.method === 'GET' && url.pathname === '/api/setup') return send(200, { ...(await engine.setupState({ fresh: url.searchParams.get('fresh') === '1' })), canPickFolder: Boolean(pickFolder) });
      if (req.method === 'GET' && url.pathname === '/api/diagnostics') return send(200, engine.diagnostics());
      if (req.method === 'GET' && url.pathname === '/api/activity') return send(200, engine.activity());
      if (req.method === 'GET' && url.pathname === '/api/sessions') return send(200, engine.sessions());
      if (req.method === 'GET' && url.pathname === '/api/markdown') return send(200, { markdown: engine.markdown() });
      if (req.method === 'GET' && url.pathname === '/api/files') return send(200, await engine.findFiles({ project: url.searchParams.get('project') ?? '', query: url.searchParams.get('q') ?? '' }));
      if (req.method === 'GET' && url.pathname === '/api/projects') return send(200, engine.projects());
      if (req.method === 'GET' && url.pathname === '/api/threads') return send(200, engine.threads(url.searchParams.get('project') ?? ''));
      if (req.method === 'GET' && url.pathname === '/api/thread/diff') {
        const q = url.searchParams;
        return send(200, await engine.threadDiff({ project: q.get('project'), thread: q.get('thread'), agent: q.get('agent') }));
      }

      if (req.method !== 'POST') return send(404, 'not found');
      const origin = req.headers.origin;
      if (origin && !allowedHosts.map((h) => `http://${h}`).includes(origin)) return send(403, 'cross-origin request refused');
      if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return send(415, 'send JSON');
      const body = await readJson(req);
      const routes = {
        '/api/ask': () => engine.ask(body.text, body.to),
        '/api/collab': () => engine.collab(body.topic, body.rounds),
        '/api/synth': () => engine.synth({ judge: Boolean(body.judge) }),
        '/api/review': () => engine.review(body.target),
        '/api/trim': () => engine.trim({ summarize: body.summarize !== false }),
        '/api/abort': () => ({ aborted: engine.abort() }),
        '/api/open': () => engine.open(body.name ?? null),
        '/api/projects': () => engine.createProject({ name: body.name, folder: body.folder }),
        '/api/project/folder': () => engine.setProjectFolder({ project: body.project, folder: body.folder }),
        '/api/project/sandbox': () => engine.setProjectSandbox({ project: body.project, on: body.on }),
        '/api/sandbox/info': () => engine.sandboxInfo({ project: body.project, fresh: body.fresh === true }),
        '/api/sandbox/setup': () => engine.setupSandbox({ remove: body.remove === true }),
        '/api/project/auto': () => engine.setProjectAuto({ project: body.project, on: body.on }),
        '/api/work/undo': () => engine.undoWork({ project: body.project, thread: body.thread, run: body.run }),
        '/api/thread/open': () => engine.openThread(String(body.project ?? ''), body.thread ?? null),
        '/api/thread/new-work': () => engine.newWorkThread(String(body.project ?? ''), body.agents === undefined ? { agent: String(body.agent ?? 'claude') } : { agents: Array.isArray(body.agents) ? body.agents : null }),
        '/api/work': () => engine.work(body.text, { overCapOnce: body.overCapOnce === true, ...(body.to !== undefined ? { to: body.to } : {}) }),
        '/api/agent/stop': () => engine.stopAgent({ project: body.project, thread: body.thread, agent: body.agent }),
        '/api/thread/merge': () => engine.threadMerge({ project: body.project, thread: body.thread, agent: body.agent }),
        '/api/thread/handoff-rule': () => engine.handoffRule({ project: body.project, thread: body.thread, after: body.after, to: body.to ?? null, request: body.request }),
        '/api/thread/handoff-continue': () => engine.handoffContinue({ project: body.project, thread: body.thread }),
        '/api/approval': () => engine.answerApproval(body.id, body.decision),
        '/api/approval/rules/clear': () => engine.clearApprovalRules({ project: body.project, thread: body.thread }),
        '/api/settings': () => engine.setSettings(body),
        '/api/key': () => engine.setKey({ provider: body.provider, value: body.value }),
        '/api/grok/signin': () => engine.grokStart(),
        '/api/grok/cancel': () => engine.grokCancel(),
        '/api/export': () => engine.exportObsidian(),
        '/api/setup/done': () => engine.finishSetup(),
        // Only the desktop app has these: a browser tab has no updater and no native folder picker.
        ...(updates ? { '/api/update/restart': () => { updates.restart(); return updates.state(); } } : {}),
        ...(pickFolder ? { '/api/pick-folder': async () => ({ folder: (await pickFolder()) ?? null }) } : {}),
      };
      const route = routes[url.pathname];
      if (!route) return send(404, 'not found');
      return send(200, await route());
    } catch (e) {
      return send(e.status ?? 500, { error: e.message, ...(e.detail ?? {}) }); // detail: e.g. a merge's conflicted files
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const { port: p } = server.address();
      const origin = `http://${host.includes(':') ? `[${host}]` : host}:${p}`;
      engine.setApproveUrl?.(`${origin}/agent/approve`);
      resolve({
        server,
        port: p,
        token,
        origin,
        url: `${origin}/app?k=${token}`,
        close: async () => {
          await engine.shutdown?.(); // stops agent runs, so their held approvals are answered before the server goes
          engine.off('event', onEvent);
          for (const c of clients) c.end();
          await new Promise((r) => {
            server.close(() => r());
            server.closeAllConnections?.();
          });
        },
      });
    });
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { chunks.length = 0; reject(new HttpError(413, 'request too large')); return; } // drain, don't buffer
      chunks.push(c);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
      } catch { reject(new HttpError(400, 'bad JSON')); }
    });
    req.on('error', reject);
  });
}
