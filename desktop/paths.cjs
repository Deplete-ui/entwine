// Where the engine's code lives: beside the repo's desktop/ folder when run from source, and in
// the app's resources folder when packaged (src/ and ui/ ship outside the asar archive so the
// approval bridge and the grep worker can be started from a real file path).
const path = require('node:path');

/** @param {{ isPackaged: boolean, resourcesPath: string, dirname: string }} where */
function rootFor({ isPackaged, resourcesPath, dirname }) {
  return isPackaged ? resourcesPath : path.join(dirname, '..');
}

module.exports = { rootFor };
