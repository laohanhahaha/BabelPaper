/** Frozen read-only source/translation evidence export. Does not load the cloud driver. */
import { app, BrowserWindow } from 'electron';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { segmentsText, type DocumentSnapshot } from '@babelpaper/core';
import { renderEvidence } from '../packages/desktop/src/main/evidenceRenderer';
let host: BrowserWindow | undefined;
async function run() {
  const root = resolve(process.argv[2]!);
  const option = (name: string, fallback = '') => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]!; };
  if (!option('--batch') || !option('--output')) throw new Error('--batch and --output required');
  const batch = resolve(root, option('--batch')); const output = resolve(root, option('--output'));
  if (existsSync(resolve(output, 'manifest.json'))) throw new Error('Evidence output already exists');
  mkdirSync(output, { recursive: true });
  app.setPath('userData', resolve(output, 'renderer-profile')); await app.whenReady();
  host = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const ids = option('--ids').split(',').filter(Boolean);
  const papers = JSON.parse(readFileSync(resolve(batch, 'batch.json'), 'utf8')).papers.filter((paper: any) => !ids.length || ids.includes(paper.id));
  const pages = option('--pages', '1,2,5').split(',').map(Number).map(n => n - 1);
  if (!pages.every(n => Number.isInteger(n) && n >= 0)) throw new Error('Invalid page numbers');
  const modes = option('--modes', 'source,faithful,reading').split(',');
  if (!modes.every(mode => ['source', 'faithful', 'reading'].includes(mode))) throw new Error('Invalid modes');
  const manifest: any = { startedAt: new Date().toISOString(), batch, scope: 'Independent frozen rendering only, no cloud calls or quality certification', papers: [] };
  for (const paper of papers) {
    const directory = resolve(batch, paper.id); const report = JSON.parse(readFileSync(resolve(directory, 'report.json'), 'utf8'));
    const raw = readFileSync(resolve(directory, 'snapshot.json'));
    const snapshot: DocumentSnapshot = JSON.parse(raw.toString());
    const evidence = resolve(output, paper.id); mkdirSync(evidence, { recursive: true });
    writeFileSync(resolve(evidence, 'snapshot-used.json'), raw);
    const data = new Uint8Array(readFileSync(report.file));
    const entry: any = { id: paper.id, name: paper.name, snapshotHash: createHash('sha256').update(raw).digest('hex'),
      translationComplete: report.translationComplete === true, visualComplete: report.visualComplete === true, captures: [] };
    manifest.papers.push(entry);
    const text = pages.filter(page => snapshot.pages[page]).map(page => ({ page: page + 1,
      blocks: (snapshot.pageBlocks[page] ?? []).map(block => ({ id: block.id, kind: block.kind, bbox: block.bbox, captionOf: block.captionOf,
        source: block.sourceText, target: segmentsText(snapshot.translations[block.id]?.segments ?? []) })) }));
    writeFileSync(resolve(evidence, 'text.json'), JSON.stringify(text, null, 2));
    for (const pageIndex of pages.filter(page => snapshot.pages[page])) for (const mode of modes) {
      const image = await renderEvidence({ data, snapshot, request: { pageIndex, mode: mode as 'source' | 'faithful' | 'reading', scale: 1.5 } },
        AbortSignal.timeout(45000), evidence);
      const files = readdirSync(evidence).filter(name => name.endsWith(`-p${pageIndex}-${mode}.png`)).sort();
      entry.captures.push({ page: pageIndex + 1, mode, image: resolve(evidence, files.at(-1)!), width: image.width, height: image.height,
        diagnostics: image.diagnostics, layoutDiagnostics: image.layoutDiagnostics });
      writeFileSync(resolve(output, 'manifest.json'), JSON.stringify(manifest, null, 2));
      console.log(`${paper.id} p${pageIndex + 1} ${mode}: ${image.width}x${image.height}, ${image.layoutDiagnostics?.length ?? 0} geometry flags`);
    }
  }
  manifest.finishedAt = new Date().toISOString(); writeFileSync(resolve(output, 'manifest.json'), JSON.stringify(manifest, null, 2));
}
run().then(() => { host?.destroy(); app.quit(); }).catch(error => { console.error(String(error)); host?.destroy(); app.exit(1); });
