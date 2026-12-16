// electron-builder settings for the desktop app. The app id, product name and data folder are
// permanent once people have installed it: changing them strands their settings and keychain entry.
module.exports = {
  appId: 'io.github.deplete-ui.entwine',
  productName: 'entwine',
  directories: { output: 'dist' },
  // Inside app.asar: only the Electron entry point and its helpers.
  files: ['main.cjs', 'paths.cjs', 'smoke.cjs'],
  // Beside it, as real files: the engine runs child processes from these paths.
  // The root package.json: the engine reads its version from <resources>/package.json (a release test keeps it equal to desktop's).
  extraResources: [
    { from: '../src', to: 'src' },
    { from: '../ui', to: 'ui' },
    { from: '../package.json', to: 'package.json' },
    { from: '../LICENSE', to: 'LICENSE' },
  ],
  // The approval bridge is electron.exe run as Node (ELECTRON_RUN_AS_NODE): that fuse must stay on.
  electronFuses: { runAsNode: true },
  win: { target: ['nsis'] },
  nsis: { oneClick: true, perMachine: false },
  mac: { target: ['dmg', 'zip'], category: 'public.app-category.developer-tools' },
  linux: { target: ['deb'], category: 'Development', maintainer: 'Deplete-ui <55361892+Deplete-ui@users.noreply.github.com>' },
};
