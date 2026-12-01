// Read-only evidence export through the production renderer; no model credential or call.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktop = resolve(root, 'packages/desktop');
const require = createRequire(resolve(desktop, 'package.json'));
const { build } = createRequire(require.resolve('vite'))('esbuild');
const entry = resolve(desktop, 'out/main/corpus-render.mjs');
await build({ entryPoints: [resolve(root, 'scripts/corpus-render.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external',
  banner: { js: "import { fileURLToPath as entryFilePath } from 'node:url'; import { dirname as entryDirectory } from 'node:path'; const __dirname = entryDirectory(entryFilePath(import.meta.url));" },
  plugins: [{ name: 'workspace', setup(b) { b.onResolve({ filter: /^@babelpaper\/core$/ }, () => ({ path: resolve(root, 'packages/core/src/index.ts') })); } }] });
if (process.argv.includes('--compile-only')) { console.log('Read-only corpus evidence exporter compiled'); process.exit(0); }
const env = { ...process.env };
for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'BABEL_FAKE_MODEL', 'BABEL_FAKE_VISUAL_EXERCISE']) delete env[key];
const child = spawn(require('electron'), [entry, root, ...process.argv.slice(2)], { cwd: desktop, env, stdio: 'inherit', windowsHide: true });
child.on('error', error => { console.error(String(error)); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
