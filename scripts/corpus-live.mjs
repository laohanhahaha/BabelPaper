// Paid-model opt-in. Use encrypted desktop settings or an in-memory stdin profile.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktop = resolve(root, 'packages/desktop');
let profileInput = '';
if (!process.argv.includes('--compile-only')) {
  if (process.argv.includes('--resume')) {
    const i = process.argv.indexOf('--output');
    if (i < 0) throw new Error('--resume requires --output');
    profileInput = readFileSync(resolve(root, process.argv[i + 1], 'profile.json'), 'utf8');
  } else if (!process.argv.includes('--saved-settings')) {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) profileInput += chunk;
  }
  if (!profileInput.trim() && !process.argv.includes('--saved-settings')) throw new Error('Expected model profile on stdin or --saved-settings');
}
const require = createRequire(resolve(desktop, 'package.json'));
const { build } = createRequire(require.resolve('vite'))('esbuild');
const entry = resolve(desktop, 'out/main/corpus-live.mjs');
await build({ entryPoints: [resolve(root, 'scripts/corpus-live.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external',
  banner: { js: "import { fileURLToPath as entryFilePath } from 'node:url'; import { dirname as entryDirectory } from 'node:path'; const __dirname = entryDirectory(entryFilePath(import.meta.url));" },
  plugins: [{ name: 'workspace', setup(b) { b.onResolve({ filter: /^@babelpaper\/(core|engine)$/ }, ({ path }) => ({ path: resolve(root, `packages/${path.split('/')[1]}/src/index.ts`) })); } }] });
if (process.argv.includes('--compile-only')) { console.log('Live corpus runner compiled; no API call'); process.exit(0); }
const env = { ...process.env }; for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'BABEL_FAKE_MODEL', 'BABEL_FAKE_VISUAL_EXERCISE']) delete env[key];
const electron = require('electron');
if (process.argv.includes('--saved-settings')) {
  if (process.argv.includes('--resume')) throw new Error('Resume uses the batch encrypted profile; omit --saved-settings');
  const child = spawn(electron, [entry, root, ...process.argv.slice(2)], { cwd: desktop, env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  child.on('error', e => { console.error(e); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
} else {
// Windows GUI Electron does not reliably retain piped stdin. Parent receives
// stdin, then transfers it once through authenticated loopback IPC, no file.
const nonce = randomUUID();
const server = createServer(socket => {
  let token = '';
  socket.on('data', chunk => {
    token += chunk.toString();
    if (!token.includes('\n')) return;
    if (token.trim() !== nonce) { socket.destroy(); return; }
    socket.end(profileInput); profileInput = ''; server.close();
  });
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const child = spawn(electron, [entry, root, ...process.argv.slice(2), '--profile-port', String(server.address().port), '--profile-nonce', nonce], { cwd: desktop, env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
const transferTimer = setTimeout(() => { profileInput = ''; server.close(); child.kill(); }, 60000);
server.on('close', () => clearTimeout(transferTimer));
child.on('error', e => { console.error(e); process.exitCode = 1; server.close(); }); child.on('exit', code => { process.exitCode = code ?? 1; server.close(); });
}
