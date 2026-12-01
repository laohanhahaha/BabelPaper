import { createReadStream, readFileSync, statSync, writeFileSync, existsSync, openSync, readSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(resolve(root, 'packages/desktop/package.json'), 'utf8'));
const files = [`BabelPaper-${version}-x64-setup.exe`, `BabelPaper-${version}-x64-setup.exe.blockmap`];
const artifacts = [];
for (const name of files) {
  const path = resolve(root, 'release', name); const sha256 = createHash('sha256'); const sha512 = createHash('sha512');
  for await (const chunk of createReadStream(path)) { sha256.update(chunk); sha512.update(chunk); }
  artifacts.push({ name, bytes: statSync(path).size, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') });
}
const installerPath = resolve(root, 'release', files[0]);
const header = Buffer.alloc(4096); const handle = openSync(installerPath, 'r');
try { readSync(handle, header, 0, header.length, 0); } finally { closeSync(handle); }
const pe = header.readUInt32LE(0x3c); const optional = pe + 24;
if (header.toString('ascii', pe, pe + 4) !== 'PE\0\0') throw new Error('Installer is not a PE executable');
const directories = optional + (header.readUInt16LE(optional) === 0x20b ? 112 : 96);
const hasEmbeddedSignature = header.readUInt32LE(directories + 4 * 8 + 4) > 0;
let authenticode = hasEmbeddedSignature ? 'unavailable' : 'NotSigned';
if (hasEmbeddedSignature) try {
  authenticode = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `(Get-AuthenticodeSignature -LiteralPath '${installerPath.replaceAll("'", "''")}').Status.ToString()`],
    { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch { /* Embedded signature presence does not establish a trusted certificate chain. */ }
const manifest = { product: 'BabelPaper', version, platform: 'win32', arch: 'x64', generatedAt: new Date().toISOString(),
  baseCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  worktreeDirty: Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()),
  signed: authenticode === 'unavailable' ? null : authenticode === 'Valid', hasEmbeddedSignature, authenticodeStatus: authenticode,
  releaseFeedConfigured: existsSync(resolve(root, 'release/win-unpacked/resources/app-update.yml')), artifacts,
  note: 'Local unsigned acceptance build. Set signing credentials and an HTTPS update feed before public distribution.' };
const target = resolve(root, 'release', `BabelPaper-${version}-manifest.json`);
writeFileSync(target, JSON.stringify(manifest, null, 2)); console.log(target);
