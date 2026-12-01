/** Local-only regression for an actual corpus page that previously exceeded screenshot limits. */
import { app, BrowserWindow } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DocumentSnapshot } from '@babelpaper/core';
import { renderEvidence } from '../packages/desktop/src/main/evidenceRenderer';
let host: BrowserWindow | null = null;
async function run() {
  const root = process.argv[2]!; const directory = resolve(root, process.argv[3]!); const output = resolve(root, process.argv[4]!);
  mkdirSync(output, { recursive: true }); app.setPath('userData', resolve(output, 'profile')); await app.whenReady();
  host = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const report = JSON.parse(readFileSync(resolve(directory, 'report.json'), 'utf8'));
  const snapshot = JSON.parse(readFileSync(resolve(directory, 'snapshot.json'), 'utf8')) as DocumentSnapshot;
  // Make this frozen local-only view deliberately taller than the screenshot ceiling.
  // The real corpus PDF and translations stay unchanged on disk.
  const node = snapshot.pageBlocks[2]?.[0];
  if (!node) throw new Error('Fixture page missing');
  snapshot.annotations.push({ id: 'long-evidence-test-note', nodeId: node.id, kind: 'note', color: 'yellow', side: 'source', span: null,
    quote: 'Long-page capture regression', note: '验证全页概览及局部高清截图。'.repeat(2000), createdAt: new Date().toISOString() });
  const data = new Uint8Array(readFileSync(report.file));
  const signal = AbortSignal.timeout(60000);
  const overview = await renderEvidence({ data, snapshot, request: { pageIndex: 2, mode: 'reading' } }, signal, resolve(output, 'evidence'));
  if (Math.max(overview.width, overview.height) > 8192 || overview.width * overview.height > 16000000
    || !overview.diagnostics.some(d => d.includes('overview reduced'))) throw new Error('Long overview did not adapt to screenshot limits');
  const c = overview.coordinates!;
  const css = [0, 0, 300, 400];
  const pixels = css.map((value, i) => value * c.pixelsPerPageUnit[i % 2]! + c.pageOriginInImage[i % 2]!);
  const region = pixels.map((value, i) => (value - c.pageOriginInImage[i % 2]!) / c.pixelsPerPageUnit[i % 2]!) as [number, number, number, number];
  const crop = await renderEvidence({ data, snapshot, request: { pageIndex: 2, mode: 'reading', region, scale: 2 } }, signal, resolve(output, 'evidence'));
  if (Math.abs(crop.coordinates!.pixelsPerPageUnit[0] - 2) > .01 || crop.width < 590 || crop.height < 790) throw new Error('Detailed crop coordinate mapping failed');
  const result = { passed: true, noCloudCalls: true, syntheticLongAnnotation: true, paper: report.name, page: 3, overview: { width: overview.width, height: overview.height,
    coordinates: overview.coordinates, diagnostics: overview.diagnostics }, crop: { width: crop.width, height: crop.height, region, coordinates: crop.coordinates } };
  writeFileSync(resolve(output, 'report.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
  host.destroy(); host = null; app.quit();
}
void run().catch(error => { console.error(String(error)); app.exit(1); });
