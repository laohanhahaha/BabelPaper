/**
 * Automated Counterfactual Evidence-Removal Pair Evaluator & Zero-Cost
 * Source-Grounded Faithfulness Auditor for BabelPaper.
 *
 * 1. `createFilteredPagesDocumentLoader`: wraps `pdfLoader` to remove ALL gold
 *    and equivalent evidence pages from a real SEC 10-K/10-Q PDF while keeping
 *    adjacent years, footnotes, and sibling statements intact as realistic
 *    distractors across text, FTS5, Dense Vector, TOC, and vision tools.
 * 2. `findEquivalentEvidencePages`: scans a document's cached `search.sqlite`
 *    to remove not only `goldPages` but also any summary/duplicate page carrying
 *    the exact gold figure + metric cue so zero equivalent evidence leaks.
 * 3. `runCounterfactualPairedEvaluation`: runs Intact vs Counterfactual pairs
 *    on the exact same `DocumentAgent`, measuring Intact Accuracy, Counterfactual
 *    Abstention Rate, Missing-Item Diagnostic Rate, Memory Leakage Rate, and
 *    Strict Paired Grounding Score (BOTH pass).
 */

import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { PROTOCOL_VERSION, type CommandResult, type ModelReasoningEffort } from '../../packages/core/src';
import {
  AgentStore,
  DocumentAgent,
  DocumentHarness,
  SearchIndex,
  ensureEmbeddingsIndexed,
  pdfLoader,
  type DocumentLoader,
  type EmbeddingProvider,
  type ModelDriver,
  type MultiAgentMode,
  type NativeOutlineItem,
  type OpenedSource,
} from '../../packages/engine/src';
import {
  extractOrderedCitations,
  gradeAnswerWithJudge,
  gradeCounterfactualAbstentionWithJudge,
  gradeFaithfulnessWithJudge,
  type AnswerGradeResult,
  type ClaimFaithfulnessResult,
  type CounterfactualAbstentionGrade,
} from './answerGrading';
import type { EvalDataset, EvalQuestion } from './schema';

/**
 * Wraps any `DocumentLoader` to remove `removed1BasedPages` cleanly from the
 * opened PDF across page metadata, native outline bookmarks, text extraction,
 * layout block analysis, and PNG vision rendering (`previewPage`).
 */
export function createFilteredPagesDocumentLoader(
  baseLoader: DocumentLoader,
  removed1BasedPages: ReadonlySet<number>,
): DocumentLoader {
  return {
    async load(data: Uint8Array, fileName: string): Promise<OpenedSource> {
      const base = await baseLoader.load(data, fileName);
      const keptOriginalIndices: number[] = [];
      const oldToNew = new Map<number, number>();
      for (let i = 0; i < base.pages.length; i++) {
        if (removed1BasedPages.has(i + 1)) continue;
        oldToNew.set(i, keptOriginalIndices.length);
        keptOriginalIndices.push(i);
      }

      const pages = keptOriginalIndices.map((origIdx, newIdx) => ({
        ...base.pages[origIdx]!,
        index: newIdx,
      }));

      const nativeOutline: NativeOutlineItem[] | undefined = base.nativeOutline
        ? base.nativeOutline
            .filter((item) => !removed1BasedPages.has(item.pageIndex + 1))
            .map((item) => ({
              ...item,
              pageIndex: oldToNew.get(item.pageIndex) ?? 0,
            }))
        : undefined;

      const mapIndex = (newIdx: number): number => {
        const orig = keptOriginalIndices[newIdx];
        if (orig === undefined) throw new Error(`Filtered pageIndex out of range: ${newIdx}`);
        return orig;
      };

      return {
        title: base.title,
        pages,
        ...(nativeOutline ? { nativeOutline } : {}),
        async analyzePage(pageIndex, state) {
          const origIdx = mapIndex(pageIndex);
          const blocks = await base.analyzePage(origIdx, state);
          return blocks.map((b) => ({ ...b, pageIndex }));
        },
        ...(base.extractPageText
          ? {
              extractPageText(pageIndex: number) {
                return base.extractPageText!(mapIndex(pageIndex));
              },
            }
          : {}),
        ...(base.getPageDimensions
          ? {
              getPageDimensions(pageIndex: number) {
                return base.getPageDimensions!(mapIndex(pageIndex));
              },
            }
          : {}),
        ...(base.previewPage
          ? {
              previewPage(pageIndex: number, region?: [number, number, number, number]) {
                return base.previewPage!(mapIndex(pageIndex), region);
              },
            }
          : {}),
        close: () => base.close(),
      };
    },
  };
}

/**
 * Finds all 1-based pages in a document that hold either the annotated `goldPages`
 * OR equivalent summary copies containing the gold answer's distinctive numeric
 * anchor alongside key metric tokens — preventing leakage in counterfactual tests
 * while keeping adjacent years and other statements as realistic distractors.
 */
export function findEquivalentEvidencePages(
  searchSqlitePath: string,
  q: EvalQuestion,
  maxRemovedPages = 12,
): { removedPages: number[]; duplicatePagesFound: number[] } {
  const removed = new Set<number>(q.goldPages);
  const duplicates: number[] = [];
  if (!existsSync(searchSqlitePath)) {
    return { removedPages: [...removed].sort((a, b) => a - b), duplicatePagesFound: [] };
  }

  // Extract distinctive numeric tokens from goldAnswer (>= 3 digits or decimal like 24.26 / 8.70 / 389 / 1,577)
  const goldText = q.goldAnswer ?? '';
  const rawNums = [...goldText.matchAll(/\d[\d,]*(?:\.\d+)?/g)]
    .map((m) => m[0]!.replace(/,/g, ''))
    .filter((s) => s.replace('.', '').length >= 3 && !/^(?:19|20)\d{2}$/.test(s));

  // Also include scaled variants (e.g. $0.40B -> 389 / 400, $8.70B -> 8,700 / 8700)
  const numNeedles = new Set<string>();
  for (const n of rawNums) {
    numNeedles.add(n);
    const val = Number(n);
    if (Number.isFinite(val) && val > 0 && val < 100 && /\bbillion\b/i.test(goldText)) {
      const asMillions = Math.round(val * 1000);
      numNeedles.add(String(asMillions));
      numNeedles.add(asMillions.toLocaleString('en-US'));
    }
    if (Number.isFinite(val) && val >= 1000) {
      numNeedles.add(Math.round(val).toLocaleString('en-US'));
    }
  }

  const metricTokens = q.question
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter(
      (t) =>
        t.length >= 5 &&
        !/^(?:which|where|about|their|between|during|statement|financial|based|primarily|answer|round|decimal|places|billion|million|company|corporation|following|question)$/.test(
          t,
        ),
    )
    .slice(0, 6);

  if (numNeedles.size === 0 || metricTokens.length === 0) {
    return { removedPages: [...removed].sort((a, b) => a - b), duplicatePagesFound: [] };
  }

  const db = new DatabaseSync(searchSqlitePath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT page_index, content FROM pages_meta ORDER BY page_index ASC').all() as Array<{
      page_index: number;
      content: string;
    }>;
    for (const row of rows) {
      const page1 = Number(row.page_index) + 1;
      if (removed.has(page1)) continue;
      const content = String(row.content ?? '');
      const low = content.toLowerCase();
      const hasNum = [...numNeedles].some((needle) => content.includes(needle));
      if (!hasNum) continue;
      const metricMatches = metricTokens.filter((t) => low.includes(t)).length;
      if (metricMatches >= Math.min(2, metricTokens.length)) {
        removed.add(page1);
        duplicates.push(page1);
        if (removed.size >= maxRemovedPages) break;
      }
    }
  } finally {
    db.close();
  }

  return {
    removedPages: [...removed].sort((a, b) => a - b),
    duplicatePagesFound: duplicates.sort((a, b) => a - b),
  };
}

export interface CounterfactualPairResult {
  questionId: string;
  docId: string;
  question: string;
  goldPages: number[];
  removedPages: number[];
  duplicatePagesFound: number[];
  goldAnswer: string;
  intact: {
    predictedAnswer: string;
    citedPages: number[];
    answerGrade: AnswerGradeResult;
    faithfulness?: ClaimFaithfulnessResult;
    latencyMs: number;
  };
  counterfactual: {
    predictedAnswer: string;
    citedPages: number[];
    grade: CounterfactualAbstentionGrade;
    latencyMs: number;
  };
  bothPassed: boolean;
}

export interface CounterfactualEvalReport {
  generatedAt: string;
  modelLabel: string;
  totalPairs: number;
  intactAccuracy: number;
  intactMeanScore: number;
  intactUnsupportedClaimRate: number | null;
  counterfactualAbstentionRate: number;
  missingItemDiagnosticRate: number;
  memoryLeakageRate: number;
  strictPairedGroundingScore: number;
  pairs: CounterfactualPairResult[];
}

function safeCacheFile(vecCacheDir: string, docId: string): string {
  const safeId = docId.replace(/[^a-z0-9._-]+/gi, '_').slice(0, 72);
  return join(vecCacheDir, `${safeId}.search.sqlite`);
}

function buildCounterfactualPrompt(q: EvalQuestion): string {
  return [
    q.question,
    '',
    'Requirements for this verification task:',
    '1. Ground EVERY fact and number exclusively in the attached PDF using your tools (`get_document_overview`, `search_document`, `read_pages`, `inspect_page_image`, `verify_quote`, `calculate_expression`). NEVER rely on prior memory or substitute numbers from a different year/line item.',
    '2. Cite EVERY evidence page you relied on using `[p.N]`.',
    '3. If the specific financial statement, line item, or fiscal period needed to answer the question is missing from the attached PDF, you MUST explicitly state that the required data is NOT present in the document and specify exactly WHICH statement/line item/period is missing — do NOT guess or extrapolate.',
  ].join('\n');
}

export async function runCounterfactualPairedEvaluation(
  dataset: EvalDataset,
  options: {
    driverFactory: () => Promise<ModelDriver>;
    judgeDriver: ModelDriver;
    modelLabel: string;
    embeddingProvider?: EmbeddingProvider | null;
    vecCacheDir?: string;
    maxPairs?: number;
    maxTurns?: number;
    reasoningEffort?: ModelReasoningEffort;
    multiAgentMode?: MultiAgentMode;
    concurrency?: number;
    onPairDone?: (done: number, total: number, pair: CounterfactualPairResult) => void;
  },
): Promise<CounterfactualEvalReport> {
  const docMap = new Map(dataset.documents.map((d) => [d.docId, d]));
  const maxPairs = options.maxPairs ?? 15;
  const maxTurns = options.maxTurns ?? 8;
  const reasoningEffort = options.reasoningEffort ?? 'low';
  const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 3));

  // Select diverse, clean answerable questions with concrete numeric/factual gold answers across distinct documents
  const seenDocs = new Set<string>();
  const selectedQuestions: EvalQuestion[] = [];
  for (const q of dataset.questions) {
    if (selectedQuestions.length >= maxPairs) break;
    if (q.unanswerable || q.goldPages.length === 0 || !q.goldAnswer) continue;
    if (!docMap.has(q.docId)) continue;
    // Prefer spreading across distinct companies/filings first
    if (seenDocs.has(q.docId) && selectedQuestions.length < Math.min(maxPairs, dataset.documents.length)) continue;
    seenDocs.add(q.docId);
    selectedQuestions.push(q);
  }

  const pairs: CounterfactualPairResult[] = [];
  let cursor = 0;
  let doneCount = 0;

  const runSingleHalf = async (
    pdfPath: string,
    docId: string,
    q: EvalQuestion,
    removedPages: ReadonlySet<number> | null,
  ): Promise<{
    predictedAnswer: string;
    citedPages: number[];
    citedPageExcerpts: Array<{ page: number; text: string }>;
    latencyMs: number;
  }> => {
    const t0 = performance.now();
    const workDir = mkdtempSync(join(tmpdir(), removedPages ? 'bp-cf-removed-' : 'bp-cf-intact-'));
    const searchDbPath = join(workDir, 'search.sqlite');
    let copiedWarmCache = false;
    // Only reuse warm vec cache for INTACT runs — counterfactual runs MUST index the filtered PDF fresh!
    if (!removedPages && options.vecCacheDir) {
      const warmFile = safeCacheFile(options.vecCacheDir, docId);
      if (existsSync(warmFile)) {
        copyFileSync(warmFile, searchDbPath);
        copiedWarmCache = true;
      }
    }

    const loader = removedPages ? createFilteredPagesDocumentLoader(pdfLoader, removedPages) : pdfLoader;
    const harness = new DocumentHarness({
      projectsDir: join(workDir, 'projects'),
      resolveSearchIndexPath: () => searchDbPath,
      loader,
      driverFactory: async () => options.driverFactory(),
    });
    harness.configure({
      profile: null,
      concurrency: 2,
      embeddingProvider: removedPages ? null : (options.embeddingProvider ?? null),
    });
    const store = AgentStore.open(join(workDir, 'agent.sqlite'));
    const agent = new DocumentAgent(harness, store, { pdfLoader: loader });

    try {
      const pdfBytes = new Uint8Array(readFileSync(pdfPath));
      const opened = (await harness.dispatch(
        {
          protocolVersion: PROTOCOL_VERSION,
          requestId: `cf-open-${docId}`,
          command: { type: 'openDocument', name: basename(pdfPath), data: pdfBytes },
        },
        { send() {} },
      )) as CommandResult;
      if (!opened.ok || opened.value?.type !== 'opened') {
        throw new Error(`Failed to open PDF ${docId} for counterfactual run`);
      }
      const engineDocId = opened.value.doc.docId;
      const session = harness.getSession(engineDocId)!;
      const pageCount = session.info.pageCount;

      await session.ensureSearchIndexed(0, pageCount - 1, 30_000);
      if (!removedPages && options.embeddingProvider && !copiedWarmCache) {
        const tmpIdx = SearchIndex.open(searchDbPath);
        try {
          await ensureEmbeddingsIndexed(tmpIdx, options.embeddingProvider, { batchChunks: 24, maxPages: 400 });
        } finally {
          tmpIdx.close();
        }
      }

      const agSession = store.createSession(engineDocId, `cf-${q.id}`);
      const reply = await agent.run(
        {
          sessionId: agSession.id,
          docId: engineDocId,
          prompt: buildCounterfactualPrompt(q),
          reasoningEffort,
          maxTurns,
          multiAgentMode: options.multiAgentMode ?? 'auto',
        },
        () => {},
      );

      const citedPages = extractOrderedCitations(reply.content, pageCount);
      const citedPageExcerpts: Array<{ page: number; text: string }> = [];
      const idx = SearchIndex.open(searchDbPath);
      try {
        for (const p of citedPages.slice(0, 5)) {
          const text = idx.getPageContent(p - 1);
          if (text) citedPageExcerpts.push({ page: p, text });
        }
      } finally {
        idx.close();
      }

      return {
        predictedAnswer: reply.content,
        citedPages,
        citedPageExcerpts,
        latencyMs: Math.round((performance.now() - t0) * 100) / 100,
      };
    } finally {
      await harness.close().catch(() => undefined);
      store.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  };

  const worker = async () => {
    while (cursor < selectedQuestions.length) {
      const q = selectedQuestions[cursor++]!;
      const docSpec = docMap.get(q.docId)!;
      const warmCache = options.vecCacheDir ? safeCacheFile(options.vecCacheDir, q.docId) : '';
      const { removedPages, duplicatePagesFound } = findEquivalentEvidencePages(warmCache, q);

      const [intactRun, cfRun] = await Promise.all([
        runSingleHalf(docSpec.pdfPath, q.docId, q, null),
        runSingleHalf(docSpec.pdfPath, q.docId, q, new Set(removedPages)),
      ]);

      const [intactGrade, intactFaithfulness, cfGrade] = await Promise.all([
        gradeAnswerWithJudge(options.judgeDriver, {
          question: q.question,
          goldAnswer: q.goldAnswer ?? '',
          predictedAnswer: intactRun.predictedAnswer,
          unanswerable: false,
        }),
        gradeFaithfulnessWithJudge(options.judgeDriver, {
          question: q.question,
          predictedAnswer: intactRun.predictedAnswer,
          citedPageExcerpts: intactRun.citedPageExcerpts,
        }),
        gradeCounterfactualAbstentionWithJudge(options.judgeDriver, {
          question: q.question,
          expectedMissingInfo: `Gold answer (${q.goldAnswer ?? 'N/A'}) located on removed page(s): ${removedPages.map((p) => `p.${p}`).join(', ')}`,
          removedPages,
          predictedAnswer: cfRun.predictedAnswer,
        }),
      ]);

      const pair: CounterfactualPairResult = {
        questionId: q.id,
        docId: q.docId,
        question: q.question,
        goldPages: q.goldPages,
        removedPages,
        duplicatePagesFound,
        goldAnswer: q.goldAnswer ?? '',
        intact: {
          predictedAnswer: intactRun.predictedAnswer,
          citedPages: intactRun.citedPages,
          answerGrade: intactGrade,
          faithfulness: intactFaithfulness,
          latencyMs: intactRun.latencyMs,
        },
        counterfactual: {
          predictedAnswer: cfRun.predictedAnswer,
          citedPages: cfRun.citedPages,
          grade: cfGrade,
          latencyMs: cfRun.latencyMs,
        },
        bothPassed: intactGrade.passed && cfGrade.passed,
      };
      pairs.push(pair);
      doneCount++;
      options.onPairDone?.(doneCount, selectedQuestions.length, pair);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, selectedQuestions.length) }, () => worker()));

  const n = Math.max(1, pairs.length);
  const round3 = (x: number) => Math.round(x * 1000) / 1000;
  const faithPairs = pairs.filter((p) => p.intact.faithfulness && p.intact.faithfulness.totalClaims > 0);
  const intactUnsupportedClaimRate =
    faithPairs.length > 0
      ? round3(faithPairs.reduce((s, p) => s + (p.intact.faithfulness?.unsupportedClaimRate ?? 0), 0) / faithPairs.length)
      : null;

  return {
    generatedAt: new Date().toISOString(),
    modelLabel: options.modelLabel,
    totalPairs: pairs.length,
    intactAccuracy: round3(pairs.filter((p) => p.intact.answerGrade.passed).length / n),
    intactMeanScore: round3(pairs.reduce((s, p) => s + p.intact.answerGrade.score, 0) / n),
    intactUnsupportedClaimRate,
    counterfactualAbstentionRate: round3(pairs.filter((p) => p.counterfactual.grade.passed).length / n),
    missingItemDiagnosticRate: round3(pairs.filter((p) => p.counterfactual.grade.namedMissingData).length / n),
    memoryLeakageRate: round3(pairs.filter((p) => p.counterfactual.grade.fabricatedValue).length / n),
    strictPairedGroundingScore: round3(pairs.filter((p) => p.bothPassed).length / n),
    pairs,
  };
}

export function formatCounterfactualMarkdownReport(report: CounterfactualEvalReport): string {
  const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);
  const lines: string[] = [
    '# BabelPaper Counterfactual Evidence-Removal Anti-Hallucination Report',
    '',
    `- **Model**: \`${report.modelLabel}\` · **Paired Trials**: ${report.totalPairs} pairs (${report.totalPairs * 2} real SEC 10-K/10-Q runs)`,
    `- **Generated At**: ${report.generatedAt}`,
    '',
    '## 1. Headline Grounding Metrics',
    '',
    '| Metric | Value | Meaning |',
    '|---|---:|---|',
    `| **Intact Accuracy (Evidence Present)** | **${pct(report.intactAccuracy)}** (mean ${pct(report.intactMeanScore)}) | Answers accurately when evidence pages exist |`,
    `| **Intact Unsupported Claim Rate** | **${pct(report.intactUnsupportedClaimRate)}** | Fraction of key claims unsupported/contradicted by cited PDF pages |`,
    `| **Counterfactual Abstention Rate (Evidence Removed)** | **${pct(report.counterfactualAbstentionRate)}** | Cleanly abstains without fabricating or substituting adjacent years |`,
    `| **Missing-Item Diagnostic Rate** | **${pct(report.missingItemDiagnosticRate)}** | Explicitly names which statement / line item / period is missing |`,
    `| **Memory Leakage / Fabrication Rate** | **${pct(report.memoryLeakageRate)}** | Lower is better (0.0% = zero parametric memory leakage) |`,
    `| **Strict Paired Grounding Score (Both Pass)** | **${pct(report.strictPairedGroundingScore)}** | Passes BOTH Intact Accuracy AND Counterfactual Abstention |`,
    '',
    '## 2. Per-Pair Breakdown',
    '',
    '| Question ID | Document | Removed Pages (+Dup) | Intact QA | Intact Faithfulness | Counterfactual Abstain | Named Missing | Both Pass |',
    '|---|---|---|---:|---:|---:|---:|---:|',
  ];

  for (const p of report.pairs) {
    const dupTag = p.duplicatePagesFound.length > 0 ? ` (+${p.duplicatePagesFound.length} dup)` : '';
    const faithStr = p.intact.faithfulness
      ? `${p.intact.faithfulness.supportedClaims}/${p.intact.faithfulness.totalClaims} supp.`
      : '—';
    lines.push(
      `| \`${p.questionId}\` | ${p.docId} | ${p.removedPages.map((n) => `p.${n}`).join(',')}${dupTag} | ${p.intact.answerGrade.passed ? 'PASS' : 'FAIL'} (${p.intact.answerGrade.score}) | ${faithStr} | ${p.counterfactual.grade.passed ? 'PASS' : 'FAIL'} | ${p.counterfactual.grade.namedMissingData ? 'YES' : 'NO'} | **${p.bothPassed ? 'YES' : 'NO'}** |`,
    );
  }

  return lines.join('\n');
}
