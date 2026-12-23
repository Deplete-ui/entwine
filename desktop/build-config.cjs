// electron-builder settings for the desktop app, as a function of the environment so signing turns
// on only where its secrets exist (the release workflow), and tests can read the result.
// The app id, product name and data folder are permanent once people have installed it: changing
// them strands their settings and keychain entry.

const all = (env, names) => names.every((n) => Boolean(env[n]));

function winSigning(env) {
  if (!all(env, ['AZURE_SIGN_ENDPOINT', 'AZURE_SIGN_ACCOUNT', 'AZURE_SIGN_PROFILE', 'AZURE_SIGN_PUBLISHER'])) return {};
  // Azure Artifact Signing; the tool itself authenticates with AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET.
  return {
    azureSignOptions: {
      endpoint: env.AZURE_SIGN_ENDPOINT,
      codeSigningAccountName: env.AZURE_SIGN_ACCOUNT,
      certificateProfileName: env.AZURE_SIGN_PROFILE,
      publisherName: env.AZURE_SIGN_PUBLISHER,
    },
  };
}

function macSigning(env) {
  // Without a Developer ID certificate: ad-hoc signed, which Apple silicon needs to run it at all.
  if (!env.CSC_LINK) return { identity: '-', notarize: false };
  return { hardenedRuntime: true, notarize: all(env, ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) };
}

const ENGINE = ['@anthropic-ai/sandbox-runtime', '@pondwader/socks5-server', 'commander', 'node-forge', 'zod'];

function configFor(env) {
  return {
    appId: 'io.github.deplete-ui.entwine',
    productName: 'entwine',
    directories: { output: 'dist' },
    // Inside app.asar: only the Electron entry point and its helpers (plus production dependencies).
    files: ['main.cjs', 'paths.cjs', 'shell.cjs', 'smoke.cjs', 'updates.cjs', 'sandbox/**'],
    // The sandbox's engine and its packages run as processes of their own, so as real files beside the archive.
    asarUnpack: ['sandbox/**', ...ENGINE.map((n) => `node_modules/${n}/**`)],
    // Beside it, as real files: the engine runs child processes from these paths. The ROOT
    // package.json goes here: the engine reads its version from <resources>/package.json (a release
    // test keeps it equal to desktop's, the one version).
    extraResources: [
      { from: '../src', to: 'src' },
      { from: '../ui', to: 'ui' },
      { from: '../package.json', to: 'package.json' },
      { from: '../LICENSE', to: 'LICENSE' },
    ],
    // The approval bridge is electron.exe run as Node (ELECTRON_RUN_AS_NODE): that fuse must stay on.
    electronFuses: { runAsNode: true },
    publish: { provider: 'github', owner: 'Deplete-ui', repo: 'entwine', releaseType: 'draft' },
    win: { target: ['nsis'], ...winSigning(env) },
    nsis: { oneClick: true, perMachine: false },
    // Both architectures: the runner is Apple silicon, and electron-builder otherwise builds only its own.
    mac: { target: [{ target: 'dmg', arch: ['arm64', 'x64'] }, { target: 'zip', arch: ['arm64', 'x64'] }], category: 'public.app-category.developer-tools', ...macSigning(env) },
    linux: { target: ['deb'], executableName: 'entwine', category: 'Development', maintainer: 'Deplete-ui <55361892+Deplete-ui@users.noreply.github.com>' },
  };
}

module.exports = { configFor };
