import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktop = resolve(root, 'packages/desktop');
const require = createRequire(resolve(desktop, 'package.json'));
const { build } = createRequire(require.resolve('vite'))('esbuild');
const entry = resolve(desktop, 'out/main/long-page-smoke.mjs');
await build({ entryPoints: [resolve(root, 'scripts/long-page-evidence-smoke.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm',
  target: 'node22', packages: 'external', banner: { js: "import { fileURLToPath as entryFilePath } from 'node:url'; import { dirname as entryDirectory } from 'node:path'; const __dirname = entryDirectory(entryFilePath(import.meta.url));" } });
const output = resolve(root, 'scratch', `long-page-smoke-${Date.now()}`);
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
const child = spawn(require('electron'), [entry, root, process.argv[2], output], { cwd: desktop, env, windowsHide: true, stdio: 'inherit' });
child.on('error', error => { console.error(String(error)); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; console.log(`Long-page evidence: ${output}`); });
