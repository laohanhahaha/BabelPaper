import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { extractPage } from './extract';
import { analyzePage, createAnalysisState } from './analyze';

function nativePdf() {
  const content = 'BT /F1 10 Tf 0 1 -1 0 50 40 Tm (Horizontal after page rotation.) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [4 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /Rotate 90 /MediaBox [0 0 200 300] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`];
  let pdf = '%PDF-1.7\n'; const offsets = [0];
  objects.forEach((o, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const start = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

function clippedSlidePdf() {
  // Draws a figure clipped to [50, 500, 350, 700] in PDF coordinates (page top [50, 100, 350, 300]),
  // while an oversized white background rectangle and clip path span [-40, 300, 680, 760].
  const content = [
    'q',
    '50 500 300 200 re W n', // clip rect: page y [100, 300], x [50, 350]
    '1 1 1 rg -40 300 720 460 re f', // white slide background extending outside clip
    '0.2 0.4 0.8 rg 60 520 260 160 re f', // actual visible blue box inside clip
    '0.2 0.4 0.8 rg 60 350 260 100 re f', // colored box completely outside clip
    'Q',
  ].join('\n');
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`];
  let pdf = '%PDF-1.7\n'; const offsets = [0];
  objects.forEach((o, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const start = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

describe('native PDF geometry', () => {
  it('clips graphics to active clip paths and ignores unpainted clip paths and white slide backgrounds', async () => {
    const pdf = await pdfjs.getDocument({ data: clippedSlidePdf(), verbosity: 0, useSystemFonts: true }).promise;
    try {
      const page = await extractPage(pdfjs, await pdf.getPage(1));
      expect(page.graphics).toHaveLength(1);
      const [x0, y0, x1, y1] = page.graphics[0]!.bbox;
      expect(x0).toBeCloseTo(60, 1);
      expect(y0).toBeCloseTo(120, 1);
      expect(x1).toBeCloseTo(320, 1);
      expect(y1).toBeCloseTo(280, 1);
    } finally { await pdf.loadingTask.destroy(); }
  });
  it('recognizes text that becomes horizontal after page rotation', async () => {
    const pdf = await pdfjs.getDocument({ data: nativePdf(), verbosity: 0, useSystemFonts: true }).promise;
    try {
      const page = await extractPage(pdfjs, await pdf.getPage(1));
      expect(page.runs).toHaveLength(1);
      expect(page.runs[0]!.x0).toBeCloseTo(40);
      expect(page.runs[0]!.baseline).toBeCloseTo(50);
      expect(page.runs[0]!.x1).toBeGreaterThan(40);
      expect(page.width).toBe(300);
      const blocks = analyzePage(page, createAnalysisState());
      expect(blocks[0]!.sourceText).toBe('Horizontal after page rotation.');
    } finally { await pdf.loadingTask.destroy(); }
  });
  it('keeps character boundaries consistent with UTF-16 annotation offsets', () => {
    const blocks = analyzePage({ index: 0, width: 600, height: 800, graphics: [],
      runs: [{ str: 'Text 🧪 symbol.', x0: 40, x1: 160, baseline: 80, size: 10, font: 'regular' }] }, createAnalysisState());
    const line = blocks[0]!.lines[0]!;
    expect(line.charX).toHaveLength(line.text.length + 1);
    expect(blocks[0]!.sourceText.slice(line.offset, line.offset + line.text.length)).toBe(line.text);
  });
});
