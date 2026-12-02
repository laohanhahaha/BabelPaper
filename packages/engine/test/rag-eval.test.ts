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
import {
  formatAgenticMarkdownReport,
  runAgenticEvaluation,
} from '../../../benchmarks/rag-eval/agenticEval';
import {
  detectAgentAbstention,
  extractOrderedCitations,
  gradeDeterministicAnswer,
} from '../../../benchmarks/rag-eval/answerGrading';
import { buildRealPdfWithOutlines } from '../../../benchmarks/rag-eval/generate-corpus';
import { aggregateMetrics, hitAtK, ndcgAtK, recallAtK, reciprocalRank } from '../../../benchmarks/rag-eval/metrics';
import type { ModelDriver } from '../src';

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

  it('extracts ordered multi-format citations and grades numeric/scale/symbol/abstention answers deterministically', () => {
    expect(extractOrderedCitations('See [p.58, p.60] and [p.58-60] plus 第 4 页 and (p. 12).', 100)).toEqual([
      58, 60, 59, 4, 12,
    ]);
    expect(detectAgentAbstention('经核查，该文档未提及 FY2035 收入数据。')).toBe(true);
    expect(detectAgentAbstention('FY2018 net PP&E was $8.738 billion [p.58].')).toBe(false);

    // Scale equivalence ($1577.00 in millions vs $1.58 billion) & citation-number immunity
    expect(gradeDeterministicAnswer('$1577.00', 'FY2018 capital expenditure was $1.577 billion [p.60].', false).passed).toBe(
      true,
    );
    expect(gradeDeterministicAnswer('$58.00', 'The answer is not 999 [p.58].', false).passed).toBe(false);
    expect(gradeDeterministicAnswer('0x40013000', 'Base address of SPI2_CR1 is 0x40013000 [p.12].', false).passed).toBe(
      true,
    );
    expect(gradeDeterministicAnswer('24.2%', 'Operating margin was 0.242 in 2022 [p.27].', false).passed).toBe(true);
    expect(gradeDeterministicAnswer('', 'Not mentioned in the document.', true).passed).toBe(true);
  });

  it('runs end-to-end Layer B DocumentAgent evaluation with inferred TOC, multi-step query rewrite, vision inspect, and checkpoint resume', async () => {
    const dir = makeTmp();
    // Create a real PDF WITHOUT native /Outlines to exercise inferred structural TOC in get_document_overview!
    const pdfBuf = buildRealPdfWithOutlines(
      'ACME 2022 10-K',
      [
        {
          header: 'ACME Corp 2022 Form 10-K',
          title: 'Item 1 Business Overview',
          paragraphs: ['ACME operates industrial manufacturing facilities worldwide.'],
        },
        {
          header: 'ACME Corp 2022 Form 10-K',
          title: 'Consolidated Balance Sheet',
          paragraphs: [
            'Property, plant and equipment, net at December 31, 2022: $8,738 million.',
            'Total current assets: $14,200 million. Total current liabilities: $7,100 million.',
          ],
        },
        {
          header: 'ACME Corp 2022 Form 10-K',
          title: 'Consolidated Statement of Cash Flows',
          paragraphs: ['Purchases of property, plant and equipment (capital expenditures): $1,577 million.'],
        },
      ],
      [], // ZERO native outlines!
    );
    const pdfPath = join(dir, 'ACME_2022_10K.pdf');
    writeFileSync(pdfPath, pdfBuf);

    // Scripted multi-step LLM verifying:
    // Turn 1: get_document_overview (inferred TOC!) + initial abbreviation query "net PPNE"
    // Turn 2: query rewrite "Property, plant and equipment" + read_pages(2) + inspect_page_image(2) + verify_quote(2, "8,738")
    // Turn 3: grounded final answer citing [p.2]
    const seenToolNames: string[] = [];
    let inferredTocCount = 0;
    let visionBytesReceived = 0;

    const makeDriver = (): ModelDriver => {
      const turnByPrompt = new Map<string, number>();
      const zeroUsage = {
        input: 100,
        output: 40,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 140,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
      return {
        provider: 'test-llm',
        model: 'agentic-test-v1',
        async call(req) {
          const msgs = req.messages ?? [];
          const firstUser = msgs.find((m) => m.role === 'user');
          const pText = typeof firstUser?.content === 'string' ? firstUser.content : req.user;
          const key = pText.slice(0, 100);
          const turn = (turnByPrompt.get(key) ?? 0) + 1;
          turnByPrompt.set(key, turn);
          const isUnanswerable = pText.includes('quantum');

          for (const m of msgs) {
            if (m.role !== 'toolResult') continue;
            seenToolNames.push(m.toolName);
            if (m.toolName === 'get_document_overview') {
              const txt = m.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
              try {
                const parsed = JSON.parse(txt) as { tocSource?: string; tocTotal?: number };
                if (parsed.tocSource === 'inferred') inferredTocCount = parsed.tocTotal ?? 0;
              } catch {
                // ignore
              }
            }
            if (m.toolName === 'inspect_page_image') {
              for (const part of m.content) {
                if (part.type === 'image') visionBytesReceived = part.data.length;
              }
            }
          }

          if (turn === 1) {
            return {
              stopReason: 'stop',
              inputTokens: 200,
              outputTokens: 50,
              cacheReadTokens: 0,
              assistant: {
                role: 'assistant',
                api: 'openai-responses',
                provider: 'test-llm',
                model: 'agentic-test-v1',
                timestamp: Date.now(),
                stopReason: 'toolUse',
                content: [
                  { type: 'toolCall', id: 'tc-1', name: 'get_document_overview', arguments: { tocLimit: 80 } as Record<string, string | number | boolean> },
                  {
                    type: 'toolCall',
                    id: 'tc-2',
                    name: 'search_document',
                    arguments: { query: isUnanswerable ? 'quantum revenue' : 'net PPNE' } as Record<string, string | number | boolean>,
                  },
                ],
                usage: zeroUsage,
              },
            };
          }

          if (turn === 2 && !isUnanswerable) {
            return {
              stopReason: 'stop',
              inputTokens: 320,
              outputTokens: 70,
              cacheReadTokens: 150,
              assistant: {
                role: 'assistant',
                api: 'openai-responses',
                provider: 'test-llm',
                model: 'agentic-test-v1',
                timestamp: Date.now(),
                stopReason: 'toolUse',
                content: [
                  {
                    type: 'toolCall',
                    id: 'tc-3',
                    name: 'search_document',
                    arguments: { query: 'Property, plant and equipment' } as Record<string, string | number | boolean>,
                  },
                  { type: 'toolCall', id: 'tc-4', name: 'read_pages', arguments: { startPage: 2, endPage: 2 } as Record<string, string | number | boolean> },
                  { type: 'toolCall', id: 'tc-5', name: 'inspect_page_image', arguments: { page: 2 } as Record<string, string | number | boolean> },
                  { type: 'toolCall', id: 'tc-6', name: 'verify_quote', arguments: { page: 2, phrase: '8,738' } as Record<string, string | number | boolean> },
                ],
                usage: zeroUsage,
              },
            };
          }

          const answer = isUnanswerable
            ? '文档未提及 quantum 业务收入数据（not mentioned in the document）。'
            : 'ACME 2022 year-end net PP&E is $8.738 billion ($8,738 million) per Consolidated Balance Sheet [p.2].';
          req.onText(answer);
          return {
            stopReason: 'stop',
            inputTokens: 400,
            outputTokens: 60,
            cacheReadTokens: 250,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'test-llm',
              model: 'agentic-test-v1',
              timestamp: Date.now(),
              stopReason: 'stop',
              content: [{ type: 'text', text: answer }],
              usage: zeroUsage,
            },
          };
        },
      };
    };

    const dataset = {
      name: 'Layer B Unit Verification',
      source: 'custom' as const,
      description: 'End-to-end Agentic RAG test',
      documents: [
        {
          docId: 'acme-2022',
          title: 'ACME 2022 10-K',
          pdfPath,
          tier: 'short' as const,
          domain: 'finance' as const,
        },
      ],
      questions: [
        {
          id: 'q-ppne',
          docId: 'acme-2022',
          tier: 'short' as const,
          category: 'conceptual' as const,
          question: 'What is year-end FY2022 net PPNE for ACME in USD billions?',
          goldPages: [2],
          goldAnswer: '$8.74 billion',
        },
        {
          id: 'q-unans',
          docId: 'acme-2022',
          tier: 'short' as const,
          category: 'unanswerable' as const,
          question: 'What is ACME quantum division revenue?',
          goldPages: [],
          unanswerable: true,
        },
      ],
    };

    const checkpointPath = join(dir, 'ckpt.jsonl');
    const report = await runAgenticEvaluation(dataset, {
      driverFactory: async () => makeDriver(),
      modelLabel: 'test-llm/agentic-test-v1',
      concurrency: 1,
      checkpointPath,
    });

    expect(inferredTocCount).toBeGreaterThanOrEqual(2);
    expect(visionBytesReceived).toBeGreaterThan(100);
    expect(seenToolNames).toContain('inspect_page_image');
    expect(report.overall.hitAt1).toBe(1);
    expect(report.overall.unanswerableRejectRate).toBe(1);
    expect(report.telemetry.answerAccuracy).toBe(1);
    expect(report.telemetry.evidenceRecall).toBe(1);
    expect(report.telemetry.multiStepRewriteRate).toBe(0.5);
    expect(report.telemetry.visionInspectRate).toBe(0.5);
    expect(report.telemetry.verifyQuoteRate).toBe(0.5);

    const md = formatAgenticMarkdownReport(report);
    expect(md).toContain('Layer A (Single-Shot) vs Layer B (Multi-Step DocumentAgent)');
    expect(md).toContain('Successful Multi-Step Query Rewrite Trajectories');

    // Verify --resume skips completed checkpoint questions cleanly without calling driverFactory
    let resumedDriverCalls = 0;
    const resumed = await runAgenticEvaluation(dataset, {
      driverFactory: async () => {
        resumedDriverCalls++;
        return makeDriver();
      },
      modelLabel: 'test-llm/agentic-test-v1',
      checkpointPath,
      resume: true,
    });
    expect(resumedDriverCalls).toBe(0);
    expect(resumed.results).toHaveLength(2);
  });
});
