/**
 * Dumps rule-based analysis for a PDF: `npx vitest run analyze.debug -- <pdf> [page]`
 * is awkward, so this reads BABEL_PDF / BABEL_PAGE instead and is skipped by default.
 */
import { readFileSync } from 'node:fs';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, it } from 'vitest';
import { analyzePage, createAnalysisState } from './analyze';
import { extractPage } from './extract';

const pdf = process.env.BABEL_PDF;

describe.skipIf(!pdf)('analysis dump', () => {
  it('prints blocks', async () => {
    const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(pdf!)), verbosity: 0 }).promise;
    const only = process.env.BABEL_PAGE ? Number(process.env.BABEL_PAGE) : null;
    const state = createAnalysisState();
    for (let n = 1; n <= doc.numPages; n++) {
      const blocks = analyzePage(await extractPage(pdfjs, await doc.getPage(n)), state);
      if (only !== null && only !== n) continue;
      console.log(`\n===== page ${n}`);
      for (const b of blocks) {
        const box = b.bbox.map((v) => v.toFixed(0)).join(',');
        const extra = [b.label, b.level && `L${b.level}`, b.captionOf && `of ${b.captionOf}`].filter(Boolean).join(' ');
        console.log(`${b.id.padEnd(8)} ${b.kind.padEnd(9)} [${box}] ${extra} | ${b.sourceText.slice(0, 70)}`);
      }
    }
    console.log('\nreferences:', state.references.length, state.references.slice(0, 3).map((r) => r.key));
  });
});
