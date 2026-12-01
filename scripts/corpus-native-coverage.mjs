/** Read-only PDF text-layer check for caption prose swallowed by a protected raster region. */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = resolve(process.argv[2] ?? '');
const require = createRequire(resolve(root, 'packages/engine/package.json'));
const pdfRoot = dirname(require.resolve('pdfjs-dist/package.json'));
const pdfjs = await import(pathToFileURL(resolve(pdfRoot, 'legacy/build/pdf.mjs')).href);
globalThis.pdfjsWorker = await import(pathToFileURL(resolve(pdfRoot, 'legacy/build/pdf.worker.mjs')).href);
const batch = JSON.parse(readFileSync(resolve(directory, 'batch.json'), 'utf8'));
const report = { checkedAt: new Date().toISOString(), scope: 'Raw PDF text under protected images. Flags require visual inspection; this does not certify translation.', papers: [] };
for (const paper of batch.papers) {
  const summary = JSON.parse(readFileSync(paper.report, 'utf8'));
  const snapshot = JSON.parse(readFileSync(resolve(directory, paper.id, 'snapshot.json'), 'utf8'));
  const loading = pdfjs.getDocument({ data: new Uint8Array(readFileSync(summary.file)), verbosity: 0 });
  const pdf = await loading.promise;
  const flags = [];
  try {
    for (let index = 0; index < pdf.numPages; index++) {
      const page = await pdf.getPage(index + 1); const viewport = page.getViewport({ scale: 1 });
      const items = (await page.getTextContent()).items.filter(item => 'str' in item && item.str.trim()).map(item => {
        const point = [item.transform[4], item.transform[5]]; pdfjs.Util.applyTransform(point, viewport.transform); const [x, y] = point;
        return { text: item.str, x, y, width: item.width, height: item.height };
      });
      for (const block of snapshot.pageBlocks[index] ?? []) {
        if (!['figure', 'table'].includes(block.kind)) continue;
        const [left, top, right, bottom] = block.bbox;
        const inside = items.filter(item => item.x >= left - 2 && item.x <= right + 2 && item.y >= top && item.y <= bottom);
        const lines = [];
        for (const item of inside.sort((a, b) => a.y - b.y || a.x - b.x)) {
          let line = lines.find(line => Math.abs(line.y - item.y) < 2);
          if (!line) { line = { y: item.y, items: [] }; lines.push(line); }
          line.items.push(item);
        }
        for (const line of lines) {
          const text = line.items.sort((a, b) => a.x - b.x).map(item => item.text).join(' ').replace(/\s+/g, ' ');
          if (/\b(?:Figure|Fig\.|Table)\s*\d+[.:]/i.test(text)) flags.push({ page: index + 1, nodeId: block.id,
            code: 'caption-inside-protected-image', line: text, sourceRect: block.bbox,
            independentlyVerified: false, reason: 'Caption prose remains rasterized with the original image; ordinary text translation does not replace it.' });
        }
      }
      page.cleanup();
    }
  } finally { await loading.destroy(); }
  report.papers.push({ id: paper.id, name: paper.name, flags });
}
const path = resolve(directory, 'independent-native-coverage.json'); writeFileSync(path, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ papers: report.papers.length, flags: report.papers.reduce((n, paper) => n + paper.flags.length, 0), report: path }));
