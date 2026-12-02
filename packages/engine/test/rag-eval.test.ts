import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SearchIndex,
  cleanRetrievalQuery,
  detectRepeatingPageHeaders,
  ensureEmbeddingsIndexed,
  extractInferredPageHeading,
  healPdfKerning,
  hybridSearch,
  l2Normalize,
  pdfLoader,
  type EmbeddingProvider,
} from '../src';
import { loadFinanceBenchDataset, loadMMLongBenchDataset } from '../../../benchmarks/rag-eval/adapters';
import { buildRealPdfWithOutlines } from '../../../benchmarks/rag-eval/generate-corpus';
import { aggregateMetrics, hitAtK, ndcgAtK, recallAtK, reciprocalRank } from '../../../benchmarks/rag-eval/metrics';

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bp-rageval-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('RAG Evaluation Framework & SearchIndex Compound Identifier Indexing', () => {
  it('computes exact IR metrics (Hit@K, Recall@K, MRR, NDCG@10, abstention rate)', () => {
    expect(hitAtK([4, 2, 7], [2, 9], 1)).toBe(0);
    expect(hitAtK([4, 2, 7], [2, 9], 5)).toBe(1);
    expect(recallAtK([4, 2, 7, 9], [2, 9], 3)).toBe(0.5);
    expect(recallAtK([4, 2, 7, 9], [2, 9], 5)).toBe(1);
    expect(reciprocalRank([4, 2, 7], [2, 9])).toBe(0.5);
    expect(ndcgAtK([2, 9, 5], [2, 9], 10)).toBeCloseTo(1.0, 6);
    expect(ndcgAtK([5, 2], [2], 10)).toBeCloseTo(1 / Math.log2(3), 5);

    const summary = aggregateMetrics([
      {
        questionId: 'q1',
        docId: 'd1',
        tier: 'short',
        category: 'exact_symbol',
        question: 'Q1',
        goldPages: [2],
        predictedPages: [2, 5],
        unanswerable: false,
        abstained: false,
        hitAt1: 1,
        hitAt5: 1,
        hitAt10: 1,
        recallAt1: 1,
        recallAt5: 1,
        recallAt10: 1,
        mrr: 1,
        ndcgAt10: 1,
        latencyMs: 1.2,
      },
      {
        questionId: 'q2',
        docId: 'd1',
        tier: 'short',
        category: 'unanswerable',
        question: 'Q2',
        goldPages: [],
        predictedPages: [],
        unanswerable: true,
        abstained: true,
        hitAt1: 0,
        hitAt5: 0,
        hitAt10: 0,
        recallAt1: 0,
        recallAt5: 0,
        recallAt10: 0,
        mrr: 0,
        ndcgAt10: 0,
        latencyMs: 2.5,
      },
    ]);
    expect(summary.answerableCount).toBe(1);
    expect(summary.unanswerableCount).toBe(1);
    expect(summary.hitAt1).toBe(1);
    expect(summary.unanswerableRejectRate).toBe(1);
    expect(summary.p95LatencyMs).toBe(2.5);
  });

  it('dual-indexes compound symbols (CAN1_CR1) in SearchIndex so BOTH atomic and split natural queries rank #1', () => {
    const idx = SearchIndex.open(':memory:');
    try {
      idx.indexPages([
        { pageIndex: 0, heading: 'CAN1 Overview', text: 'CAN1 peripheral operates with generic CR1 and SR registers.' },
        {
          pageIndex: 1,
          heading: 'CAN1 Registers',
          text: 'Register CAN1_CR1 (Address offset: 0x00, Base: 0x40006400, Reset value: 0x00010002).',
        },
        { pageIndex: 2, heading: 'ETH Registers', text: 'Register ETH_CR1 (Base: 0x40028000, Reset value: 0x00008000).' },
      ]);

      // Exact atomic symbol lookup
      expect(idx.lookupSymbol('CAN1_CR1')[0]?.pageIndex).toBe(1);
      // Split natural-language search ("CAN1 CR1 reset value") hits page 1 first!
      const hits = idx.search('CAN1 CR1 reset value', { mode: 'auto', maxResults: 3 });
      expect(hits[0]?.pageIndex).toBe(1);
      // Verbatim page content in pages_meta stays untouched (no appended shadow tokens)
      expect(idx.getPageContent(1)).toBe(
        'Register CAN1_CR1 (Address offset: 0x00, Base: 0x40006400, Reset value: 0x00010002).',
      );
    } finally {
      idx.close();
    }
  });

  it('generates real PDF 1.7 with native /Outlines readable by pdfLoader and parses public benchmark adapters', async () => {
    const dir = makeTmp();
    const pdfBuf = buildRealPdfWithOutlines(
      'Synthetic Outline Verification',
      [
        { header: 'Test', title: 'Chapter 1 Intro', paragraphs: ['Intro page with SPI1_CR1 reset 0x0000.'] },
        { header: 'Test', title: 'Chapter 2 Deep', paragraphs: ['Deep page with SPI2_CR1 reset 0x0002.'] },
      ],
      [
        { title: 'Chapter 1 Intro', pageIndex: 0 },
        { title: 'Chapter 2 Deep', pageIndex: 1 },
      ],
    );
    const opened = await pdfLoader.load(new Uint8Array(pdfBuf), 'test.pdf');
    try {
      expect(opened.pages).toHaveLength(2);
      expect(opened.nativeOutline?.map((o) => ({ t: o.title, p: o.pageIndex }))).toEqual([
        { t: 'Chapter 1 Intro', p: 0 },
        { t: 'Chapter 2 Deep', p: 1 },
      ]);
      const p2 = await opened.extractPageText!(1);
      expect(p2).toContain('SPI2_CR1');
    } finally {
      await opened.close();
    }

    // Adapter tests: FinanceBench & MMLongBench-Doc
    const pdfPath = join(dir, 'ACME_2023_10K.pdf');
    writeFileSync(pdfPath, pdfBuf);

    const fbPath = join(dir, 'fb.jsonl');
    writeFileSync(
      fbPath,
      JSON.stringify({
        financebench_id: 'fb-001',
        doc_name: 'ACME_2023_10K',
        question: 'What was FY2023 revenue?',
        answer: '$10.2B',
        evidence: [{ evidence_page_num: 1 }],
      }) + '\n',
      'utf8',
    );
    const fb = loadFinanceBenchDataset(fbPath, dir);
    expect(fb.documents).toHaveLength(1);
    expect(fb.questions[0]?.goldPages).toEqual([2]); // 0-based 1 -> 1-based 2

    const mmlbPath = join(dir, 'samples.json');
    writeFileSync(
      mmlbPath,
      JSON.stringify([
        {
          doc_id: 'ACME_2023_10K.pdf',
          question: 'Which table shows FY2023 margin?',
          answer: 'Table 2',
          evidence_pages: '[1, 2]',
          evidence_sources: "['Table']",
        },
        {
          doc_id: 'ACME_2023_10K.pdf',
          question: 'What is FY2035 revenue?',
          answer: 'Not answerable',
          evidence_pages: '[]',
        },
      ]),
      'utf8',
    );
    const mmlb = loadMMLongBenchDataset(mmlbPath, dir);
    expect(mmlb.questions).toHaveLength(2);
    expect(mmlb.questions[0]?.goldPages).toEqual([1, 2]);
    expect(mmlb.questions[0]?.category).toBe('multi_hop');
    expect(mmlb.questions[1]?.unanswerable).toBe(true);
    expect(mmlb.questions[1]?.goldPages).toEqual([]);
  });

  it('heals pdf.js kerning splits, strips repeating running headers, and cleans prompt boilerplate', () => {
    expect(healPdfKerning('Consolidated Statement of Cash Flow s')).toBe('Consolidated Statement of Cash Flows');

    const cleaned = cleanRetrievalQuery(
      'Assume that you are a public equities analyst. Answer the following question by primarily using information that is shown in the balance sheet: what is FY2018 net PP&E? Answer in USD billions. Round your answer to two decimal places.',
    );
    expect(cleaned).not.toMatch(/equities analyst/i);
    expect(cleaned).not.toMatch(/round your answer/i);
    expect(cleaned).toContain('2018');
    expect(cleaned).toContain('balance sheet');

    // Unsupervised running-header suppression across pages
    const pages = Array.from({ length: 6 }, (_, i) => ({
      text: `ACME Corp Annual Report | Page ${i + 1}\n${
        i === 3 ? 'Table of Contents Consolidated Statement of Cash Flow s\nOperating activities 1200' : 'Regular body prose discussing risk factors.'
      }`,
    }));
    const repeating = detectRepeatingPageHeaders(pages, 4);
    expect(repeating.size).toBeGreaterThan(0);
    expect(extractInferredPageHeading(pages[3]!.text, repeating)).toContain('Consolidated Statement of Cash Flows');
    expect(extractInferredPageHeading(pages[3]!.text, repeating)).not.toContain('ACME Corp Annual Report');
  });

  it('persists Float32 page embeddings in SQLite and fuses dense + lexical + heading + symbol channels via RRF', async () => {
    const dir = makeTmp();
    const dbPath = join(dir, 'hybrid.search.sqlite');

    // Deterministic 4-dim semantic mock provider:
    // dim 0: cash flow / 现金流, dim 1: balance sheet / 资产负债表,
    // dim 2: attention / 注意力, dim 3: hardware / 寄存器
    const encodeSemantic = (text: string): Float32Array => {
      const low = text.toLowerCase();
      const v = new Float32Array([
        /cash\s*flow|operating activities|现金流/.test(low) ? 1.0 : 0.05,
        /balance\s*sheet|total assets|资产负债表/.test(low) ? 1.0 : 0.05,
        /scaled dot-product|attention|注意力/.test(low) ? 1.0 : 0.05,
        /spi2_cr1|baud rate|寄存器/.test(low) ? 1.0 : 0.05,
      ]);
      return l2Normalize(v);
    };

    const mockProvider: EmbeddingProvider = {
      id: 'mock',
      model: 'mock-e5-4d',
      dims: 4,
      async embedQuery(text) {
        return encodeSemantic(text);
      },
      async embedPassages(texts) {
        return texts.map(encodeSemantic);
      },
    };

    const idx = SearchIndex.open(dbPath);
    try {
      idx.indexPages([
        { pageIndex: 0, text: 'ACME Corp | Page 1\nOverview and corporate strategy.' },
        { pageIndex: 1, text: 'ACME Corp | Page 2\nConsolidated Balance Sheet\nTotal assets 54000.' },
        { pageIndex: 2, text: 'ACME Corp | Page 3\nConsolidated Statement of Cash Flow s\nOperating activities 8200.' },
        { pageIndex: 3, text: 'ACME Corp | Page 4\n3.2 Scaled Dot-Product Attention\nQuery key value softmax.' },
        { pageIndex: 4, text: 'ACME Corp | Page 5\nRegister SPI2_CR1 configures baud rate prescaler BR[2:0].' },
        { pageIndex: 5, text: 'ACME Corp | Page 6\nAppendix and glossary.' },
      ]);

      const embedRes = await ensureEmbeddingsIndexed(idx, mockProvider, { batchChunks: 4 });
      expect(embedRes.newlyEmbeddedPages).toBe(6);
      expect(idx.embeddedPageCount('mock-e5-4d')).toBe(6);

      // Re-indexing lexical pages must preserve cached page_embeddings
      idx.indexPages([{ pageIndex: 2, text: 'ACME Corp | Page 3\nConsolidated Statement of Cash Flow s\nOperating activities 8200.' }]);
      expect(idx.embeddedPageCount('mock-e5-4d')).toBe(6);

      // 1. Cross-lingual Chinese query ("现金流") with zero English overlap hits page 2 via dense-vector RRF!
      const cjkRes = await hybridSearch(idx, '公司经营活动产生的现金流在哪一页？', {
        embeddingProvider: mockProvider,
        maxResults: 5,
      });
      expect(cjkRes.usedVector).toBe(true);
      expect(cjkRes.abstained).toBe(false);
      expect(cjkRes.hits[0]?.pageIndex).toBe(2);

      // 2. Exact hardware symbol query hits page 4 via symbol-index + lexical + dense RRF
      const symRes = await hybridSearch(idx, 'What does SPI2_CR1 configure?', {
        embeddingProvider: mockProvider,
        maxResults: 5,
      });
      expect(symRes.hits[0]?.pageIndex).toBe(4);

      // 3. Non-existent explicit technical symbol abstains cleanly instead of hallucinating dense hits
      const abstainRes = await hybridSearch(idx, 'What is the reset value of SPI9_CR1?', {
        embeddingProvider: mockProvider,
        maxResults: 5,
      });
      expect(abstainRes.abstained).toBe(true);
      expect(abstainRes.hits).toHaveLength(0);
    } finally {
      idx.close();
    }
  });
});
