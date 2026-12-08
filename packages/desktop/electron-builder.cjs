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
  electronDist: resolve(__dirname, 'node_modules/electron/dist'),
  artifactName: 'BabelPaper-${version}-${arch}-setup.${ext}',
  win: { target: [{ target: 'nsis', arch: ['x64'] }], icon: 'build/icon.ico', signExecutable: false },
  fileAssociations: [
    { ext: 'pdf', name: 'PDF Document', description: 'Portable Document Format', role: 'Viewer' },
  ],
  nsis: { oneClick: false, perMachine: false, allowElevation: false,
    allowToChangeInstallationDirectory: true, createDesktopShortcut: true,
    createStartMenuShortcut: true, deleteAppDataOnUninstall: false, runAfterFinish: false },
  publish: feed ? [{ provider: 'generic', url: feed }] : null,
};
