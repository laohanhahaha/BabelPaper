// Offline, isolated desktop session with Step-like response latency.
// pnpm experience [first-response-ms] [characters-per-second]
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const latency = Number(process.argv[2] ?? 6000);
const speed = Number(process.argv[3] ?? 160);
if (!Number.isFinite(latency) || latency < 0 || latency > 60000 || !Number.isFinite(speed) || speed <= 0 || speed > 10000) {
  throw new Error('Latency must be 0–60000 ms; speed must be 1–10000 characters/second.');
}
const desktop = resolve(root, 'packages/desktop');
const output = resolve(root, 'scratch', `experience-${Date.now()}`);
const profile = resolve(output, 'profile');
mkdirSync(profile, { recursive: true });
writeFileSync(resolve(profile, 'settings.json'), JSON.stringify({ model: {
  provider: 'openai-compatible', baseUrl: 'https://api.stepfun.com/step_plan/v1',
  translationModel: 'step-5-preview', layoutModel: 'step-5-preview',
  modelLayout: true, sourceLayoutRepair: false, concurrency: 3,
}, theme: 'light', paperTone: 'white' }, null, 2));
const env = { ...process.env, BABEL_DEBUG: '1', BABEL_FAKE_MODEL: '1', BABEL_FAKE_UNPRICED: '1',
  BABEL_FAKE_LATENCY_MS: String(latency), BABEL_FAKE_SPEED: String(speed),
  BABEL_TEST_USER_DATA: profile, BABEL_OPEN: resolve(root, 'samples/resnet.pdf') };
for (const key of ['ELECTRON_RUN_AS_NODE', 'BABEL_BENCHMARK', 'BABEL_SCREENSHOT', 'BABEL_EVAL', 'BABEL_CPU_PROFILE', 'ELECTRON_RENDERER_URL']) delete env[key];
const require = createRequire(import.meta.url);
const electron = require(require.resolve('electron', { paths: [desktop] }));
console.log(`Offline experience preview: ${output}\nFirst response: ${latency} ms; stream: ${speed} chars/sec. No model requests or API keys.`);
const child = spawn(electron, [desktop], { cwd: desktop, env, windowsHide: true });
const log = [];
for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log.push(data.toString()); process.stdout.write(data); });
child.on('error', (error) => { console.error(error); process.exitCode = 1; });
child.on('exit', (code) => { writeFileSync(resolve(output, 'run.log'), log.join('')); process.exitCode = code ?? 1; });
