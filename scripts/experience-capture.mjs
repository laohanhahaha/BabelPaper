// Capture a closed, completed acceptance project in the real Electron reader, without credentials.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (!process.argv[2]) throw new Error('Pass the closed acceptance projects directory');
const projects = resolve(process.argv[2]);
const fromScratch = relative(resolve(root, 'scratch'), projects);
if (fromScratch.startsWith('..') || isAbsolute(fromScratch)) throw new Error('Only isolated scratch projects can be captured');
const output = resolve(root, 'scratch', `experience-real-${Date.now()}`);
const profile = resolve(output, 'profile');
mkdirSync(profile, { recursive: true });
cpSync(projects, resolve(profile, 'projects'), { recursive: true });
writeFileSync(resolve(profile, 'settings.json'), JSON.stringify({ model: {
  provider: 'openai-compatible', baseUrl: 'https://api.stepfun.com/step_plan/v1',
  translationModel: 'step-5-preview', layoutModel: 'step-5-preview',
}, theme: 'light' }));
const desktop = resolve(root, 'packages/desktop');
const require = createRequire(import.meta.url);
const electron = require(require.resolve('electron', { paths: [desktop] }));
const env = { ...process.env, BABEL_DEBUG: '1', BABEL_TEST_USER_DATA: profile, BABEL_OPEN: resolve(root, 'samples/resnet.pdf'),
  BABEL_SCREENSHOT: resolve(output, 'screenshot.png'), BABEL_SCREENSHOT_DELAY: '4500',
  BABEL_EVAL: "(()=>{const text=document.querySelector('.sb-progress')?.textContent; if(!text?.includes('156/156'))throw Error('Completed paper did not restore');return {progress:text,activity:document.querySelector('.translation-activity')?.textContent}})()" };
for (const name of ['ELECTRON_RUN_AS_NODE', 'BABEL_FAKE_MODEL', 'BABEL_BENCHMARK', 'ELECTRON_RENDERER_URL']) delete env[name];
const child = spawn(electron, [desktop], { cwd: desktop, env, windowsHide: true });
let log = '';
for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log += data.toString(); process.stdout.write(data); });
child.on('exit', (code) => {
  writeFileSync(resolve(output, 'run.log'), log);
  process.exitCode = log.includes('[eval failed]') || !log.includes('[eval]') ? 1 : code ?? 1;
  console.log(`Real-paper capture: ${output}`);
});
