import { describe, expect, it } from 'vitest';
import type { Block, DocumentSnapshot } from '@babelpaper/core';
import { inspectCoverage, suspiciousPreservedText } from './coverage';
import { patchStructure } from './structurePatch';
const block = (kind: Block['kind'], sourceText: string): Block => ({ id: 'n', pageIndex: 0, order: 0, kind, sourceText, bbox: [0, 0, 100, 20], fontSize: 10, lines: [] });

describe('coverage and metadata boundaries', () => {
  it('flags an inline abstract but preserves legitimate author, reference and equation text', () => {
    expect(suspiciousPreservedText(block('authors', 'Abstract. We present a model.'))).toBe(true);
    expect(suspiciousPreservedText(block('authors', 'Alice Smith, Bob Chen, Department of Computer Science'))).toBe(false);
    expect(suspiciousPreservedText(block('reference', 'Abstract. A paper title.'))).toBe(false);
    expect(suspiciousPreservedText(block('equation', 'Abstract.'))).toBe(false);
  });
  it('checks target language only for supported language pairs and substantial prose', () => {
    const prose = 'This method restores images using a neural network and improves reconstruction quality across different datasets.';
    const b = block('paragraph', prose);
    const s: DocumentSnapshot = { seq: 0, doc: { docId: 'd', title: 'coverage', pageCount: 1, sourceLang: 'en', targetLang: 'zh-CN' },
      pages: [{ index: 0, width: 100, height: 100 }], pageBlocks: [[b]], analyzed: true, outline: [], references: [], annotations: [], glossary: [],
      targetLayouts: [], pageQualities: [null], usage: { inputTokens: 0, outputTokens: 0 },
      translations: { n: { state: 'committed', segments: [{ index: 0, inlines: [{ type: 'text', text: prose }] }] } } };
    expect(inspectCoverage(s, new Map(), new Set([0]))).toHaveLength(1);
    s.doc.targetLang = 'en'; expect(inspectCoverage(s, new Map(), new Set([0]))).toHaveLength(0);
    s.doc.targetLang = 'zh-CN'; b.sourceText = 'NAFNet'; expect(inspectCoverage(s, new Map(), new Set([0]))).toHaveLength(0);
  });
  it('requires caption links to point to an existing visual on the same page and forbids editing protected regions', () => {
    const b = block('paragraph', 'Caption.'); const figure = { ...block('figure', ''), id: 'f' };
    const blocks = new Map([[b.id, b], [figure.id, figure]]);
    expect(patchStructure([{ nodeId: 'n', kind: 'caption', captionOf: 'f' }], blocks, new Set(['n']))[0]).toMatchObject({ kind: 'caption', captionOf: 'f', sourceText: b.sourceText, bbox: b.bbox });
    figure.pageIndex = 1;
    expect(() => patchStructure([{ nodeId: 'n', kind: 'caption', captionOf: 'f' }], blocks, new Set(['n']))).toThrow('同页');
    expect(() => patchStructure([{ nodeId: 'f', kind: 'paragraph' }], blocks, new Set(['f']))).toThrow('图表公式');
  });
});
