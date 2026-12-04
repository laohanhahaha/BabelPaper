/**
 * Layer B — End-to-End Agentic Multi-Step RAG Evaluation Harness for BabelPaper.
 *
 * Runs the real production `DocumentAgent` + `DocumentHarness` + `DocumentSession`
 * (backed by pre-warmed SQLite Hybrid RRF search & native `@napi-rs/canvas` page
 * vision inspection) against real PDF benchmarks (FinanceBench, Real Published Papers,
 * MMLongBench-Doc, or 1,500p MCU Manuals).
 *
 * Measures:
 * 1. Page-level Retrieval Accuracy (Hit@1, Hit@5, Recall@5, Recall@10, MRR, NDCG@10)
 *    on cited `[p.N]` pages AND strict Evidence-Verified Recall (`read_pages` /
 *    `inspect_page_image` / `verify_quote`).
 * 2. End-to-End Answer Accuracy (deterministic numeric/symbol/polar grader +
 *    optional LLM-as-Judge).
 * 3. Agentic Trajectory Telemetry (turns, tool breakdown, multi-step query rewrites,
 *    vision verification rate, latency, input/output/cache tokens).
 * 4. Optional side-by-side Layer A (Single-Shot Hybrid RRF) vs Layer B (`DocumentAgent`)
 *    delta report with resumable JSONL checkpointing.
 */

import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PROTOCOL_VERSION, type CommandResult, type ModelReasoningEffort, type ModelServiceTier } from '../../packages/core/src';
import {
  AgentStore,
  DocumentAgent,
  DocumentHarness,
  PiModelDriver,
  SearchIndex,
  ensureEmbeddingsIndexed,
  pdfLoader,
  type EmbeddingProvider,
  type ModelDriver,
  type ModelProfile,
  type MultiAgentMode,
  type ProviderKind,
} from '../../packages/engine/src';
import {
  detectAgentAbstention,
  extractOrderedCitations,
  gradeAnswerWithJudge,
  gradeDeterministicAnswer,
  gradeFaithfulnessWithJudge,
  type AnswerGradeResult,
  type ClaimFaithfulnessResult,
} from './answerGrading';
import { aggregateMetrics, dedupePages, hitAtK, ndcgAtK, recallAtK, reciprocalRank } from './metrics';
import type {
  EvalDataset,
  EvalDocumentSpec,
  EvalQuestion,
  FullEvalReport,
  LengthTier,
  MetricSummary,
  QuestionCategory,
  QuestionEvalResult,
} from './schema';

export interface AgenticQuestionResult extends QuestionEvalResult {
  goldAnswer?: string;
  predictedAnswer: string;
  /** 1-based pages explicitly cited in the Agent's final answer (ordered by appearance). */
  citedPages: number[];
  /** 1-based pages verified by `read_pages`, `inspect_page_image`, or `verify_quote`. */
  evidencePages: number[];
  /** Fraction of gold pages verified via `read_pages` / `inspect_page_image` / `verify_quote`. */
  evidenceRecall: number;
  answerGrade: AnswerGradeResult;
  faithfulness?: ClaimFaithfulnessResult;
  turns: number;
  toolCallsTotal: number;
  toolCounts: Record<string, number>;
  /** Exact sequence of queries sent to `search_document` / `lookup_symbol`. */
  searchQueries: string[];
  multiStepRewrite: boolean;
  usedVision: boolean;
  usedVerify: boolean;
  subagentRuns?: number;
  verifierRuns?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  error?: string;
}

export interface AgenticTelemetrySummary {
  answerAccuracy: number;
  answerMeanScore: number;
  evidenceRecall: number;
  /** Average unsupported+contradicted claim ratio against cited PDF excerpts (lower is better). */
  unsupportedClaimRate?: number | null;
  /** Fraction of evaluated answers with zero unsupported or contradicted claims. */
  fullyFaithfulRate?: number | null;
  /** Fraction of answerable questions where the model gave a substantive answer (did not abstain). */
  answerCoverageRate?: number;
  avgTurns: number;
  avgToolCalls: number;
  multiStepRewriteRate: number;
  visionInspectRate: number;
  verifyQuoteRate: number;
  subagentDispatchRate: number;
  verifierAuditRate: number;
  totalSubagentRuns: number;
  totalVerifierRuns: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  avgInputTokensPerQ: number;
  avgOutputTokensPerQ: number;
  toolCallBreakdown: Record<string, number>;
  errorCount: number;
}

export interface AgenticEvalReport {
  generatedAt: string;
  datasetName: string;
  datasetSource: EvalDataset['source'];
  modelLabel: string;
  embeddingModel: string;
  judgeEnabled: boolean;
  totalDocuments: number;
  totalQuestions: number;
  overall: MetricSummary;
  telemetry: AgenticTelemetrySummary;
  byTier: Partial<Record<LengthTier, { retrieval: MetricSummary; answerAccuracy: number; evidenceRecall: number }>>;
  byCategory: Partial<Record<QuestionCategory, { retrieval: MetricSummary; answerAccuracy: number; evidenceRecall: number }>>;
  results: AgenticQuestionResult[];
  /** Optional Layer A single-shot baseline summary on the exact same questions for direct delta comparison. */
  layerAComparison?: {
    retrieverId: string;
    label: string;
    overall: MetricSummary;
  };
}

export interface AgenticEvalOptions {
  /** Real or scripted `ModelDriver` factory used by `DocumentAgent`. */
  driverFactory: () => Promise<ModelDriver>;
  /** Human-readable model identifier for reports (e.g. `openai/gpt-5.4-mini`). */
  modelLabel: string;
  /** Optional EmbeddingProvider for Hybrid RRF inside `DocumentAgent.search_document`. */
  embeddingProvider?: EmbeddingProvider | null;
  /** Optional directory containing warm `.vec-cache/<safeId>.search.sqlite` indexes. */
  vecCacheDir?: string;
  /** Optional LLM-as-Judge driver (when set, grades answers semantically in addition to deterministic checks). */
  judgeDriver?: ModelDriver | null;
  /** When true (and judgeDriver is set), also runs Source-Grounded Claim Faithfulness against cited PDF pages. */
  faithfulness?: boolean;
  /** Max tool-loop turns per question (default 10). */
  maxTurns?: number;
  /** Reasoning effort passed to `DocumentAgent.run` (default `'low'`). */
  reasoningEffort?: ModelReasoningEffort;
  /** Parallel question concurrency within each document (default 2). */
  concurrency?: number;
  /** Disable `inspect_page_image` for text-only models (auto-detected for `deepseek-chat` / `deepseek-reasoner`). */
  disableVision?: boolean;
  /** Adaptive multi-agent mode (`'auto'` enables `dispatch_subagents` & `verify_answer`; `'off'` keeps strict single-agent). */
  multiAgentMode?: MultiAgentMode;
  /** Optional faster/cheaper ModelDriver factory for parallel read-only specialist subagents. */
  workerDriverFactory?: () => Promise<ModelDriver | null>;
  /** Optional JSONL checkpoint path for crash-safe incremental saving and `--resume`. */
  checkpointPath?: string;
  /** Resume from existing `checkpointPath` entries when true. */
  resume?: boolean;
  /** Optional Layer A report to embed side-by-side comparison deltas. */
  layerAReport?: FullEvalReport;
  /** Progress callback fired after each question finishes. */
  onQuestionDone?: (done: number, total: number, result: AgenticQuestionResult) => void;
}

const TIER_ORDER: LengthTier[] = ['short', 'medium', 'ultra-long'];
const CATEGORY_ORDER: QuestionCategory[] = [
  'exact_symbol',
  'cross_chapter',
  'conceptual',
  'cross_lingual',
  'multi_hop',
  'unanswerable',
];

function safeCacheFile(vecCacheDir: string, docId: string): string {
  const safeId = docId.replace(/[^a-z0-9._-]+/gi, '_').slice(0, 72);
  return join(vecCacheDir, `${safeId}.search.sqlite`);
}

function buildAgenticPrompt(q: EvalQuestion, multiAgentMode: MultiAgentMode): string {
  const hints: string[] = [
    q.question,
    '',
    'Requirements for this verification task:',
    '1. Ground every fact and number in the attached PDF using your tools (`get_document_overview`, `search_document`, `lookup_symbol`, `read_pages`, `inspect_page_image`, `verify_quote`, `calculate_expression`). Do NOT rely on prior memory.',
    '2. If the first search misses or uses abbreviations/derived metrics, decompose into canonical section/statement titles and exact line items and run follow-up searches.',
    ...(multiAgentMode === 'auto'
      ? [
          '3. Issue parallel read-only tool calls in the same turn (using `facets` on `search_document` for multi-statement queries). ALWAYS use `calculate_expression` for ratios/averages/growth rates, passing `bindings` (`page`, `row`, `column`, `value`, `targetUnit`) for table-derived figures so the engine verifies cells, normalizes units, and detects competing sibling rows. Call `verify_answer` whenever `calculate_expression` emits an ambiguity warning OR the question involves multi-convention/evaluative judgment (e.g. quick ratio, working capital, ROA attribution, capital intensity, "best/healthy", or fiscal-year label offsets) — and if two valid conventions yield different conclusions, state your primary conclusion and clearly list the alternative convention.',
          '4. Cite EVERY evidence page you relied on using `[p.N]` (1-based PDF page number, e.g. `[p.58]`).',
          '5. If the document genuinely does not contain the requested value or entity, state clearly that it is not found in the document instead of guessing.',
        ]
      : [
          '3. Cite EVERY evidence page you relied on using `[p.N]` (1-based PDF page number, e.g. `[p.58]`).',
          '4. If the document genuinely does not contain the requested value or entity, state clearly that it is not found in the document instead of guessing.',
        ]),
  ];
  return hints.join('\n');
}

function summarizeTelemetry(results: readonly AgenticQuestionResult[]): AgenticTelemetrySummary {
  const n = Math.max(1, results.length);
  const toolCallBreakdown: Record<string, number> = {};
  let passedAnswers = 0;
  let scoreSum = 0;
  let evRecallSum = 0;
  let evRecallCount = 0;
  let turnsSum = 0;
  let toolSum = 0;
  let rewriteCount = 0;
  let visionCount = 0;
  let verifyCount = 0;
  let subagentDispatchQs = 0;
  let verifierAuditQs = 0;
  let totalSubagentRuns = 0;
  let totalVerifierRuns = 0;
  let totalIn = 0;
  let totalOut = 0;
  let totalCache = 0;
  let errorCount = 0;
  let answeredCount = 0;
  let answerableTotal = 0;
  let faithCount = 0;
  let unsupportedRateSum = 0;
  let fullyFaithfulCount = 0;

  for (const r of results) {
    if (r.answerGrade.passed) passedAnswers++;
    scoreSum += r.answerGrade.score;
    if (!r.unanswerable) {
      evRecallSum += r.evidenceRecall;
      evRecallCount++;
      answerableTotal++;
      if (!r.abstained) answeredCount++;
    }
    if (r.faithfulness && r.faithfulness.totalClaims > 0) {
      faithCount++;
      unsupportedRateSum += r.faithfulness.unsupportedClaimRate;
      if (r.faithfulness.fullyFaithful) fullyFaithfulCount++;
    }
    turnsSum += r.turns;
    toolSum += r.toolCallsTotal;
    if (r.multiStepRewrite) rewriteCount++;
    if (r.usedVision) visionCount++;
    if (r.usedVerify) verifyCount++;
    if ((r.subagentRuns ?? 0) > 0) {
      subagentDispatchQs++;
      totalSubagentRuns += r.subagentRuns ?? 0;
    }
    if ((r.verifierRuns ?? 0) > 0) {
      verifierAuditQs++;
      totalVerifierRuns += r.verifierRuns ?? 0;
    }
    totalIn += r.inputTokens;
    totalOut += r.outputTokens;
    totalCache += r.cacheReadTokens;
    if (r.error) errorCount++;
    for (const [k, v] of Object.entries(r.toolCounts)) {
      toolCallBreakdown[k] = (toolCallBreakdown[k] ?? 0) + v;
    }
  }

  const round3 = (x: number) => Math.round(x * 1000) / 1000;
  return {
    answerAccuracy: round3(passedAnswers / n),
    answerMeanScore: round3(scoreSum / n),
    evidenceRecall: evRecallCount > 0 ? round3(evRecallSum / evRecallCount) : 0,
    unsupportedClaimRate: faithCount > 0 ? round3(unsupportedRateSum / faithCount) : null,
    fullyFaithfulRate: faithCount > 0 ? round3(fullyFaithfulCount / faithCount) : null,
    answerCoverageRate: answerableTotal > 0 ? round3(answeredCount / answerableTotal) : 1,
    avgTurns: Math.round((turnsSum / n) * 100) / 100,
    avgToolCalls: Math.round((toolSum / n) * 100) / 100,
    multiStepRewriteRate: round3(rewriteCount / n),
    visionInspectRate: round3(visionCount / n),
    verifyQuoteRate: round3(verifyCount / n),
    subagentDispatchRate: round3(subagentDispatchQs / n),
    verifierAuditRate: round3(verifierAuditQs / n),
    totalSubagentRuns,
    totalVerifierRuns,
    totalInputTokens: totalIn,
    totalOutputTokens: totalOut,
    totalCacheReadTokens: totalCache,
    avgInputTokensPerQ: Math.round(totalIn / n),
    avgOutputTokensPerQ: Math.round(totalOut / n),
    toolCallBreakdown,
    errorCount,
  };
}

function loadCheckpoint(path: string): Map<string, AgenticQuestionResult> {
  const map = new Map<string, AgenticQuestionResult>();
  if (!existsSync(path)) return map;
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as AgenticQuestionResult;
      if (parsed && typeof parsed.questionId === 'string') {
        map.set(parsed.questionId, parsed);
      }
    } catch {
      // Ignore partial trailing line
    }
  }
  return map;
}

/**
 * Runs real multi-step `DocumentAgent` evaluation across all documents & questions
 * in `dataset`, with warm SQLite Hybrid Search reuse and resumable checkpointing.
 */
export async function runAgenticEvaluation(
  dataset: EvalDataset,
  options: AgenticEvalOptions,
): Promise<AgenticEvalReport> {
  const maxTurns = options.maxTurns ?? 10;
  const reasoningEffort = options.reasoningEffort ?? 'low';
  const concurrency = Math.max(1, Math.min(10, options.concurrency ?? 2));
  const checkpointMap =
    options.resume && options.checkpointPath ? loadCheckpoint(options.checkpointPath) : new Map<string, AgenticQuestionResult>();

  if (options.checkpointPath && !options.resume) {
    mkdirSync(join(options.checkpointPath, '..'), { recursive: true });
    writeFileSync(options.checkpointPath, '', 'utf8');
  }

  const questionsByDoc = new Map<string, EvalQuestion[]>();
  for (const q of dataset.questions) {
    const list = questionsByDoc.get(q.docId) ?? [];
    list.push(q);
    questionsByDoc.set(q.docId, list);
  }

  const activeDocs = dataset.documents.filter((d) => (questionsByDoc.get(d.docId)?.length ?? 0) > 0);
  const totalQuestions = activeDocs.reduce((s, d) => s + (questionsByDoc.get(d.docId)?.length ?? 0), 0);
  const allResults: AgenticQuestionResult[] = [];
  let completedCount = 0;

  // Global concurrency semaphore so total active Agent runs never exceed `concurrency`
  // even while opening up to `docPoolSize` documents concurrently (huge speedup on 84-PDF FinanceBench).
  let activeSlots = 0;
  const slotWaiters: Array<() => void> = [];
  const acquireSlot = async (): Promise<void> => {
    if (activeSlots < concurrency) {
      activeSlots++;
      return;
    }
    await new Promise<void>((resolve) => slotWaiters.push(resolve));
  };
  const releaseSlot = (): void => {
    const next = slotWaiters.shift();
    if (next) {
      next();
    } else {
      activeSlots--;
    }
  };

  // Pre-load checkpointed results first so progress counts start accurately.
  const docsToRun: Array<{ docSpec: EvalDocumentSpec; pendingQuestions: EvalQuestion[] }> = [];
  for (const docSpec of activeDocs) {
    const docQuestions = questionsByDoc.get(docSpec.docId) ?? [];
    if (docQuestions.length === 0) continue;
    const pendingQuestions = docQuestions.filter((q) => !checkpointMap.has(q.id));
    for (const q of docQuestions) {
      const cached = checkpointMap.get(q.id);
      if (cached) {
        allResults.push(cached);
        completedCount++;
        options.onQuestionDone?.(completedCount, totalQuestions, cached);
      }
    }
    if (pendingQuestions.length > 0) {
      docsToRun.push({ docSpec, pendingQuestions });
    }
  }

  const runDocBatch = async (docSpec: EvalDocumentSpec, pendingQuestions: EvalQuestion[]): Promise<void> => {
    if (!existsSync(docSpec.pdfPath)) {
      throw new Error(`PDF file not found for docId=${docSpec.docId}: ${docSpec.pdfPath}`);
    }

    const workDir = mkdtempSync(join(tmpdir(), 'bp-agentic-eval-'));
    const searchDbPath = join(workDir, 'search.sqlite');
    let copiedWarmCache = false;
    if (options.vecCacheDir) {
      const warmFile = safeCacheFile(options.vecCacheDir, docSpec.docId);
      if (existsSync(warmFile)) {
        copyFileSync(warmFile, searchDbPath);
        copiedWarmCache = true;
      }
    }

    const harness = new DocumentHarness({
      projectsDir: join(workDir, 'projects'),
      resolveSearchIndexPath: () => searchDbPath,
      loader: pdfLoader,
      driverFactory: async () => options.driverFactory(),
    });
    harness.configure({
      profile: null,
      concurrency: 2,
      embeddingProvider: options.embeddingProvider ?? null,
    });
    const store = AgentStore.open(join(workDir, 'agent.sqlite'));
    const agent = new DocumentAgent(harness, store, {
      pdfLoader,
      ...(options.workerDriverFactory ? { workerDriver: options.workerDriverFactory } : {}),
    });

    try {
      const pdfBytes = new Uint8Array(readFileSync(docSpec.pdfPath));
      const opened = (await harness.dispatch(
        {
          protocolVersion: PROTOCOL_VERSION,
          requestId: `open-${docSpec.docId}`,
          command: { type: 'openDocument', name: basename(docSpec.pdfPath), data: pdfBytes },
        },
        { send() {} },
      )) as CommandResult;
      if (!opened.ok || opened.value?.type !== 'opened') {
        throw new Error(
          `Failed to open PDF ${docSpec.docId}: ${opened.ok ? 'unexpected result' : (opened.error?.message ?? 'unknown error')}`,
        );
      }
      const engineDocId = opened.value.doc.docId;
      const session = harness.getSession(engineDocId)!;
      const pageCount = session.info.pageCount;

      // Ensure FTS5 + dense embeddings are warmed once before fanning out questions
      await session.ensureSearchIndexed(0, pageCount - 1, 30_000);
      if (options.embeddingProvider && !copiedWarmCache) {
        const tmpIdx = SearchIndex.open(searchDbPath);
        try {
          await ensureEmbeddingsIndexed(tmpIdx, options.embeddingProvider, { batchChunks: 24, maxPages: 400 });
        } finally {
          tmpIdx.close();
        }
      }

      // Bounded concurrency pool across questions for this document (gated by global semaphore)
      let cursor = 0;
      const worker = async () => {
        while (cursor < pendingQuestions.length) {
          const idx = cursor++;
          const q = pendingQuestions[idx]!;
          await acquireSlot();
          let result: AgenticQuestionResult;
          try {
            result = await evaluateSingleAgenticQuestion(agent, store, engineDocId, pageCount, q, {
              maxTurns,
              reasoningEffort,
              disableVision: Boolean(options.disableVision),
              multiAgentMode: options.multiAgentMode ?? 'auto',
              judgeDriver: options.judgeDriver ?? null,
              faithfulness: Boolean(options.faithfulness),
              searchDbPath,
            });
          } finally {
            releaseSlot();
          }
          allResults.push(result);
          // Only checkpoint error-free completions so `--resume` automatically retries transient/auth/billing errors.
          if (options.checkpointPath && !result.error) {
            appendFileSync(options.checkpointPath, `${JSON.stringify(result)}\n`, 'utf8');
          }
          completedCount++;
          options.onQuestionDone?.(completedCount, totalQuestions, result);
        }
      };

      const workers = Array.from({ length: Math.min(concurrency, pendingQuestions.length) }, () => worker());
      await Promise.all(workers);
    } finally {
      await harness.close().catch(() => undefined);
      store.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  };

  let docCursor = 0;
  const docPoolSize = Math.min(concurrency, Math.max(1, docsToRun.length));
  await Promise.all(
    Array.from({ length: docPoolSize }, async () => {
      while (docCursor < docsToRun.length) {
        const item = docsToRun[docCursor++]!;
        await runDocBatch(item.docSpec, item.pendingQuestions);
      }
    }),
  );

  // Restore original dataset question order for deterministic reports
  const orderIndex = new Map(dataset.questions.map((q, i) => [q.id, i]));
  allResults.sort((a, b) => (orderIndex.get(a.questionId) ?? 0) - (orderIndex.get(b.questionId) ?? 0));

  const overall = aggregateMetrics(allResults);
  const telemetry = summarizeTelemetry(allResults);

  const byTier: AgenticEvalReport['byTier'] = {};
  for (const tier of TIER_ORDER) {
    const sub = allResults.filter((r) => r.tier === tier);
    if (sub.length === 0) continue;
    const subTel = summarizeTelemetry(sub);
    byTier[tier] = {
      retrieval: aggregateMetrics(sub),
      answerAccuracy: subTel.answerAccuracy,
      evidenceRecall: subTel.evidenceRecall,
    };
  }

  const byCategory: AgenticEvalReport['byCategory'] = {};
  for (const cat of CATEGORY_ORDER) {
    const sub = allResults.filter((r) => r.category === cat);
    if (sub.length === 0) continue;
    const subTel = summarizeTelemetry(sub);
    byCategory[cat] = {
      retrieval: aggregateMetrics(sub),
      answerAccuracy: subTel.answerAccuracy,
      evidenceRecall: subTel.evidenceRecall,
    };
  }

  let layerAComparison: AgenticEvalReport['layerAComparison'];
  if (options.layerAReport) {
    const primaryA =
      options.layerAReport.retrievers.find((r) => r.retrieverId === 'babel-hybrid-rrf') ??
      options.layerAReport.retrievers.find((r) => r.retrieverId === 'babel-lexical-l0l1') ??
      options.layerAReport.retrievers[0];
    if (primaryA) {
      layerAComparison = {
        retrieverId: primaryA.retrieverId,
        label: primaryA.label,
        overall: primaryA.overall,
      };
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    datasetName: dataset.name,
    datasetSource: dataset.source,
    modelLabel: options.modelLabel,
    embeddingModel: options.embeddingProvider?.model ?? 'disabled',
    judgeEnabled: Boolean(options.judgeDriver),
    totalDocuments: activeDocs.length,
    totalQuestions: allResults.length,
    overall,
    telemetry,
    byTier,
    byCategory,
    results: allResults,
    layerAComparison,
  };
}

async function evaluateSingleAgenticQuestion(
  agent: DocumentAgent,
  store: AgentStore,
  engineDocId: string,
  pageCount: number,
  q: EvalQuestion,
  opts: {
    maxTurns: number;
    reasoningEffort: ModelReasoningEffort;
    disableVision: boolean;
    multiAgentMode: MultiAgentMode;
    judgeDriver: ModelDriver | null;
    faithfulness?: boolean;
    searchDbPath?: string;
  },
): Promise<AgenticQuestionResult> {
  const t0 = performance.now();
  const unanswerable = Boolean(q.unanswerable) || q.goldPages.length === 0;
  const agSession = store.createSession(engineDocId, `eval-${q.id}`);

  try {
    const reply = await agent.run(
      {
        sessionId: agSession.id,
        docId: engineDocId,
        prompt: buildAgenticPrompt(q, opts.multiAgentMode),
        reasoningEffort: opts.reasoningEffort,
        maxTurns: opts.maxTurns,
        disableVision: opts.disableVision,
        multiAgentMode: opts.multiAgentMode,
      },
      () => {},
    );

    const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
    const citedPages = extractOrderedCitations(reply.content, pageCount);
    const evidencePages = dedupePages((reply.evidencePages ?? []).map((e) => e.pageIndex + 1));

    // Rank cited pages first (primary intent), followed by tool-verified evidence pages not already cited
    const predictedPages = dedupePages([...citedPages, ...evidencePages]);
    const abstained = unanswerable
      ? detectAgentAbstention(reply.content)
      : detectAgentAbstention(reply.content) && citedPages.length === 0;

    const evidenceRecall =
      q.goldPages.length > 0 ? recallAtK(evidencePages, q.goldPages, Math.max(10, evidencePages.length)) : 0;

    const toolCounts: Record<string, number> = {};
    const searchQueries: string[] = [];
    const allTraces = [
      ...reply.toolTraces,
      ...(reply.subagents ?? []).flatMap((sa) => sa.toolTraces),
    ];
    for (const tr of allTraces) {
      toolCounts[tr.name] = (toolCounts[tr.name] ?? 0) + 1;
      if (tr.name === 'search_document' && typeof tr.args.query === 'string') {
        searchQueries.push(tr.args.query);
      } else if (tr.name === 'lookup_symbol' && typeof tr.args.symbol === 'string') {
        searchQueries.push(`sym:${tr.args.symbol}`);
      }
    }
    const subagentRuns = reply.contextStats?.subagentRuns ?? (reply.subagents?.filter((s) => s.role !== 'verifier').length ?? 0);
    const verifierRuns = reply.contextStats?.verifierRuns ?? (reply.subagents?.filter((s) => s.role === 'verifier').length ?? 0);

    const citedExcerpts: Array<{ page: number; text: string }> = [];
    if (opts.faithfulness && opts.judgeDriver && opts.searchDbPath) {
      const idx = SearchIndex.open(opts.searchDbPath);
      try {
        const pagesToInspect = dedupePages([...citedPages, ...evidencePages]).slice(0, 5);
        for (const p of pagesToInspect) {
          const text = idx.getPageContent(p - 1);
          if (text) citedExcerpts.push({ page: p, text });
        }
      } finally {
        idx.close();
      }
    }

    const [answerGrade, faithfulness] = await Promise.all([
      opts.judgeDriver
        ? gradeAnswerWithJudge(opts.judgeDriver, {
            question: q.question,
            goldAnswer: q.goldAnswer ?? '',
            predictedAnswer: reply.content,
            unanswerable,
          })
        : Promise.resolve(gradeDeterministicAnswer(q.goldAnswer, reply.content, unanswerable)),
      opts.faithfulness && opts.judgeDriver
        ? gradeFaithfulnessWithJudge(opts.judgeDriver, {
            question: q.question,
            predictedAnswer: reply.content,
            citedPageExcerpts: citedExcerpts,
          })
        : Promise.resolve(undefined),
    ]);

    const traceSummary = [
      `turns=${reply.contextStats?.turns ?? 1}`,
      `tools=${reply.toolTraces.length}`,
      searchQueries.length > 0 ? `queries=[${searchQueries.slice(0, 4).join(' -> ')}]` : null,
      subagentRuns > 0 ? `subagents=${subagentRuns}` : null,
      verifierRuns > 0 ? `verifier=${verifierRuns}` : null,
      (toolCounts.inspect_page_image ?? 0) > 0 ? `vision=${toolCounts.inspect_page_image}` : null,
      `qa=${answerGrade.passed ? 'PASS' : 'FAIL'}(${answerGrade.score})`,
    ]
      .filter(Boolean)
      .join(' | ');

    return {
      questionId: q.id,
      docId: q.docId,
      tier: q.tier,
      category: q.category,
      question: q.question,
      goldPages: q.goldPages,
      goldAnswer: q.goldAnswer,
      predictedPages,
      citedPages,
      evidencePages,
      evidenceRecall,
      predictedAnswer: reply.content,
      answerGrade,
      ...(faithfulness ? { faithfulness } : {}),
      unanswerable,
      abstained,
      hitAt1: hitAtK(predictedPages, q.goldPages, 1),
      hitAt5: hitAtK(predictedPages, q.goldPages, 5),
      hitAt10: hitAtK(predictedPages, q.goldPages, 10),
      recallAt1: recallAtK(predictedPages, q.goldPages, 1),
      recallAt5: recallAtK(predictedPages, q.goldPages, 5),
      recallAt10: recallAtK(predictedPages, q.goldPages, 10),
      mrr: reciprocalRank(predictedPages, q.goldPages),
      ndcgAt10: ndcgAtK(predictedPages, q.goldPages, 10),
      latencyMs,
      turns: reply.contextStats?.turns ?? 1,
      toolCallsTotal: allTraces.length,
      toolCounts,
      searchQueries,
      multiStepRewrite: new Set(searchQueries.map((s) => s.toLowerCase().trim())).size >= 2,
      usedVision: (toolCounts.inspect_page_image ?? 0) > 0,
      usedVerify: (toolCounts.verify_quote ?? 0) > 0 || verifierRuns > 0,
      subagentRuns,
      verifierRuns,
      inputTokens: reply.contextStats?.totalInputTokens ?? 0,
      outputTokens: reply.contextStats?.totalOutputTokens ?? 0,
      cacheReadTokens: reply.contextStats?.cacheReadTokens ?? 0,
      debug: traceSummary,
    };
  } catch (error) {
    const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
    const msg = error instanceof Error ? error.message : String(error);
    return {
      questionId: q.id,
      docId: q.docId,
      tier: q.tier,
      category: q.category,
      question: q.question,
      goldPages: q.goldPages,
      goldAnswer: q.goldAnswer,
      predictedPages: [],
      citedPages: [],
      evidencePages: [],
      evidenceRecall: 0,
      predictedAnswer: '',
      answerGrade: { score: 0, passed: false, method: 'lexical_f1', reason: `Agent error: ${msg}` },
      unanswerable,
      abstained: false,
      hitAt1: 0,
      hitAt5: 0,
      hitAt10: 0,
      recallAt1: 0,
      recallAt5: 0,
      recallAt10: 0,
      mrr: 0,
      ndcgAt10: 0,
      latencyMs,
      turns: 0,
      toolCallsTotal: 0,
      toolCounts: {},
      searchQueries: [],
      multiStepRewrite: false,
      usedVision: false,
      usedVerify: false,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      error: msg,
      debug: `ERROR: ${msg}`,
    };
  }
}

/** Creates a real `PiModelDriver` from CLI flags or standard environment variables. */
export function resolveEvalModelProfile(args: Record<string, string>): ModelProfile | null {
  const rawProvider = (args.provider ?? process.env.BABEL_EVAL_PROVIDER ?? '').trim().toLowerCase();
  const model = (args.model ?? process.env.BABEL_EVAL_MODEL ?? '').trim();
  const baseUrl = (args['base-url'] ?? process.env.BABEL_EVAL_BASE_URL ?? '').trim();

  const envKeyByProvider: Record<string, string | undefined> = {
    openai: process.env.OPENAI_API_KEY,
    anthropic: process.env.ANTHROPIC_API_KEY,
    gemini: process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY,
    deepseek: process.env.DEEPSEEK_API_KEY,
    stepfun: process.env.STEPFUN_API_KEY,
    'openai-compatible': process.env.OPENAI_API_KEY,
  };

  let provider = rawProvider as ProviderKind | '';
  if (!provider) {
    if (process.env.DEEPSEEK_API_KEY) provider = 'deepseek';
    else if (process.env.OPENAI_API_KEY) provider = 'openai';
    else if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) provider = 'gemini';
    else if (process.env.ANTHROPIC_API_KEY) provider = 'anthropic';
    else if (process.env.STEPFUN_API_KEY) provider = 'stepfun';
  }
  if (!provider) return null;

  const apiKey = (args['api-key'] ?? process.env.BABEL_EVAL_API_KEY ?? envKeyByProvider[provider] ?? '').trim();
  if (!apiKey) return null;

  const defaultModelByProvider: Record<ProviderKind, string> = {
    openai: 'gpt-4o-mini',
    anthropic: 'claude-sonnet-4-6',
    gemini: 'gemini-2.5-flash',
    deepseek: 'deepseek-chat',
    stepfun: 'step-5-preview',
    'openai-compatible': 'gpt-4o-mini',
  };

  const rawTier = (args['service-tier'] ?? (args.fast === '1' ? 'priority' : process.env.BABEL_EVAL_SERVICE_TIER) ?? '').trim().toLowerCase();
  const serviceTier: ModelServiceTier | undefined =
    rawTier === 'priority' || rawTier === 'flex' || rawTier === 'default' ? rawTier : undefined;

  return {
    provider,
    model: model || defaultModelByProvider[provider],
    baseUrl,
    apiKey,
    ...(serviceTier ? { serviceTier } : {}),
  };
}

export async function createEvalModelDriver(profile: ModelProfile): Promise<ModelDriver> {
  return PiModelDriver.create(profile);
}

/**
 * Deterministic offline multi-step `ModelDriver` used with `--agent-mock` and CI unit
 * tests to verify the entire Layer B tool loop, citation extraction, grading, and
 * reporting pipeline at zero API cost.
 */
export function createOfflineScriptedAgentDriver(): ModelDriver {
  let stateByPrompt = new Map<string, number>();
  const zeroUsage = {
    input: 120,
    output: 40,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 160,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };

  return {
    provider: 'mock-agent',
    model: 'scripted-multistep-v1',
    async call(req) {
      const msgs = req.messages ?? [];
      const firstUser = msgs.find((m) => m.role === 'user');
      const promptText =
        typeof firstUser?.content === 'string'
          ? firstUser.content
          : Array.isArray(firstUser?.content)
            ? firstUser.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
            : req.user;
      const key = promptText.slice(0, 120);
      const step = (stateByPrompt.get(key) ?? 0) + 1;
      stateByPrompt.set(key, step);

      const qLine = promptText.split('[用户问题/指令]\n')[1]?.split('\nRequirements for')[0]?.trim() ?? promptText;

      // Turn 1: Inspect document overview + initial search
      if (step === 1) {
        return {
          stopReason: 'stop',
          inputTokens: 180,
          outputTokens: 45,
          cacheReadTokens: 0,
          assistant: {
            role: 'assistant',
            api: 'openai-responses',
            provider: 'mock-agent',
            model: 'scripted-multistep-v1',
            timestamp: Date.now(),
            stopReason: 'toolUse',
            content: [
              { type: 'toolCall', id: `tc-ov-${step}`, name: 'get_document_overview', arguments: { tocLimit: 80 } },
              { type: 'toolCall', id: `tc-s1-${step}`, name: 'search_document', arguments: { query: qLine.slice(0, 90), maxResults: 8 } },
            ],
            usage: zeroUsage,
          },
        };
      }

      // Inspect last search tool result to pick top candidate page
      const toolResults = msgs.filter((m) => m.role === 'toolResult');
      let bestPage: number | null = null;
      let secondPage: number | null = null;
      for (const tr of [...toolResults].reverse()) {
        if (tr.toolName !== 'search_document') continue;
        const txt = tr.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
        try {
          const parsed = JSON.parse(txt) as { matches?: Array<{ page: number }> };
          if (parsed.matches && parsed.matches.length > 0) {
            bestPage = parsed.matches[0]!.page;
            secondPage = parsed.matches[1]?.page ?? null;
            break;
          }
        } catch {
          // ignore
        }
      }

      // Turn 2: Multi-step query decomposition (extract longest content tokens as refined query) + read top page
      if (step === 2) {
        const refined = qLine
          .replace(/[^\w\s\u4e00-\u9fff-]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 4)
          .slice(0, 5)
          .join(' ');
        const calls: Array<{
          type: 'toolCall';
          id: string;
          name: string;
          arguments: Record<string, string | number | boolean>;
        }> = [];
        if (refined && refined.toLowerCase() !== qLine.slice(0, 90).toLowerCase()) {
          calls.push({ type: 'toolCall', id: `tc-s2-${step}`, name: 'search_document', arguments: { query: refined, maxResults: 6 } });
        }
        if (bestPage !== null) {
          calls.push({
            type: 'toolCall',
            id: `tc-rd-${step}`,
            name: 'read_pages',
            arguments: { startPage: bestPage, endPage: bestPage, includeTranslations: false },
          });
        }
        if (calls.length > 0) {
          return {
            stopReason: 'stop',
            inputTokens: 260,
            outputTokens: 55,
            cacheReadTokens: 120,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'mock-agent',
              model: 'scripted-multistep-v1',
              timestamp: Date.now(),
              stopReason: 'toolUse',
              content: calls,
              usage: zeroUsage,
            },
          };
        }
      }

      // Turn 3: Answer citing the verified page(s), or abstain honestly if nothing matched
      const readResult = [...toolResults].reverse().find((tr) => tr.toolName === 'read_pages');
      const readSnippet = readResult
        ? readResult.content
            .map((c) => (c.type === 'text' ? c.text : ''))
            .join(' ')
            .replace(/\s+/g, ' ')
            .slice(0, 240)
        : '';

      const finalAnswer =
        bestPage === null
          ? '经全文检索与目录核查，该文档未提及相关内容（not mentioned in the document）。'
          : `根据文档核验结果${secondPage ? `（另见 [p.${secondPage}]）` : ''}，相关信息位于 [p.${bestPage}]：${readSnippet}`;

      req.onText(finalAnswer);
      return {
        stopReason: 'stop',
        inputTokens: 320,
        outputTokens: 80,
        cacheReadTokens: 200,
        assistant: {
          role: 'assistant',
          api: 'openai-responses',
          provider: 'mock-agent',
          model: 'scripted-multistep-v1',
          timestamp: Date.now(),
          stopReason: 'stop',
          content: [{ type: 'text', text: finalAnswer }],
          usage: zeroUsage,
        },
      };
    },
  };
}

const pct = (v: number | null): string => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);
const deltaStr = (b: number, a: number): string => {
  const d = (b - a) * 100;
  return `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`;
};

export function formatAgenticMarkdownReport(report: AgenticEvalReport): string {
  const o = report.overall;
  const t = report.telemetry;
  const lines: string[] = [
    `# BabelPaper Layer B — Agentic Multi-Step RAG Benchmark Report`,
    '',
    `- **Dataset**: ${report.datasetName} (\`${report.datasetSource}\`)`,
    `- **Agent Model**: \`${report.modelLabel}\` · **Hybrid Search Embedding**: \`${report.embeddingModel}\` · **Judge**: ${report.judgeEnabled ? 'LLM-as-Judge' : 'Deterministic'}`,
    `- **Scale**: ${report.totalDocuments} PDFs · ${report.totalQuestions} questions`,
    `- **Generated At**: ${report.generatedAt}`,
    '',
    '## 1. Layer A (Single-Shot) vs Layer B (Multi-Step DocumentAgent)',
    '',
    '| Mode / System | Hit@1 | Hit@5 | Recall@5 | Recall@10 | MRR | NDCG@10 | Evidence Recall | Answer Acc. | Reject Rate | P50 / P95 (ms) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];

  if (report.layerAComparison) {
    const a = report.layerAComparison.overall;
    lines.push(
      `| **Layer A: ${report.layerAComparison.label}** | ${pct(a.hitAt1)} | ${pct(a.hitAt5)} | ${pct(a.recallAt5)} | ${pct(a.recallAt10)} | ${pct(a.mrr)} | ${pct(a.ndcgAt10)} | — | — | ${pct(a.unanswerableRejectRate)} | ${a.p50LatencyMs.toFixed(1)} / ${a.p95LatencyMs.toFixed(1)} |`,
    );
  }
  lines.push(
    `| **Layer B: DocumentAgent (\`${report.modelLabel}\`)** | **${pct(o.hitAt1)}** | **${pct(o.hitAt5)}** | **${pct(o.recallAt5)}** | **${pct(o.recallAt10)}** | **${pct(o.mrr)}** | **${pct(o.ndcgAt10)}** | **${pct(t.evidenceRecall)}** | **${pct(t.answerAccuracy)}** | **${pct(o.unanswerableRejectRate)}** | ${o.p50LatencyMs.toFixed(0)} / ${o.p95LatencyMs.toFixed(0)} |`,
  );
  if (report.layerAComparison) {
    const a = report.layerAComparison.overall;
    lines.push(
      `| **Delta (Layer B − Layer A)** | ${deltaStr(o.hitAt1, a.hitAt1)} | ${deltaStr(o.hitAt5, a.hitAt5)} | ${deltaStr(o.recallAt5, a.recallAt5)} | ${deltaStr(o.recallAt10, a.recallAt10)} | ${deltaStr(o.mrr, a.mrr)} | ${deltaStr(o.ndcgAt10, a.ndcgAt10)} | — | — | — | — |`,
    );
  }

  lines.push(
    '',
    '## 2. Agentic Multi-Step Behavior & Cost Telemetry',
    '',
    '| Metric | Value |',
    '|---|---:|',
    `| End-to-End Answer Accuracy (Pass Rate) | **${pct(t.answerAccuracy)}** (mean score ${(t.answerMeanScore * 100).toFixed(1)}%) |`,
    ...(t.unsupportedClaimRate !== undefined && t.unsupportedClaimRate !== null
      ? [
          `| Source-Grounded Unsupported Claim Rate | **${pct(t.unsupportedClaimRate)}** (Fully Faithful: **${pct(t.fullyFaithfulRate ?? null)}**) |`,
        ]
      : []),
    ...(t.answerCoverageRate !== undefined
      ? [`| Answerable Coverage Rate (Non-Abstention) | **${pct(t.answerCoverageRate)}** |`]
      : []),
    `| Verified Evidence Page Recall (\`read_pages\`/\`inspect_page_image\`/\`verify_quote\`) | **${pct(t.evidenceRecall)}** |`,
    `| Avg LLM Turns / Question | ${t.avgTurns.toFixed(2)} |`,
    `| Avg Tool Calls / Question | ${t.avgToolCalls.toFixed(2)} |`,
    `| Multi-Step Query Rewrite Rate (\`>=2\` distinct search queries) | ${pct(t.multiStepRewriteRate)} |`,
    `| Visual Page Inspection Rate (\`inspect_page_image\`) | ${pct(t.visionInspectRate)} |`,
    `| Deterministic Quote Verification Rate (\`verify_quote\`) | ${pct(t.verifyQuoteRate)} |`,
    `| Multi-Agent Parallel Dispatch Rate / Total Workers | ${pct(t.subagentDispatchRate)} (${t.totalSubagentRuns} workers) |`,
    `| Independent Verifier Audit Rate / Total Audits | ${pct(t.verifierAuditRate)} (${t.totalVerifierRuns} audits) |`,
    `| Avg Tokens / Question (Input / Output) | ${t.avgInputTokensPerQ.toLocaleString()} / ${t.avgOutputTokensPerQ.toLocaleString()} |`,
    `| Total Tokens (Input / Output / Cache Read) | ${t.totalInputTokens.toLocaleString()} / ${t.totalOutputTokens.toLocaleString()} / ${t.totalCacheReadTokens.toLocaleString()} |`,
    `| Tool Call Breakdown | ${Object.entries(t.toolCallBreakdown).map(([k, v]) => `\`${k}\`: ${v}`).join(' · ') || '—'} |`,
  );

  lines.push('', '## 3. Breakdown by Question Category', '');
  lines.push('| Category | Qs | Hit@5 | Recall@5 | MRR | Evidence Recall | Answer Acc. |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const cat of CATEGORY_ORDER) {
    const entry = report.byCategory[cat];
    if (!entry) continue;
    lines.push(
      `| ${cat} | ${entry.retrieval.count} | ${pct(entry.retrieval.hitAt5)} | ${pct(entry.retrieval.recallAt5)} | ${pct(entry.retrieval.mrr)} | ${pct(entry.evidenceRecall)} | ${pct(entry.answerAccuracy)} |`,
    );
  }

  // Highlight successful multi-step query rewrites
  const rewrites = report.results.filter((r) => r.multiStepRewrite && r.hitAt5 > 0).slice(0, 8);
  if (rewrites.length > 0) {
    lines.push('', '## 4. Successful Multi-Step Query Rewrite Trajectories', '');
    for (const r of rewrites) {
      lines.push(
        `- **\`${r.questionId}\`** [${r.docId}]: Gold \`${r.goldPages.map((p) => `p.${p}`).join(', ')}\` → Cited \`${r.citedPages.map((p) => `p.${p}`).join(', ')}\` | QA: **${r.answerGrade.passed ? 'PASS' : 'FAIL'}** (${r.answerGrade.reason})`,
      );
      lines.push(`  - Rewrites: ${r.searchQueries.map((q) => `\`${q}\``).join(' → ')}`);
    }
  }

  const misses = report.results
    .filter((r) => (r.unanswerable ? !r.abstained : r.recallAt5 < 1 || !r.answerGrade.passed))
    .slice(0, 12);
  if (misses.length > 0) {
    lines.push('', `## 5. Failure & Partial Analysis (Top ${misses.length})`, '');
    for (const r of misses) {
      lines.push(
        `- **\`${r.questionId}\`** [${r.docId} · ${r.category}]: ${r.question}\n  - Gold: \`${r.goldPages.map((p) => `p.${p}`).join(', ') || 'UNANSWERABLE'}\` | Cited: \`${r.citedPages.map((p) => `p.${p}`).join(', ') || 'NONE'}\` | Evidence: \`${r.evidencePages.map((p) => `p.${p}`).join(', ') || 'NONE'}\`\n  - QA (${r.answerGrade.method}): **${r.answerGrade.passed ? 'PASS' : 'FAIL'}** (${r.answerGrade.reason})${r.debug ? `\n  - Trace: \`${r.debug}\`` : ''}`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}
