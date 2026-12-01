// Run a reproducible offline desktop benchmark against an isolated project store.
// pnpm benchmark -- 300000 20 (milliseconds, pages); run pnpm build first.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, platform, release } from 'node:os';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const duration = Number(process.argv[2] ?? 300000);
const pages = Number(process.argv[3] ?? 20);
if (!Number.isFinite(duration) || duration < 1000 || duration > 1800000) throw new Error('duration must be 1000–1800000 ms');
const desktop = resolve(root, 'packages/desktop');
const output = resolve(root, 'scratch', `benchmark-${pages}-${Date.now()}`);
mkdirSync(output, { recursive: true });
mkdirSync(resolve(output, 'profile'), { recursive: true });
await new Promise((done, reject) => {
  const child = spawn(process.execPath, [resolve(root, 'scripts/create-benchmark-pdf.mjs'), resolve(output, 'paper.pdf'), String(pages)], { stdio: 'inherit' });
  child.on('exit', (code) => code === 0 ? done() : reject(new Error(`fixture exit ${code}`)));
});
writeFileSync(resolve(output, 'hardware.json'), JSON.stringify({ cpu: cpus()[0]?.model, logicalCpus: cpus().length,
  memoryGiB: totalmem() / 2 ** 30, platform: platform(), osRelease: release(),
  cpuThrottle: Number(process.env.BABEL_CPU_THROTTLE ?? 1), simulatedLaptop: Number(process.env.BABEL_CPU_THROTTLE ?? 1) > 1,
  offscreen: process.env.BABEL_BENCHMARK_OFFSCREEN === '1', frameRate: process.env.BABEL_BENCHMARK_OFFSCREEN === '1' ? 60 : 'display' }, null, 2));
const env = { ...process.env, BABEL_DEBUG: '1', BABEL_FAKE_MODEL: '1', BABEL_FAKE_SPEED: '4000', BABEL_BENCHMARK: '1',
  BABEL_BENCHMARK_OFFSCREEN: process.env.BABEL_BENCHMARK_OFFSCREEN ?? '0',
  BABEL_TEST_USER_DATA: resolve(output, 'profile'), BABEL_OPEN: resolve(output, 'paper.pdf'),
  BABEL_SCREENSHOT: resolve(output, 'screenshot.png'), BABEL_SCREENSHOT_DELAY: '5000', BABEL_EVAL_SETTLE: '300',
  BABEL_EVAL: `(async()=>{while(!window.__babelBenchmark)await new Promise(r=>setTimeout(r,50));return await window.__babelBenchmark.run(${duration})})()` };
delete env.ELECTRON_RUN_AS_NODE;
if (process.env.BABEL_CPU_PROFILE === '1') env.BABEL_CPU_PROFILE = resolve(output, 'startup.cpuprofile');
if (process.env.BABEL_STARTUP_TRACE === '1') env.BABEL_STARTUP_TRACE = resolve(output, 'startup.trace.json');
const electron = require(require.resolve('electron', { paths: [desktop] }));
const log = [];
const child = spawn(electron, [desktop], { cwd: desktop, env, windowsHide: true });
const deadline = setTimeout(() => { console.error('Benchmark exceeded its startup/run deadline'); child.kill(); }, duration + 90000);
child.stdout.on('data', (data) => { const text = data.toString(); log.push(text); process.stdout.write(text); });
child.stderr.on('data', (data) => { log.push(data.toString()); process.stderr.write(data); });
child.on('exit', (code) => {
  clearTimeout(deadline);
  const contents = log.join('');
  writeFileSync(resolve(output, 'run.log'), contents);
  const metricsLine = contents.split(/\r?\n/).find((line) => line.includes('[benchmark] {'));
  const memoryLine = contents.split(/\r?\n/).find((line) => line.startsWith('[process-memory] '));
  try {
    if (!metricsLine || contents.includes('[eval failed]')) throw new Error('Benchmark did not complete all phases');
    const start = metricsLine.indexOf('{'); const end = metricsLine.lastIndexOf('}');
    const metrics = JSON.parse(metricsLine.slice(start, end + 1));
    if (metrics.phases?.length !== 6 || metrics.phases.some((p) => !(p.presentation?.count > 0)) ||
      !(metrics.realEngineColdPresentation?.count > 0) || !(metrics.syncFollowerScrollEvent?.count > 0) ||
      metrics.presentationTimeouts?.length) throw new Error('Missing samples or sentence presentation timed out');
    writeFileSync(resolve(output, 'metrics.json'), JSON.stringify({ ...metrics,
      memory: memoryLine ? JSON.parse(memoryLine.slice('[process-memory] '.length)) : null }, null, 2));
    const checks = {
      coldPresentation: metrics.realEngineColdPresentation.p95 < 100,
      streamingPresentation: metrics.presentation.p95 < 100,
      scrollSync: metrics.syncFollowerScrollEvent.p95 < 50,
      steadyLongTasks: metrics.longTasks.count === 0,
    };
    writeFileSync(resolve(output, 'acceptance.json'), JSON.stringify({ checks,
      timingTargetsMet: Object.values(checks).every(Boolean),
      physicalLaptopAccepted: false,
      note: 'CPU throttling and offscreen rendering are diagnostic workloads. Physical office laptop acceptance requires a native foreground run on that device. Two animation frames are a DOM paint proxy.' }, null, 2));
    process.exitCode = code ?? 1;
    if (process.argv.includes('--acceptance') && !Object.values(checks).every(Boolean)) process.exitCode = 1;
  } catch (error) { console.error(String(error)); process.exitCode = 1; }
  console.log(`Benchmark artifacts: ${output}`);
});
