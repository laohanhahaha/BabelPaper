import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(root, 'packages/desktop/package.json'));
const { build } = createRequire(require.resolve('vite'))('esbuild');
const entry = resolve(root, 'packages/engine/out/quality.mjs'); mkdirSync(dirname(entry), { recursive: true });
await build({ entryPoints: [resolve(root, 'scripts/quality.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external',
  plugins: [{ name: 'workspace', setup(build) { build.onResolve({ filter: /^@babelpaper\/core$/ }, () => ({ path: resolve(root, 'packages/core/src/index.ts') })); } }] });
const child = spawn(process.execPath, [entry, root, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });
child.on('exit', (code) => { process.exitCode = code ?? 1; });
