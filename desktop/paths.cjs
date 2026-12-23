// Where the engine's code lives: beside the repo's desktop/ folder when run from source, and in
// the app's resources folder when packaged (src/ and ui/ ship outside the asar archive so the
// approval bridge and the grep worker can be started from a real file path).
const path = require('node:path');

/** @param {{ isPackaged: boolean, resourcesPath: string, dirname: string }} where */
function rootFor({ isPackaged, resourcesPath, dirname }) {
  return isPackaged ? resourcesPath : path.join(dirname, '..');
}

/** The folder of the sandbox's own programs: unpacked beside the archive when packaged. */
function sandboxFor({ isPackaged, resourcesPath, dirname }) {
  const base = isPackaged ? path.join(resourcesPath, 'app.asar.unpacked') : dirname;
  const engine = path.join(base, 'node_modules', '@anthropic-ai', 'sandbox-runtime');
  return { helper: path.join(base, 'sandbox', 'helper.mjs'), setup: path.join(base, 'sandbox', 'windows.mjs'), srtWin: path.join(engine, 'vendor', 'srt-win', process.arch === 'arm64' ? 'arm64' : 'x64', 'srt-win.exe') };
}

module.exports = { rootFor, sandboxFor };
