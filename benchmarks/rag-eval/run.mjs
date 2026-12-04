// Zero-dependency runner that bundles `benchmarks/rag-eval/run.ts` against
// workspace `@babelpaper/engine` & `@babelpaper/core` via esbuild and runs it in Node.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(resolve(root, 'packages/desktop/package.json'));
const { build } = createRequire(require.resolve('vite'))('esbuild');
const entry = resolve(root, `packages/engine/out/rag-eval-runner-${process.pid}.mjs`);
mkdirSync(dirname(entry), { recursive: true });

await build({
  entryPoints: [resolve(root, 'benchmarks/rag-eval/run.ts')],
  outfile: entry,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  plugins: [
    {
      name: 'workspace',
      setup(b) {
        b.onResolve({ filter: /^@babelpaper\/core$/ }, () => ({
          path: resolve(root, 'packages/core/src/index.ts'),
        }));
        b.onResolve({ filter: /^@babelpaper\/engine$/ }, () => ({
          path: resolve(root, 'packages/engine/src/index.ts'),
        }));
      },
    },
  ],
});

const child = spawn(process.execPath, [entry, root, ...process.argv.slice(2)], {
  stdio: 'inherit',
  windowsHide: true,
});
child.on('error', (e) => {
  console.error(e);
  process.exitCode = 1;
});
child.on('exit', (code) => {
  try {
    rmSync(entry, { force: true });
  } catch {
    // ignore cleanup errors
  }
  process.exitCode = code ?? 1;
});
