// In-app updates around electron-updater. Checks at start and every 6 hours, downloads in the
// background, and installs only when the person says so and no agent is running or waiting for an
// approval. An unsigned Mac build can't replace itself, and a .deb needs a root password to install
// (pkexec, which electron-updater would also run on every quit), so those link the release page instead.
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const IDLE_POLL_MS = 5000;

/**
 * @param {object} o
 * @param {import('node:events').EventEmitter & { checkForUpdates(): Promise<unknown>, autoDownload: boolean }} o.updater
 * @param {boolean} o.packaged  false when run from source: never checks
 * @param {() => boolean} o.isIdle  no chat turn, agent run, queued task or approval
 * @param {() => void} o.quitAndInstall
 */
function createUpdates({ updater, packaged, platform, macSigned, isIdle, quitAndInstall, log, releasesUrl, timers = globalThis }) {
  const manualOnly = (platform === 'darwin' && !macSigned) || platform === 'linux';
  let current = { status: packaged ? 'idle' : 'off' };
  let lastError = null;
  let installing = false;
  let next = null;

  const set = (s) => { current = s; };
  const schedule = () => {
    if (next) timers.clearTimeout(next);
    next = timers.setTimeout(check, CHECK_EVERY_MS);
  };
  const failed = (err) => {
    const msg = String(err?.message || err);
    if (msg !== lastError) log?.info(`update check failed: ${msg}`);
    lastError = msg;
  };
  async function check() {
    schedule();
    try { await updater.checkForUpdates(); } catch (err) { failed(err); }
  }
  const installWhenIdle = () => {
    if (installing) return;
    if (!isIdle()) { set({ ...current, status: 'waiting' }); timers.setTimeout(installWhenIdle, IDLE_POLL_MS); return; }
    installing = true;
    quitAndInstall();
  };

  updater.on('update-available', (info) => {
    lastError = null;
    if (current.status === 'ready' || current.status === 'waiting') return;
    set(manualOnly
      ? { status: 'manual', version: info.version, url: `${releasesUrl}/tag/v${info.version}` }
      : { status: 'downloading', version: info.version });
  });
  updater.on('update-not-available', () => { lastError = null; });
  updater.on('update-downloaded', (info) => { if (current.status !== 'waiting') set({ status: 'ready', version: info.version }); });
  updater.on('error', failed);

  return {
    state: () => ({ ...current }),
    async start() {
      if (!packaged) return;
      updater.autoDownload = !manualOnly;
      updater.autoInstallOnAppQuit = !manualOnly;
      await check();
    },
    /** "Restart to update": now if idle, else as soon as the agents are done. */
    restart() {
      if (current.status === 'ready' || current.status === 'waiting') installWhenIdle();
    },
  };
}

module.exports = { createUpdates, CHECK_EVERY_MS };
