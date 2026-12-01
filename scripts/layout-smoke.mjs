// Full-document automatic layout in the real Electron renderer, using an offline model.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktop = resolve(root, 'packages/desktop');
const output = resolve(root, 'scratch', `layout-smoke-${Date.now()}`);
const profile = resolve(output, 'profile');
mkdirSync(profile, { recursive: true });
writeFileSync(resolve(profile, 'settings.json'), JSON.stringify({ model: { concurrency: 4, modelLayout: true } }));
const pdf = resolve(output, 'paper.pdf');
await new Promise((done, reject) => {
  const child = spawn(process.execPath, [resolve(root, 'scripts/create-benchmark-pdf.mjs'), pdf, '3'], { stdio: 'inherit', windowsHide: true });
  child.on('error', reject);
  child.on('exit', (code) => code === 0 ? done() : reject(new Error(`fixture exit ${code}`)));
});
const expression = `(async () => {
  const wait = async (predicate) => {
    const until = Date.now() + 60000;
    while (!predicate()) {
      if (Date.now() > until) throw new Error('automatic layout timed out');
      await new Promise(r => setTimeout(r, 50));
    }
  };
  await wait(() => window.__babelBenchmark);
  const { document: docStore, ui } = window.__babelBenchmark.stores;
  await wait(() => {
    const s = docStore.getState();
    return s.analyzed && Object.keys(s.targetLayouts).length === 6 && !s.activity?.layout;
  });
  const s = docStore.getState();
  const ids = s.pageBlocks.flat().filter(b => ['title','heading','paragraph','caption'].includes(b.kind)).map(b => b.id);
  if (!ids.length || !ids.every(id => s.translations[id]?.state === 'committed')) throw new Error('incomplete translation');
  for (let page = 0; page < 3; page++) for (const mode of ['faithful', 'reading']) {
    if (!s.targetLayouts[page + ':' + mode]) throw new Error('missing full-page plan');
  }
  ui.getState().set({ layoutMode: 'reading', currentPage: 2 });
  await new Promise(r => setTimeout(r, 300));
  ui.getState().set({ layoutMode: 'faithful', currentPage: 0 });
  await new Promise(r => setTimeout(r, 300));
  const report = { passed: true, pages: 3, committedBlocks: ids.length, plans: Object.keys(s.targetLayouts),
    checks: ['full document committed', 'both layouts cached for every page without visiting later pages', 'mode and page switches remain usable'],
    note: 'Offline fake model; validates scheduling and renderer delivery, not AI typography quality.' };
  console.log('[layout-smoke]', JSON.stringify(report));
  return report;
})()`;
const env = { ...process.env, BABEL_DEBUG: '1', BABEL_FAKE_MODEL: '1', BABEL_FAKE_SPEED: '0', BABEL_FAKE_LATENCY_MS: '0',
  BABEL_BENCHMARK: '1', BABEL_TEST_USER_DATA: profile, BABEL_OPEN: pdf,
  BABEL_SCREENSHOT: resolve(output, 'screenshot.png'), BABEL_SCREENSHOT_DELAY: '500', BABEL_EVAL_SETTLE: '300', BABEL_EVAL: expression };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_RENDERER_URL;
const require = createRequire(import.meta.url);
const electron = require(require.resolve('electron', { paths: [desktop] }));
const child = spawn(electron, [desktop], { cwd: desktop, env, windowsHide: true });
let log = '';
const timer = setTimeout(() => child.kill(), 90000);
for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log += data; process.stdout.write(data); });
child.on('error', (error) => { clearTimeout(timer); console.error(error); process.exitCode = 1; });
child.on('exit', (code) => {
  clearTimeout(timer);
  writeFileSync(resolve(output, 'run.log'), log);
  const line = log.split(/\r?\n/).find((s) => s.includes('[layout-smoke] {'));
  if (!line || log.includes('[eval failed]')) process.exitCode = 1;
  else {
    const report = JSON.parse(line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1));
    writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
    process.exitCode = report.passed ? (code ?? 1) : 1;
  }
  console.log(`Layout artifacts: ${output}`);
});
