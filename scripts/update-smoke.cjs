// Run with Electron (no window). Real NSIS SDK + loopback feed + final installer.
// Verifies manual check/download and corrupted SHA-512 rejection, never installs.
const { app } = require('electron');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { mkdirSync, readFileSync, writeFileSync, createReadStream, statSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const assert = require('node:assert/strict');
const root = resolve(__dirname, '..');
const desktopRequire = createRequire(resolve(root, 'packages/desktop/package.json'));
const { NsisUpdater } = desktopRequire('electron-updater');
const { ElectronHttpExecutor } = desktopRequire('electron-updater/out/electronHttpExecutor');
const output = resolve(root, 'scratch', `update-smoke-${Date.now()}`);
mkdirSync(resolve(output, 'electron-profile'), { recursive: true }); app.setPath('userData', resolve(output, 'electron-profile'));
const installer = resolve(root, 'release/BabelPaper-0.1.0-x64-setup.exe');
const digest = (path) => createHash('sha512').update(readFileSync(path)).digest('base64');
const expected = digest(installer);
const report = { installer, checks: [], requests: [], passed: false };
let corrupt = false;
const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  report.requests.push(path);
  if (path === '/latest.yml') {
    const sha = corrupt ? Buffer.alloc(64, 7).toString('base64') : expected;
    response.end(`version: 0.1.0\nfiles:\n  - url: update.exe\n    sha512: ${sha}\n    size: ${statSync(installer).size}\npath: update.exe\nsha512: ${sha}\nreleaseDate: ${new Date().toISOString()}\n`);
  } else if (path === '/update.exe') {
    response.writeHead(200, { 'Content-Length': statSync(installer).size, 'Content-Type': 'application/octet-stream' });
    createReadStream(installer).pipe(response);
  } else { response.writeHead(404); response.end(); }
});
function updater(url, label) {
  const dir = resolve(output, label); mkdirSync(dir, { recursive: true });
  const config = resolve(dir, 'app-update.yml');
  writeFileSync(config, `provider: generic\nurl: ${url}\nupdaterCacheDirName: ${label}\n`);
  const adapter = { version: '0.0.9', name: 'BabelPaper-test', isPackaged: true,
    appUpdateConfigPath: config, userDataPath: dir, baseCachePath: dir,
    whenReady: async () => {}, relaunch() { throw new Error('Installation not allowed in transport acceptance'); },
    quit() { throw new Error('Installation not allowed in transport acceptance'); }, onQuit() {} };
  const driver = new NsisUpdater(null, adapter);
  driver.httpExecutor = new ElectronHttpExecutor(() => {});
  driver.autoDownload = false; driver.autoInstallOnAppQuit = false;
  driver.disableDifferentialDownload = true; driver.disableWebInstaller = true; driver.logger = null;
  driver.on('error', () => {});
  return driver;
}
app.whenReady().then(async () => {
  const deadline = setTimeout(() => { report.error = 'Update transport acceptance exceeded 90 seconds'; app.exit(1); }, 90000);
  try {
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const valid = updater(url, 'valid');
    const found = await valid.checkForUpdates(); assert.equal(found.updateInfo.version, '0.1.0');
    assert(!report.requests.includes('/update.exe'), 'Checking downloaded an installer automatically');
    const files = await valid.downloadUpdate(); assert.equal(files.length, 1);
    assert.equal(digest(files[0]), expected, 'Downloaded installer differs from release artifact');
    assert.equal(valid.quitAndInstallCalled, false);
    report.checks.push({ name: 'real NSIS SDK manual check and SHA-512 verified download', passed: true });
    corrupt = true;
    const invalid = updater(url, 'corrupt');
    await invalid.checkForUpdates();
    await assert.rejects(() => invalid.downloadUpdate(), /checksum|sha512|digest/i);
    assert.equal(invalid.installerPath, null, 'Corrupted update became installable');
    report.checks.push({ name: 'real NSIS SDK rejects corrupt metadata checksum before installation', passed: true });
    report.passed = true;
  } catch (error) { report.error = String(error); }
  finally {
    clearTimeout(deadline); await new Promise((done) => server.close(done));
    writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(`Update transport acceptance: ${output}; passed=${report.passed}`); app.exit(report.passed ? 0 : 1);
  }
});
