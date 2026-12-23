// entwine desktop: an Electron window onto the entwine engine.
//
// The engine (the same code the CLI runs) starts in this main process behind a loopback-only
// server with a random per-launch token. The window is a plain, sandboxed web page: no Node in
// the renderer, no preload, no remote content. Everything it does goes through the server's API.
const { app, BrowserWindow, Menu, clipboard, dialog, nativeTheme, session, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { rootFor, sandboxFor } = require('./paths.cjs');
const { appMenu, contextMenu, webLink } = require('./shell.cjs');

const WHERE = { isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, dirname: __dirname };
const ROOT = rootFor(WHERE);
const SMOKE = process.argv.includes('--smoke');
const RELEASES_URL = 'https://github.com/Deplete-ui/entwine/releases';
// Unsigned Mac builds can't replace themselves: they link the release page instead. Flip once builds are Developer ID signed.
const MAC_SIGNED = false;
const INSTALL_GRACE_MS = 15_000;
let win = null;
let srv = null;
let engine = null;
let updates = null;
let log = null; // the engine's log once loaded (<home>/logs/entwine.log); errors before that reach only the dialog

process.on('uncaughtException', (err) => {
  log?.error('uncaught exception', err);
  dialog.showErrorBox('entwine hit an error', String(err?.stack || err));
});
process.on('unhandledRejection', (err) => { log?.error('unhandled rejection', err); });

// `--smoke` checks a build without opening a window or touching the user's data, so it may run beside the app.
if (!SMOKE && !app.requestSingleInstanceLock()) app.quit();

async function boot() {
  const load = (f) => import(pathToFileURL(path.join(ROOT, 'src', f)).href);
  // From the Dock or a launcher the app has a minimal PATH: take the login shell's (PATH only) before claude is looked up.
  const { guiPath } = await load('gui-path.mjs');
  process.env.PATH = guiPath();
  const { Engine } = await load('engine.mjs');
  const { startServer } = await load('server.mjs');
  const { Log } = await load('log.mjs');
  const { defaultHome } = await load('home.mjs');
  const home = defaultHome();
  log = new Log({ dir: path.join(home, 'logs') });
  // Setup's "Choose…": the native folder picker, attached to the window. Only the desktop app has one.
  const pickFolder = async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a project folder', properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0] ?? null;
  };
  const { desktopSandbox } = await load('sandbox/sandbox.mjs');
  engine = new Engine({ home, log, sandbox: desktopSandbox({ home, log, files: sandboxFor(WHERE) }) });
  engine.agents.on('approval', ({ state }) => { if (state === 'pending' && win && !win.isFocused()) win.flashFrame(true); });
  updates = makeUpdates(engine);
  srv = await startServer({ engine, pickFolder, updates });

  // Nothing in the page needs a device or a notification. Clipboard write is for "Copy as Markdown".
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'clipboard-sanitized-write'));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === 'clipboard-sanitized-write');

  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 520,
    title: 'entwine',
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0e1116' : '#ffffff',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, spellcheck: true },
  });
  win.once('ready-to-show', () => win.show());
  // Stay on our own origin; real links open in the user's browser (https only).
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`${srv.origin}/`)) { e.preventDefault(); openExternal(url); }
  });
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  win.webContents.on('context-menu', (_e, params) => {
    const wc = win.webContents;
    const items = contextMenu(params, { replace: (word) => wc.replaceMisspelling(word), learn: (word) => wc.session.addWordToSpellCheckerDictionary(word), copyLink: (url) => clipboard.writeText(url) });
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });
  win.on('focus', () => win.flashFrame(false));
  win.on('close', (e) => { if (!mayClose()) e.preventDefault(); });
  win.on('closed', () => { win = null; });
  await win.loadURL(srv.url);
  updates.start().catch((err) => log?.error('update check failed', err));
  engine.trySandbox().catch((err) => log?.error('trying the sandbox failed', err));
}

/** In-app updates. From source there is nothing to update, so electron-updater isn't even loaded. */
function makeUpdates(engine) {
  const { createUpdates } = require('./updates.cjs');
  const updater = app.isPackaged ? require('electron-updater').autoUpdater : new (require('node:events').EventEmitter)();
  if (app.isPackaged) updater.logger = null; // failures reach our log through updates.cjs, redacted
  return createUpdates({ updater, packaged: app.isPackaged, platform: process.platform, macSigned: MAC_SIGNED, isIdle: () => engine.idle, quitAndInstall: () => installUpdate(updater), log, releasesUrl: RELEASES_URL });
}

/** Stop the server (and with it every agent) first, then quit through the updater; `closing` keeps before-quit from running again. */
async function installUpdate(updater) {
  closing = true;
  await srv?.close().catch((err) => log?.error('closing before the update failed', err));
  updater.quitAndInstall(false, true);
  // quitAndInstall returns without quitting when the installer can't start: relaunch rather than
  // leave a window whose server is closed. The update is still downloaded for the next try.
  setTimeout(() => { log?.error('the update did not install; relaunching'); app.relaunch(); app.exit(0); }, INSTALL_GRACE_MS).unref();
}

function openExternal(url) {
  const link = webLink(url);
  if (link) shell.openExternal(link).catch((err) => log?.error('could not open a link', err));
}

/** Closing stops whatever is working, so ask first; once the answer is yes, it isn't asked again on the way out. */
function mayClose() {
  if (closing || !engine || engine.idle) return true;
  const [stop, keep] = [0, 1];
  const answer = dialog.showMessageBoxSync(win, { type: 'question', message: 'Close entwine and stop what is running?', detail: 'An agent or an answer is still being worked on. Edits already made stay in your files.', buttons: ['Close and stop', 'Keep working'], defaultId: keep, cancelId: keep, noLink: true });
  if (answer !== stop) return false;
  engine = null;
  return true;
}

app.on('web-contents-created', (_e, wc) => wc.on('will-attach-webview', (e) => e.preventDefault()));
app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});
app.on('window-all-closed', () => app.quit());

let closing = false;
app.on('before-quit', (e) => {
  if (closing || !srv) return;
  e.preventDefault();
  if (!mayClose()) return;
  closing = true;
  srv.close().finally(() => app.quit());
});

Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu(process.platform)));

async function smoke() {
  const { runSmoke } = require('./smoke.cjs');
  app.exit(await runSmoke({ root: ROOT, version: app.getVersion(), sandboxFiles: sandboxFor(WHERE) }));
}

app.whenReady().then(SMOKE ? smoke : boot).catch((err) => {
  log?.error('boot failed', err);
  dialog.showErrorBox('entwine could not start', String(err?.stack || err));
  app.quit();
});
