// Actual Electron screenshots + model tools + private candidate + persistence.
// Uses a deterministic offline model, never reads a real API key.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktop = resolve(root, 'packages/desktop');
const output = resolve(root, 'scratch', `visual-review-smoke-${Date.now()}`);
const profile = resolve(output, 'profile');
const evidence = resolve(output, 'evidence');
mkdirSync(profile, { recursive: true });
writeFileSync(resolve(profile, 'settings.json'), JSON.stringify({ model: { concurrency: 4, modelLayout: false, visualReview: true } }));
const pdf = resolve(output, 'paper.pdf');
await new Promise((done, reject) => {
  const child = spawn(process.execPath, [resolve(root, 'scripts/create-benchmark-pdf.mjs'), pdf, '3'], { stdio: 'inherit', windowsHide: true });
  child.on('error', reject); child.on('exit', (code) => code === 0 ? done() : reject(new Error(`fixture exit ${code}`)));
});
const expression = `(async () => {
  const wait = async (predicate) => { const until = Date.now() + 60000;
    while (!predicate()) { if (Date.now() > until) throw new Error('visual review timed out'); await new Promise(r => setTimeout(r, 40)); } };
  await wait(() => window.__babelBenchmark);
  const { document: store, ui, settings } = window.__babelBenchmark.stores;
  await wait(() => store.getState().analyzed && Object.values(store.getState().translations).every(t => t.activeRevisionId));
  const first = store.getState().pageBlocks[0].find(b => store.getState().translations[b.id]);
  const translation = store.getState().translations[first.id];
  await store.getState().engine.saveAnnotation(store.getState().doc.docId, { id: 'visual-smoke-note', nodeId: first.id, kind: 'note', color: 'yellow',
    side: 'target', span: [0, 2], quote: '原有译文', note: '请优化此句，同时保持数字和引用完整。', revisionId: translation.activeRevisionId, createdAt: new Date().toISOString() });
  const currentSettings = settings.getState().settings;
  await settings.getState().save({ ...currentSettings, model: { ...currentSettings.model, modelLayout: true, visualReview: true } });
  ui.getState().set({ currentPage: 0, rightOpen: true, rightTab: 'details' });
  await wait(() => store.getState().visualReviews.length === 6 && !store.getState().activity?.layout);
  const state = store.getState();
  const report = state.visualReviews.find(r => r.pageIndex === 0 && r.mode === 'faithful');
  if (!report.changedNodes.includes(first.id)) throw new Error('candidate translation was not committed');
  if (!report.evidence.some(e => e.pageIndex === 1 && e.mode === 'source')) throw new Error('adjacent page was not requested');
  const text = state.translations[first.id].segments.flatMap(s => s.inlines.map(i => i.text ?? i.display ?? '')).join('');
  if (!text.startsWith('复核：')) throw new Error('candidate content absent');
  if (state.visualReviews.some(r => r.workflow !== 'defect-v3') || new Set(state.visualReviews.map(r => r.batchId)).size !== 1) throw new Error('defect-driven review not used');
  const value = { passed: true, pages: 3, reviews: state.visualReviews.length, workflow: 'defect-v3', scanBatches: 1,
    interactions: report.rounds, firstRevision: state.translations[first.id].activeRevisionId,
    checks: ['every page reviewed in both modes', 'adjacent-page crop requested by model', 'candidate screenshot viewed before commit', 'translation changed through revision path'],
    note: 'Deterministic offline model; no semantic or typography quality claim.' };
  console.log('[visual-review-smoke]', JSON.stringify(value)); return value;
})()`;
const env = { ...process.env, BABEL_DEBUG: '1', BABEL_FAKE_MODEL: '1', BABEL_FAKE_VISUAL_EXERCISE: '1', BABEL_FAKE_SPEED: '0', BABEL_FAKE_LATENCY_MS: '0',
  BABEL_BENCHMARK: '1', BABEL_TEST_USER_DATA: profile, BABEL_OPEN: pdf, BABEL_EVIDENCE_DIR: evidence,
  BABEL_SCREENSHOT: resolve(output, 'reader.png'), BABEL_SCREENSHOT_DELAY: '500', BABEL_EVAL_SETTLE: '300', BABEL_EVAL: expression };
delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
const require = createRequire(import.meta.url);
const electron = require(require.resolve('electron', { paths: [desktop] }));
const child = spawn(electron, [desktop], { cwd: desktop, env, windowsHide: true });
let log = '';
const timer = setTimeout(() => child.kill(), 90000);
for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log += data; process.stdout.write(data); });
child.on('error', (error) => { clearTimeout(timer); console.error(error); process.exitCode = 1; });
child.on('exit', async (code) => {
  clearTimeout(timer); writeFileSync(resolve(output, 'run.log'), log);
  try {
    const line = log.split(/\r?\n/).find((s) => s.includes('[visual-review-smoke] {'));
    if (!line || log.includes('[eval failed]')) throw new Error('renderer acceptance failed');
    const report = JSON.parse(line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1));
    const db = new DatabaseSync(resolve(profile, 'projects', readdirSync(resolve(profile, 'projects'))[0]), { readOnly: true });
    const reviews = db.prepare('SELECT report FROM visual_reviews').all();
    const note = JSON.parse(db.prepare("SELECT annotation FROM annotations WHERE annotation_id = 'visual-smoke-note'").get().annotation);
    if (reviews.length !== 6 || !note.reanchored || note.revisionId !== report.firstRevision) throw new Error('reports or annotation revision did not persist');
    db.close();
    const files = readdirSync(evidence);
    const metadata = files.filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(resolve(evidence, f), 'utf8')));
    if (!metadata.some((m) => m.annotationCount === 1) || !metadata.some((m) => m.request.region && m.request.scale === 2) || !metadata.some((m) => m.request.mode === 'reading')) throw new Error('screenshot evidence missing');
    // Metadata alone cannot prove Chromium captured the PDF canvases. The
    // fixture has a solid blue vector figure; verify its raster in every
    // full-page screenshot, including both sides of the reading layout.
    const { createCanvas, loadImage } = require(require.resolve('@napi-rs/canvas', { paths: [resolve(root, 'packages/engine')] }));
    let rastersChecked = 0;
    let localCropsChecked = 0;
    let localPixels = 0;
    let equivalentFullPixels = 0;
    for (const file of files.filter((f) => f.endsWith('.json'))) {
      const info = JSON.parse(readFileSync(resolve(evidence, file), 'utf8'));
      if (info.request.region) continue;
      if (info.request.nodeIds?.length) {
        for (const id of info.request.nodeIds) {
          const node = info.nodes.find(node => node.nodeId === id);
          if (!node || node.rect[0] < -1 || node.rect[1] < -1 || node.rect[2] > info.width + 1 || node.rect[3] > info.height + 1) throw new Error(`Requested node clipped: ${file}`);
        }
        const full = metadata.find(m => m.request.pageIndex === info.request.pageIndex && m.request.mode === info.request.mode && !m.request.nodeIds && !m.request.region);
        if (!full) throw new Error('Local evidence has no scanned full-page reference');
        localPixels += info.width * info.height; equivalentFullPixels += full.width * full.height;
        localCropsChecked++;
        continue;
      }
      const raster = await loadImage(readFileSync(resolve(evidence, file.replace(/\.json$/, '.png'))));
      const canvas = createCanvas(raster.width, raster.height); const context = canvas.getContext('2d');
      context.drawImage(raster, 0, 0);
      const pixels = context.getImageData(0, 0, raster.width, raster.height).data;
      let blue = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] >= 65 && pixels[i] <= 95 && pixels[i + 1] >= 85 && pixels[i + 1] <= 120 && pixels[i + 2] >= 130 && pixels[i + 2] <= 170) blue++;
      }
      if (blue < 100) throw new Error(`PDF figure missing from screenshot: ${file}`);
      rastersChecked++;
    }
    report.checks.push('target annotation reanchored to committed revision', 'reports stored in SQLite', 'actual screenshots contain annotation surface, reading mode and enlarged crops');
    report.checks.push('PDF raster verified by fixture figure pixels in every full-page screenshot');
    report.rastersChecked = rastersChecked;
    if (!localCropsChecked || localPixels >= equivalentFullPixels) throw new Error('Local evidence did not reduce screenshot area');
    report.localCropsChecked = localCropsChecked;
    report.localPixels = localPixels;
    report.equivalentFullPixels = equivalentFullPixels;
    report.checks.push('local screenshots contain all requested nodes and reduce uploaded image area');
    report.screenshots = files.filter((f) => f.endsWith('.png')).length;
    writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
    process.exitCode = code ?? 1;
  } catch (error) { console.error(error); process.exitCode = 1; }
  console.log(`Visual review artifacts: ${output}`);
});
