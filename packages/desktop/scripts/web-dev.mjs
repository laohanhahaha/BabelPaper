// Builds the local Node engine plugin (bundling workspace TS packages while
// keeping third-party packages external) and launches the Vite web dev server.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(desktop, '../..');
const require = createRequire(resolve(desktop, 'package.json'));
const { build } = createRequire(require.resolve('vite'))('esbuild');

const pluginOut = resolve(desktop, 'out/web/webDevPlugin.mjs');
await build({
  entryPoints: [resolve(desktop, 'scripts/webDevPlugin.ts')],
  outfile: pluginOut,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  plugins: [
    {
      name: 'workspace-ts',
      setup(b) {
        b.onResolve({ filter: /^@babelpaper\/core$/ }, () => ({ path: resolve(root, 'packages/core/src/index.ts') }));
        b.onResolve({ filter: /^@babelpaper\/engine\/analysis$/ }, () => ({ path: resolve(root, 'packages/engine/src/analysis/index.ts') }));
        b.onResolve({ filter: /^@babelpaper\/engine$/ }, () => ({ path: resolve(root, 'packages/engine/src/index.ts') }));
      },
    },
  ],
});

const viteCli = resolve(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
const child = spawn(process.execPath, [viteCli, '--config', resolve(desktop, 'vite.web.config.ts'), ...process.argv.slice(2)], {
  cwd: desktop,
  stdio: 'inherit',
  env: process.env,
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
