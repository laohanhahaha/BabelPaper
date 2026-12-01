// Opt-in paid API smoke test. Credentials arrive on stdin, never argv or disk.
// Pipe {provider, baseUrl, model, apiKey} as JSON into this script.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(root, 'packages/desktop/package.json'));
const viteRequire = createRequire(require.resolve('vite'));
const { build } = viteRequire('esbuild');
const fullPaper = process.argv.includes('--paper');
const source = process.argv.includes('--numeric-regression') ? 'numeric-regression' : process.argv.includes('--latency') ? 'latency-study' : fullPaper ? 'paper-experience' : 'model-smoke';
const entry = resolve(root, `packages/engine/out/${source}.mjs`);
mkdirSync(dirname(entry), { recursive: true });
await build({ entryPoints: [resolve(root, `scripts/${source}.ts`)], outfile: entry,
  bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external',
  plugins: [{ name: 'workspace', setup(build) {
    build.onResolve({ filter: /^@babelpaper\/(core|engine)$/ }, ({ path }) =>
      ({ path: resolve(root, `packages/${path.split('/')[1]}/src/index.ts`) }));
  } }] });
if (process.argv.includes('--compile-only')) {
  console.log(`Compiled ${source}; no credentials read and no model request made.`);
} else {
  const child = spawn(process.execPath, [entry, root, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
}
