// Repeatable Electron acceptance at Step-like latency, without network or credentials.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktop = resolve(root, 'packages/desktop');
const output = resolve(root, 'scratch', `experience-smoke-${Date.now()}`);
mkdirSync(resolve(output, 'profile'), { recursive: true });
const env = { ...process.env, BABEL_DEBUG: '1', BABEL_FAKE_MODEL: '1', BABEL_FAKE_SPEED: '160', BABEL_FAKE_LATENCY_MS: '6000',
  BABEL_BENCHMARK: '1', BABEL_TEST_USER_DATA: resolve(output, 'profile'),
  BABEL_OPEN: resolve(root, 'samples/resnet.pdf'), BABEL_SCREENSHOT: resolve(output, 'screenshot.png'), BABEL_SCREENSHOT_DELAY: '500',
  BABEL_EVAL_SETTLE: '300', BABEL_EVAL: '(async()=>{while(!window.__babelBenchmark)await new Promise(r=>setTimeout(r,50));return await window.__babelBenchmark.experience()})()' };
delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
writeFileSync(resolve(output, 'profile/settings.json'), JSON.stringify({ model: { budget: 5, concurrency: 3, modelLayout: true } }));
const require = createRequire(import.meta.url);
const electron = require(require.resolve('electron', { paths: [desktop] }));
const child = spawn(electron, [desktop], { cwd: desktop, env, windowsHide: true });
let log = '';
const timer = setTimeout(() => { child.kill(); }, 240_000);
for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log += data.toString(); process.stdout.write(data); });
child.on('exit', (code) => {
  clearTimeout(timer); writeFileSync(resolve(output, 'run.log'), log);
  const line = log.split(/\r?\n/).find((s) => s.includes('[experience] {'));
  if (!line || log.includes('[eval failed]')) process.exitCode = 1;
  else {
    const report = JSON.parse(line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1));
    writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
    process.exitCode = code ?? 1;
  }
  console.log(`Experience artifacts: ${output}`);
});
