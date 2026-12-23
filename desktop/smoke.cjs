// `entwine --smoke`: proves a build works end to end without touching the user's data.
// Boots the engine and server on a scratch home, starts the approval bridge exactly as the Claude
// lane does and gets its MCP initialize reply, runs one Grep in its worker thread, tries the sandbox
// (which may be missing something here, but not be broken), then reports.
// ENTWINE_SMOKE_SANDBOX=1: it has to work. ENTWINE_SMOKE_DIR: where the scratch home goes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const STEP_MS = 20_000;
const memoryKeychain = () => ({ backend: 'smoke', unavailable: () => null, get: () => null, set() {}, delete() {} });

function withTimeout(promise, what) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took over ${STEP_MS / 1000} s`)), STEP_MS); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Start the bridge with this process's Node (electron.exe as Node when packaged) and ask it to initialize. */
function bridgeInitialize(bridge, execPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(execPath, [bridge], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      out += d;
      const line = out.split('\n')[0];
      if (!out.includes('\n')) return;
      child.kill();
      try { resolve(JSON.parse(line)); } catch { reject(new Error(`the bridge sent ${line.slice(0, 200)}`)); }
    });
    child.on('error', reject);
    child.on('exit', (code) => { if (!out.includes('\n')) reject(new Error(`the bridge exited (${code}) ${err.slice(0, 300)}`)); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'entwine-smoke', version: '0' } } })}\n`);
  });
}

/** @returns {Promise<number>} the exit code: 0 when every step passed. */
async function runSmoke({ root, version, sandboxFiles = null, say = (l) => process.stdout.write(`${l}\n`), execPath = process.execPath }) {
  const load = (f) => import(pathToFileURL(path.join(root, 'src', f)).href);
  const home = fs.mkdtempSync(path.join(process.env.ENTWINE_SMOKE_DIR || os.tmpdir(), 'entwine-smoke-'));
  let srv = null;
  try {
    const { Engine } = await load('engine.mjs');
    const { startServer } = await load('server.mjs');
    srv = await startServer({ engine: new Engine({ home, keychain: memoryKeychain(), mock: true, probeTools: async () => ({}) }) });
    // The window's own path: the tokened link sets the session cookie, then the page loads with it.
    const login = await withTimeout(fetch(srv.url, { redirect: 'manual' }), 'the app link');
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    if (login.status !== 302 || !cookie) throw new Error(`the app link answered ${login.status}`);
    const page = await withTimeout(fetch(`${srv.origin}/`, { headers: { cookie } }), 'the app page');
    if (page.status !== 200) throw new Error(`the app page answered ${page.status}`);
    say('server: ok');

    const { BRIDGE } = await load('agents/claude-agent.mjs');
    const init = await withTimeout(bridgeInitialize(BRIDGE, execPath), 'the approval bridge');
    if (!init.result) throw new Error(`the approval bridge answered ${JSON.stringify(init).slice(0, 200)}`);
    say('approval bridge: ok');

    const { runFileTool } = await load('agents/grok-tools.mjs');
    fs.writeFileSync(path.join(home, 'probe.txt'), 'entwine smoke marker\n');
    const found = await withTimeout(runFileTool(home, 'Grep', { pattern: 'smoke marker' }), 'grep');
    if (found.isError || !JSON.stringify(found).includes('probe.txt')) throw new Error(`grep returned ${JSON.stringify(found).slice(0, 200)}`);
    say('grep worker: ok');

    if (sandboxFiles) {
      const { desktopSandbox, REASONS } = await load('sandbox/sandbox.mjs');
      const said = [];
      const { ok, reason } = await desktopSandbox({ home: fs.realpathSync.native(home), files: sandboxFiles, log: { info: (...a) => said.push(JSON.stringify(a)) } }).status(); // has its own time limit
      if (!ok && (reason === REASONS.failed || process.env.ENTWINE_SMOKE_SANDBOX)) throw new Error(`the sandbox can't run: ${reason} ${said.join(' ')}`);
      say(ok ? 'sandbox: works' : `sandbox: not here (${reason})`);
    }

    say(`entwine ready ${version}`);
    return 0;
  } catch (err) {
    say(`smoke failed: ${err?.stack || err}`);
    return 1;
  } finally {
    await srv?.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
}

module.exports = { runSmoke };
