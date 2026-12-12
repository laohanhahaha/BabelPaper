import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportAnnotatedPdfBytes, pdfLoader } from '../src/index';
import { assetDirs, loadPdfjs } from '../src/pdf/source';

describe('PDF standard annotation write-back & encrypted PDF error classification', () => {
  it('writes standard ISO 32000-1 Highlight + Chinese UTF-16BE Popup Contents readable by pdf.js', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bp-pdf-annot-'));
    try {
      const fixturePdf = join(tmp, 'sample.pdf');
      const script = resolve(process.cwd(), '../../scripts/create-benchmark-pdf.mjs');
      const gen = spawnSync(process.execPath, [script, fixturePdf, '1'], { stdio: 'inherit' });
      expect(gen.status).toBe(0);

      const rawBytes = new Uint8Array(readFileSync(fixturePdf));
      const opened = await pdfLoader.load(rawBytes, 'sample.pdf');
      const state = (await import('../src/analysis')).createAnalysisState();
      const blocksList = await opened.analyzePage(0, state);
      await opened.close();

      const firstTextBlock = blocksList.find((b) => b.sourceText.trim().length > 10)!;
      expect(firstTextBlock).toBeTruthy();

      const blocksMap = Object.fromEntries(blocksList.map((b) => [b.id, b]));
      const { pdfBytes: exported, writtenCount } = await exportAnnotatedPdfBytes({
        pdfBytes: rawBytes,
        blocks: blocksMap,
        annotations: [
          {
            id: 'ann-1',
            kind: 'highlight',
            color: 'yellow',
            side: 'source',
            nodeId: firstTextBlock.id,
            span: [0, Math.min(24, firstTextBlock.sourceText.length)],
            quote: firstTextBlock.sourceText.slice(0, 24),
            note: '核心创新点：中文批注写回标准 PDF',
            createdAt: new Date().toISOString(),
          },
        ],
      });

      expect(writtenCount).toBe(1);
      expect(exported.byteLength).toBeGreaterThan(rawBytes.byteLength);

      // Re-open with standard pdf.js reader and inspect native /Annots
      const pdfjs = await loadPdfjs();
      const reloaded = await pdfjs.getDocument({
        data: exported.slice(),
        cMapPacked: true,
        verbosity: 0,
        ...assetDirs(),
      }).promise;
      try {
        const p1 = await reloaded.getPage(1);
        const pdfAnns = await p1.getAnnotations();
        const highlight = pdfAnns.find((a) => a.subtype === 'Highlight');
        expect(highlight).toBeTruthy();
        expect(highlight?.contentsObj?.str).toContain('核心创新点：中文批注写回标准 PDF');
      } finally {
        await reloaded.loadingTask.destroy();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
