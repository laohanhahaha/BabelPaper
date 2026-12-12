const { existsSync } = require('node:fs');
const { resolve } = require('node:path');

// Publishing is explicit; a local build never uploads release artifacts.
const feed = process.env.BABEL_UPDATE_URL?.trim();
if (feed) {
  const url = new URL(feed);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('BABEL_UPDATE_URL must be an HTTPS release directory without credentials or fragment');
  }
}
module.exports = {
  appId: 'com.babelpaper.desktop',
  productName: 'BabelPaper',
  directories: { output: resolve(__dirname, '../../release') },
  files: ['out/**', 'package.json', '!node_modules/@babelpaper/**'],
  asar: true,
  asarUnpack: ['**/*.node'],
  npmRebuild: false, // Canvas uses Node-API binaries, SQLite is built into Electron.
  ...(!process.env.CI &&
  (process.platform === 'win32' || process.platform === 'linux') &&
  existsSync(resolve(__dirname, 'node_modules/electron/dist'))
    ? { electronDist: resolve(__dirname, 'node_modules/electron/dist') }
    : {}),
  artifactName: 'BabelPaper-${version}-${arch}-setup.${ext}',
  win: { target: [{ target: 'nsis', arch: ['x64'] }], icon: 'build/icon.ico', signExecutable: false },
  mac: {
    category: 'public.app-category.productivity',
    icon: 'build/icon.png',
    target: [
      { target: 'dmg', arch: [process.arch === 'x64' ? 'x64' : 'arm64'] },
      { target: 'zip', arch: [process.arch === 'x64' ? 'x64' : 'arm64'] },
    ],
    artifactName: 'BabelPaper-${version}-${arch}.${ext}',
    identity: null,
  },
  linux: {
    executableName: 'babelpaper',
    category: 'Office',
    icon: 'build/icon.png',
    maintainer: 'laohanhahaha <161525884+laohanhahaha@users.noreply.github.com>',
    synopsis: 'Structure-preserving AI paper translator',
    syncDesktopName: true,
    target: [
      { target: 'AppImage', arch: ['x64'] },
      { target: 'deb', arch: ['x64'] },
    ],
    artifactName: 'BabelPaper-${version}-${arch}.${ext}',
  },
  deb: {
    packageName: 'babelpaper',
  },
  fileAssociations: [
    { ext: 'pdf', name: 'PDF Document', description: 'Portable Document Format', mimeType: 'application/pdf', role: 'Viewer' },
  ],
  nsis: { oneClick: false, perMachine: false, allowElevation: false,
    allowToChangeInstallationDirectory: true, createDesktopShortcut: true,
    createStartMenuShortcut: true, deleteAppDataOnUninstall: false, runAfterFinish: false },
  publish:
    process.env.BABEL_DISABLE_UPDATE_FEED === '1'
      ? null
      : feed
        ? [{ provider: 'generic', url: feed }]
        : [{ provider: 'github', owner: 'laohanhahaha', repo: 'BabelPaper', releaseType: 'release' }],
};
