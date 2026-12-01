import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(root, 'packages/desktop/package.json'));
const { build } = createRequire(require.resolve('vite'))('esbuild');
const entry = resolve(root, 'scratch/defect-replay.mjs');
await build({ entryPoints: [resolve(root, 'scripts/defect-replay.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node22',
  packages: 'external', plugins: [{ name: 'workspace', setup(b) { b.onResolve({ filter: /^@babelpaper\/core$/ }, () => ({ path: resolve(root, 'packages/core/src/index.ts') })); } }] });
const child = spawn(process.execPath, [entry, root, ...process.argv.slice(2)], { cwd: root, windowsHide: true, stdio: 'inherit' });
child.on('error', error => { console.error(String(error)); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
