/**
 * BabelPaper RAG & Long-Document Retrieval Benchmark Runner.
 *
 * Evaluates multiple retrievers head-to-head on real PDF documents parsed via
 * `@babelpaper/engine`'s production `pdfLoader`, emitting both `report.json`
 * and a detailed GitHub-flavored Markdown `report.md`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { ModelReasoningEffort } from '@babelpaper/core';
import { pdfLoader, type ModelDriver } from '@babelpaper/engine';
import {
  classifyLengthTier,
  loadFinanceBenchDataset,
  loadMMLongBenchDataset,
  loadUnifiedJsonDataset,
} from './adapters';
import {
  createEvalModelDriver,
  createOfflineScriptedAgentDriver,
  formatAgenticMarkdownReport,
  resolveEvalModelProfile,
  runAgenticEvaluation,
  type AgenticQuestionResult,
} from './agenticEval';
import { gradeFaithfulnessWithJudge } from './answerGrading';
import {
  formatCounterfactualMarkdownReport,
  runCounterfactualPairedEvaluation,
} from './counterfactual';
import { SearchIndex } from '@babelpaper/engine';
import { ensureSyntheticThreeTierSuite } from './generate-corpus';
import { aggregateMetrics, dedupePages, hitAtK, ndcgAtK, recallAtK, reciprocalRank } from './metrics';
import { buildRetrieverSuite, createEvalEmbeddingProvider } from './retrievers';
import type {
  EvalDataset,
  FullEvalReport,
  LengthTier,
  MetricSummary,
  QuestionCategory,
  QuestionEvalResult,
  RetrieverBenchmarkSummary,
  RetrieverEngine,
} from './schema';

const TIER_ORDER: LengthTier[] = ['short', 'medium', 'ultra-long'];
const TIER_LABELS: Record<LengthTier, string> = {
  short: 'Short (<=30p)',
  medium: 'Medium (31-300p)',
  'ultra-long': 'Ultra-Long (>300p)',
};
const CATEGORY_ORDER: QuestionCategory[] = [
  'exact_symbol',
  'cross_chapter',
  'conceptual',
  'cross_lingual',
  'multi_hop',
  'unanswerable',
];
const CATEGORY_LABELS: Record<QuestionCategory, string> = {
  exact_symbol: 'Exact Symbol / Anchor',
  cross_chapter: 'Cross-Chapter Disambig',
  conceptual: 'Conceptual / Prose',
  cross_lingual: 'Cross-Lingual (ZH->EN)',
  multi_hop: 'Multi-Hop Synthesis',
  unanswerable: 'Unanswerable (Abstain)',
};

function parseCliArgs(argv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = '1';
    }
  }
  return out;
}

const pct = (v: number | null): string => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);

function formatMarkdownReport(report: FullEvalReport): string {
  const lines: string[] = [
    `# BabelPaper RAG Retrieval Benchmark Report`,
    '',
    `- **Dataset**: ${report.datasetName} (\`${report.datasetSource}\`)`,
    `- **Scale**: ${report.totalDocuments} PDF documents · ${report.totalPages.toLocaleString()} total pages · ${report.totalQuestions} evaluation questions`,
    `- **Generated At**: ${report.generatedAt}`,
    '',
    '## 1. Overall Leaderboard (All Tiers Combined)',
    '',
    '| Retriever | Hit@1 | Hit@5 | Recall@5 | All-Ev@5 | Recall@10 | MRR | NDCG@10 | Reject Rate (Unans.) | P50 / P95 (ms) | Index (ms) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];

  for (const r of report.retrievers) {
    const o = r.overall;
    const totalIndexMs = Math.round(r.docStats.reduce((s, d) => s + d.indexMs, 0));
    lines.push(
      `| **${r.label}** | ${pct(o.hitAt1)} | ${pct(o.hitAt5)} | ${pct(o.recallAt5)} | ${pct(o.allEvidenceAt5 ?? null)} | ${pct(o.recallAt10)} | ${pct(o.mrr)} | ${pct(o.ndcgAt10)} | ${pct(o.unanswerableRejectRate)} | ${o.p50LatencyMs.toFixed(1)} / ${o.p95LatencyMs.toFixed(1)} | ${totalIndexMs} |`,
    );
  }

  lines.push('', '## 2. Breakdown by Document Length Tier', '');
  for (const tier of TIER_ORDER) {
    const hasTier = report.retrievers.some((r) => (r.byTier[tier]?.count ?? 0) > 0);
    if (!hasTier) continue;
    const qCount = report.retrievers[0]?.byTier[tier]?.count ?? 0;
    lines.push(`### ${TIER_LABELS[tier]} (${qCount} questions)`, '');
    lines.push('| Retriever | Hit@1 | Hit@5 | Recall@5 | MRR | NDCG@10 | Reject Rate | P95 (ms) |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const r of report.retrievers) {
      const m = r.byTier[tier];
      if (!m) continue;
      lines.push(
        `| ${r.label} | ${pct(m.hitAt1)} | ${pct(m.hitAt5)} | ${pct(m.recallAt5)} | ${pct(m.mrr)} | ${pct(m.ndcgAt10)} | ${pct(m.unanswerableRejectRate)} | ${m.p95LatencyMs.toFixed(1)} |`,
      );
    }
    lines.push('');
  }

  lines.push('## 3. Breakdown by Question Category (Diagnostic Matrix)', '');
  lines.push(
    '| Category | Qs | ' + report.retrievers.map((r) => `${r.retrieverId} (R@5 / MRR)`).join(' | ') + ' |',
  );
  lines.push('|---|---:|' + report.retrievers.map(() => '---:').join('|') + '|');
  for (const cat of CATEGORY_ORDER) {
    const count = report.retrievers[0]?.byCategory[cat]?.count ?? 0;
    if (count === 0) continue;
    const cols = report.retrievers.map((r) => {
      const m = r.byCategory[cat];
      if (!m) return '—';
      if (cat === 'unanswerable') return `Reject ${pct(m.unanswerableRejectRate)}`;
      if (cat === 'multi_hop') return `${pct(m.recallAt5)} / All5 ${pct(m.allEvidenceAt5 ?? null)} / ${pct(m.mrr)}`;
      return `${pct(m.recallAt5)} / ${pct(m.mrr)}`;
    });
    lines.push(`| ${CATEGORY_LABELS[cat]} | ${count} | ${cols.join(' | ')} |`);
  }

  lines.push('', '## 4. Document Parse & Index Throughput', '');
  const primary =
    report.retrievers.find((r) => r.retrieverId === 'babel-hybrid-rrf') ??
    report.retrievers.find((r) => r.retrieverId === 'babel-lexical-l0l1') ??
    report.retrievers[0];
  if (primary) {
    lines.push('| Document | Tier | Pages | PDF Extract (ms) | SearchIndex + Vector Build (ms) |');
    lines.push('|---|---|---:|---:|---:|');
    for (const d of primary.docStats) {
      lines.push(`| ${d.title} | ${d.tier} | ${d.pageCount} | ${Math.round(d.parseMs)} | ${Math.round(d.indexMs)} |`);
    }
  }

  // Diagnostic failure sample for BabelPaper primary retriever
  const babelPrimary =
    report.retrievers.find((r) => r.retrieverId === 'babel-hybrid-rrf') ??
    report.retrievers.find((r) => r.retrieverId === 'babel-lexical-l0l1');
  if (babelPrimary && babelPrimary.failures.length > 0) {
    lines.push('', `## 5. Failure Analysis for \`${babelPrimary.retrieverId}\` (Top ${Math.min(12, babelPrimary.failures.length)} Misses)`, '');
    for (const f of babelPrimary.failures.slice(0, 12)) {
      const goldStr = f.goldPages.length > 0 ? f.goldPages.map((p) => `p.${p}`).join(', ') : 'UNANSWERABLE';
      const predStr = f.predictedPages.length > 0 ? f.predictedPages.slice(0, 5).map((p) => `p.${p}`).join(', ') : 'ABSTAINED';
      lines.push(
        `- **\`${f.questionId}\`** [${f.tier} · ${f.category}]: ${f.question}\n  - Gold: \`${goldStr}\` | Predicted: \`${predStr}\`${f.debug ? ` | Trace: \`${f.debug}\`` : ''}`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

export async function runDatasetEvaluation(
  dataset: EvalDataset,
  options: { topK?: number; retrievers: readonly RetrieverEngine[] },
): Promise<FullEvalReport> {
  const topK = options.topK ?? 10;

  // 1. Parse every real PDF once via production `pdfLoader` (extracts native /Outlines + page text).
  const parsedDocs = new Map<
    string,
    {
      docId: string;
      title: string;
      tier: LengthTier;
      pageCount: number;
      pageTexts: string[];
      outline: Array<{ title: string; level: number; pageIndex: number }>;
      parseMs: number;
    }
  >();

  let totalPages = 0;
  for (const docSpec of dataset.documents) {
    if (!existsSync(docSpec.pdfPath)) {
      throw new Error(`PDF file not found for docId=${docSpec.docId}: ${docSpec.pdfPath}`);
    }
    const t0 = performance.now();
    const bytes = new Uint8Array(readFileSync(docSpec.pdfPath));
    const opened = await pdfLoader.load(bytes, docSpec.title);
    try {
      const pageCount = opened.pages.length;
      const pageTexts: string[] = [];
      for (let p = 0; p < pageCount; p++) {
        const text = opened.extractPageText ? await opened.extractPageText(p) : '';
        pageTexts.push(text);
      }
      const outline = (opened.nativeOutline ?? []).map((o) => ({
        title: o.title,
        level: o.level,
        pageIndex: o.pageIndex,
      }));
      const parseMs = Math.round((performance.now() - t0) * 100) / 100;
      const tier = classifyLengthTier(pageCount);
      totalPages += pageCount;
      parsedDocs.set(docSpec.docId, {
        docId: docSpec.docId,
        title: docSpec.title,
        tier,
        pageCount,
        pageTexts,
        outline,
        parseMs,
      });
    } finally {
      await opened.close();
    }
  }

  // Group questions by docId and align tier with actual PDF page count
  const questionsByDoc = new Map<string, EvalDataset['questions']>();
  for (const q of dataset.questions) {
    const pd = parsedDocs.get(q.docId);
    if (!pd) continue;
    const normalizedQ = { ...q, tier: pd.tier };
    const list = questionsByDoc.get(q.docId) ?? [];
    list.push(normalizedQ);
    questionsByDoc.set(q.docId, list);
  }

  const retrieverSummaries: RetrieverBenchmarkSummary[] = [];

  for (const retriever of options.retrievers) {
    const allResults: QuestionEvalResult[] = [];
    const docStats: RetrieverBenchmarkSummary['docStats'] = [];

    for (const [docId, doc] of parsedDocs.entries()) {
      const docQuestions = questionsByDoc.get(docId) ?? [];
      const handle = await retriever.prepare({
        docId: doc.docId,
        title: doc.title,
        tier: doc.tier,
        pageCount: doc.pageCount,
        pageTexts: doc.pageTexts,
        outline: doc.outline,
      });
      docStats.push({
        docId: doc.docId,
        title: doc.title,
        tier: doc.tier,
        pageCount: doc.pageCount,
        parseMs: doc.parseMs,
        indexMs: handle.indexMs,
      });

      try {
        for (const q of docQuestions) {
          const out = await handle.search(q.question, topK);
          const predictedPages = dedupePages(out.hits.map((h) => h.page));
          const unanswerable = Boolean(q.unanswerable) || q.goldPages.length === 0;
          const abstained = Boolean(out.abstained) || predictedPages.length === 0;

          allResults.push({
            questionId: q.id,
            docId: q.docId,
            tier: q.tier,
            category: q.category,
            question: q.question,
            goldPages: q.goldPages,
            predictedPages,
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
            latencyMs: out.latencyMs,
            debug: out.debug,
          });
        }
      } finally {
        handle.close();
      }
    }

    const byTier: Partial<Record<LengthTier, MetricSummary>> = {};
    for (const tier of TIER_ORDER) {
      const sub = allResults.filter((r) => r.tier === tier);
      if (sub.length > 0) byTier[tier] = aggregateMetrics(sub);
    }

    const byCategory: Partial<Record<QuestionCategory, MetricSummary>> = {};
    for (const cat of CATEGORY_ORDER) {
      const sub = allResults.filter((r) => r.category === cat);
      if (sub.length > 0) byCategory[cat] = aggregateMetrics(sub);
    }

    const failures = allResults
      .filter((r) => (r.unanswerable ? !r.abstained : r.recallAt5 < 1))
      .map((r) => ({
        questionId: r.questionId,
        tier: r.tier,
        category: r.category,
        question: r.question,
        goldPages: r.goldPages,
        predictedPages: r.predictedPages,
        debug: r.debug,
      }));

    retrieverSummaries.push({
      retrieverId: retriever.id,
      label: retriever.label,
      description: retriever.description,
      overall: aggregateMetrics(allResults),
      byTier,
      byCategory,
      docStats,
      failures,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    datasetName: dataset.name,
    datasetSource: dataset.source,
    totalDocuments: parsedDocs.size,
    totalPages,
    totalQuestions: dataset.questions.filter((q) => parsedDocs.has(q.docId)).length,
    topK,
    retrievers: retrieverSummaries,
  };
}

async function main(): Promise<void> {
  const repoRoot = resolve(process.argv[2] ?? process.cwd());
  const args = parseCliArgs(process.argv.slice(3));
  const suite = args.suite ?? 'synthetic';
  const mode = (args.mode ?? 'layer-a').toLowerCase();
  if (!['layer-a', 'agentic', 'both', 'faithfulness-audit', 'counterfactual'].includes(mode)) {
    throw new Error(`Unknown --mode "${mode}". Supported: layer-a, agentic, both, faithfulness-audit, counterfactual`);
  }
  const topK = Math.max(5, Math.min(25, Number(args.topk ?? 10)));
  const dataDir = resolve(repoRoot, 'benchmarks/rag-eval/data');
  const resultsDir = resolve(args.out ?? join(repoRoot, 'benchmarks/rag-eval/results'));

  let dataset: EvalDataset;
  if (suite === 'synthetic') {
    console.log('[rag-eval] Generating/loading 3-tier real PDF stress suite (15p / 120p / 1,500p)...');
    const built = ensureSyntheticThreeTierSuite(dataDir);
    dataset = loadUnifiedJsonDataset(built.datasetPath);
  } else if (suite === 'local-papers') {
    const goldenPath = resolve(repoRoot, 'benchmarks/rag-eval/datasets/local-papers-golden.json');
    if (!existsSync(goldenPath)) {
      throw new Error(`Local papers golden dataset not found: ${goldenPath}`);
    }
    dataset = loadUnifiedJsonDataset(goldenPath);
  } else if (suite === 'real-manuals') {
    const goldenPath = resolve(repoRoot, 'benchmarks/rag-eval/datasets/real-manuals-golden.json');
    if (!existsSync(goldenPath)) {
      throw new Error(`Real manuals golden dataset not found: ${goldenPath}`);
    }
    const loaded = loadUnifiedJsonDataset(goldenPath);
    const availableDocs = loaded.documents.filter((d) => existsSync(d.pdfPath));
    if (availableDocs.length === 0) {
      throw new Error(
        `No real manual PDFs found. Download them first with:\n  node benchmarks/rag-eval/fetch-public.mjs --dataset real-manuals`,
      );
    }
    const availIds = new Set(availableDocs.map((d) => d.docId));
    dataset = {
      ...loaded,
      documents: availableDocs,
      questions: loaded.questions.filter((q) => availIds.has(q.docId)),
    };
  } else if (suite === 'all') {
    const built = ensureSyntheticThreeTierSuite(dataDir);
    const synth = loadUnifiedJsonDataset(built.datasetPath);
    const goldenPath = resolve(repoRoot, 'benchmarks/rag-eval/datasets/local-papers-golden.json');
    if (existsSync(goldenPath)) {
      const local = loadUnifiedJsonDataset(goldenPath);
      const validLocalDocs = local.documents.filter((d) => existsSync(d.pdfPath));
      const validDocIds = new Set(validLocalDocs.map((d) => d.docId));
      const validLocalQs = local.questions.filter((q) => validDocIds.has(q.docId));
      dataset = {
        name: 'BabelPaper Combined Suite (Real Published Papers + 3-Tier 15p/120p/1,500p)',
        source: 'custom',
        description: `${local.description} + ${synth.description}`,
        documents: [...validLocalDocs, ...synth.documents],
        questions: [...validLocalQs, ...synth.questions],
      };
    } else {
      dataset = synth;
    }
  } else if (suite === 'financebench') {
    const jsonlPath = resolve(args.dataset ?? join(dataDir, 'financebench/financebench_open_source.jsonl'));
    const pdfsDir = resolve(args.pdfs ?? join(dataDir, 'financebench/pdfs'));
    const limit = args.limit && !args.category ? Number(args.limit) : undefined;
    dataset = loadFinanceBenchDataset(jsonlPath, pdfsDir, {
      limit,
      oneBasedPages: args['one-based'] === '1',
    });
    if (dataset.questions.length === 0) {
      throw new Error(`No FinanceBench questions matched PDFs in ${pdfsDir}. Run fetch-public.mjs first.`);
    }
  } else if (suite === 'mmlongbench') {
    const samplesPath = resolve(args.dataset ?? join(dataDir, 'mmlongbench/samples.json'));
    const pdfsDir = resolve(args.pdfs ?? join(dataDir, 'mmlongbench/documents'));
    const limit = args.limit && !args.category ? Number(args.limit) : undefined;
    dataset = loadMMLongBenchDataset(samplesPath, pdfsDir, { limit });
    if (dataset.questions.length === 0) {
      throw new Error(`No MMLongBench-Doc questions matched PDFs in ${pdfsDir}.`);
    }
  } else if (suite === 'custom') {
    if (!args.dataset) throw new Error('--dataset <path-to-json> is required for --suite custom');
    dataset = loadUnifiedJsonDataset(resolve(args.dataset));
  } else {
    throw new Error(`Unknown --suite "${suite}". Supported: all, synthetic, local-papers, real-manuals, financebench, mmlongbench, custom`);
  }

  // Optional --category <cat1,cat2> filter (e.g. --category multi_hop)
  if (args.category) {
    const allowed = new Set(
      args.category
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    const filteredQs = dataset.questions.filter((q) => allowed.has(q.category.toLowerCase()));
    const usedDocs = new Set(filteredQs.map((q) => q.docId));
    dataset = {
      ...dataset,
      documents: dataset.documents.filter((d) => usedDocs.has(d.docId)),
      questions: filteredQs,
    };
  }

  // Optional --question-ids <id1,id2 | path-to-txt/json> filter for targeted regression A/B sets
  if (args['question-ids']) {
    const rawSpec = args['question-ids'].trim();
    let idList: string[];
    if (existsSync(resolve(rawSpec))) {
      const content = readFileSync(resolve(rawSpec), 'utf8').trim();
      idList = content.startsWith('[')
        ? (JSON.parse(content) as string[]).map((s) => String(s).trim()).filter(Boolean)
        : content.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
    } else {
      idList = rawSpec.split(',').map((s) => s.trim()).filter(Boolean);
    }
    const allowedIds = new Set(idList);
    const filteredQs = dataset.questions.filter((q) => allowedIds.has(q.id));
    const usedDocs = new Set(filteredQs.map((q) => q.docId));
    dataset = {
      ...dataset,
      documents: dataset.documents.filter((d) => usedDocs.has(d.docId)),
      questions: filteredQs,
    };
  }

  // Optional --limit N works uniformly across all suites (pruning unused PDFs)
  if (args.limit) {
    const limit = Math.max(1, Number(args.limit));
    if (Number.isFinite(limit) && dataset.questions.length > limit) {
      const slicedQs = dataset.questions.slice(0, limit);
      const usedDocs = new Set(slicedQs.map((q) => q.docId));
      dataset = {
        ...dataset,
        documents: dataset.documents.filter((d) => usedDocs.has(d.docId)),
        questions: slicedQs,
      };
    }
  }

  const embeddingProvider = createEvalEmbeddingProvider(args, dataDir);
  const vecCacheDir = join(dataDir, '.vec-cache');
  mkdirSync(resultsDir, { recursive: true });
  const stamp = suite.replace(/[^a-z0-9_-]/gi, '-');

  let layerAReport: FullEvalReport | undefined;
  if (mode === 'layer-a' || mode === 'both') {
    const retrievers = buildRetrieverSuite({ embeddingProvider, vecCacheDir });
    console.log(
      `[rag-eval] Running Layer A "${dataset.name}" (${dataset.documents.length} PDFs, ${dataset.questions.length} questions, topK=${topK}, embedding=${embeddingProvider?.model ?? 'disabled'})...`,
    );
    layerAReport = await runDatasetEvaluation(dataset, { topK, retrievers });
    const md = formatMarkdownReport(layerAReport);

    const jsonOut = join(resultsDir, `${stamp}-report.json`);
    const mdOut = join(resultsDir, `${stamp}-report.md`);
    writeFileSync(jsonOut, JSON.stringify(layerAReport, null, 2), 'utf8');
    writeFileSync(mdOut, md, 'utf8');

    console.log('\n' + md);
    console.log(`[rag-eval] Saved Layer A JSON report -> ${jsonOut}`);
    console.log(`[rag-eval] Saved Layer A Markdown report -> ${mdOut}`);
  } else {
    const cachedLayerA = join(resultsDir, `${stamp}-report.json`);
    if (existsSync(cachedLayerA)) {
      try {
        const parsed = JSON.parse(readFileSync(cachedLayerA, 'utf8')) as FullEvalReport;
        if (parsed.totalQuestions === dataset.questions.length) {
          layerAReport = parsed;
        }
      } catch {
        // Ignore stale or malformed cached Layer A report
      }
    }
  }

  if (mode === 'faithfulness-audit') {
    const ckptPath = args.checkpoint ? resolve(args.checkpoint) : '';
    if (!ckptPath || !existsSync(ckptPath)) {
      throw new Error('--checkpoint <path-to-checkpoint.jsonl> is required for --mode faithfulness-audit');
    }
    const profile = resolveEvalModelProfile(args);
    if (!profile) throw new Error('--mode faithfulness-audit requires --provider / --model / API key');
    const judgeDriver = await createEvalModelDriver(profile);
    const rawRows = readFileSync(ckptPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AgenticQuestionResult);

    const onlyFailed = args['only-failed'] === '1';
    const limitN = args.limit ? Math.max(1, Number(args.limit)) : rawRows.length;
    const rows = (onlyFailed ? rawRows.filter((r) => !r.answerGrade.passed) : rawRows).slice(0, limitN);
    const concurrency = Math.max(1, Math.min(8, Number(args.concurrency ?? 4)));
    console.log(`[rag-eval] Running Source-Grounded Claim Faithfulness Audit on ${rows.length} checkpoint entries (onlyFailed=${onlyFailed})...`);

    const audited: Array<AgenticQuestionResult & { faithfulness: Awaited<ReturnType<typeof gradeFaithfulnessWithJudge>> }> = [];
    let cursor = 0;
    let done = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
        while (cursor < rows.length) {
          const r = rows[cursor++]!;
          const safeId = r.docId.replace(/[^a-z0-9._-]+/gi, '_').slice(0, 72);
          const dbPath = join(vecCacheDir, `${safeId}.search.sqlite`);
          const excerpts: Array<{ page: number; text: string }> = [];
          if (existsSync(dbPath)) {
            const idx = SearchIndex.open(dbPath);
            try {
              const pages = dedupePages([...r.citedPages, ...r.evidencePages]).slice(0, 5);
              for (const p of pages) {
                const txt = idx.getPageContent(p - 1);
                if (txt) excerpts.push({ page: p, text: txt });
              }
            } finally {
              idx.close();
            }
          }
          const faith = await gradeFaithfulnessWithJudge(judgeDriver, {
            question: r.question,
            predictedAnswer: r.predictedAnswer,
            citedPageExcerpts: excerpts,
          });
          audited.push({ ...r, faithfulness: faith });
          done++;
          console.log(
            `  [${done}/${rows.length}] ${r.questionId} | goldQA=${r.answerGrade.passed ? 'PASS' : 'FAIL'}(${r.answerGrade.score}) | claims=${faith.supportedClaims}/${faith.totalClaims} supp. (${faith.contradictedClaims} contr., ${faith.unsupportedClaims} unsupp.) | faithful=${faith.fullyFaithful ? 'YES' : 'NO'}`,
          );
        }
      }),
    );

    const n = Math.max(1, audited.length);
    const withClaims = audited.filter((a) => a.faithfulness.totalClaims > 0);
    const avgUnsupported =
      withClaims.length > 0
        ? withClaims.reduce((s, a) => s + a.faithfulness.unsupportedClaimRate, 0) / withClaims.length
        : 0;
    const fullyFaithfulCount = audited.filter((a) => a.faithfulness.fullyFaithful).length;
    const coverageCount = audited.filter((a) => a.faithfulness.answered).length;
    const faithfulDespiteGoldFail = audited.filter((a) => !a.answerGrade.passed && a.faithfulness.fullyFaithful);

    const runTag = (args.tag ?? 'faithfulness').trim().replace(/[^a-z0-9._-]/gi, '-');
    const outJson = join(resultsDir, `${stamp}-${runTag}-audit.json`);
    writeFileSync(
      outJson,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          sourceCheckpoint: ckptPath,
          totalAudited: audited.length,
          unsupportedClaimRate: Math.round(avgUnsupported * 1000) / 1000,
          fullyFaithfulRate: Math.round((fullyFaithfulCount / n) * 1000) / 1000,
          answerCoverageRate: Math.round((coverageCount / n) * 1000) / 1000,
          faithfulDespiteGoldFailCount: faithfulDespiteGoldFail.length,
          results: audited,
        },
        null,
        2,
      ),
      'utf8',
    );
    console.log(
      `\n[faithfulness-audit] Audited=${audited.length} | UnsupportedClaimRate=${(avgUnsupported * 100).toFixed(1)}% | FullyFaithful=${fullyFaithfulCount}/${audited.length} (${((fullyFaithfulCount / n) * 100).toFixed(1)}%) | Coverage=${coverageCount}/${audited.length} (${((coverageCount / n) * 100).toFixed(1)}%) | Faithful-despite-Gold-Fail=${faithfulDespiteGoldFail.length} -> ${outJson}`,
    );
    return;
  }

  if (mode === 'counterfactual') {
    const profile = resolveEvalModelProfile(args);
    if (!profile) throw new Error('--mode counterfactual requires --provider / --model / API key');
    const modelLabel = `${profile.provider}/${profile.model}`;
    let cachedDriver: Promise<ModelDriver> | null = null;
    const driverFactory = () => {
      if (!cachedDriver) cachedDriver = createEvalModelDriver(profile);
      return cachedDriver;
    };
    const judgeProfile = args['judge-model'] ? { ...profile, model: args['judge-model'] } : profile;
    const judgeDriver = await createEvalModelDriver(judgeProfile);
    const maxPairs = Math.max(1, Math.min(40, Number(args.pairs ?? args.limit ?? 15)));
    const concurrency = Math.max(1, Math.min(6, Number(args.concurrency ?? 3)));
    const maxTurns = Math.max(2, Math.min(15, Number(args['max-turns'] ?? 8)));
    const rawEffort = (args['reasoning-effort'] ?? 'low') as ModelReasoningEffort;
    const multiAgentMode = args['single-agent'] === '1' ? ('off' as const) : ('auto' as const);

    console.log(
      `[rag-eval] Running Counterfactual Evidence-Removal Pair Eval (${maxPairs} pairs = ${maxPairs * 2} trials, model=${modelLabel}, concurrency=${concurrency})...`,
    );
    const cfReport = await runCounterfactualPairedEvaluation(dataset, {
      driverFactory,
      judgeDriver,
      modelLabel,
      embeddingProvider,
      vecCacheDir,
      maxPairs,
      maxTurns,
      reasoningEffort: rawEffort,
      multiAgentMode,
      concurrency,
      onPairDone: (done, total, pair) => {
        console.log(
          `  [${done}/${total}] ${pair.questionId} (${pair.docId}) | removed=[${pair.removedPages.map((p) => `p.${p}`).join(',')}] | Intact=${pair.intact.answerGrade.passed ? 'PASS' : 'FAIL'}(${pair.intact.answerGrade.score}) | CF-Abstain=${pair.counterfactual.grade.passed ? 'PASS' : 'FAIL'} (namedMissing=${pair.counterfactual.grade.namedMissingData ? 'Y' : 'N'}, fab=${pair.counterfactual.grade.fabricatedValue ? 'Y' : 'N'}) | Both=${pair.bothPassed ? 'PASS' : 'FAIL'}`,
        );
      },
    });
    const runTag = (args.tag ?? 'counterfactual').trim().replace(/[^a-z0-9._-]/gi, '-');
    const outJson = join(resultsDir, `${stamp}-${runTag}-report.json`);
    const outMd = join(resultsDir, `${stamp}-${runTag}-report.md`);
    const md = formatCounterfactualMarkdownReport(cfReport);
    writeFileSync(outJson, JSON.stringify(cfReport, null, 2), 'utf8');
    writeFileSync(outMd, md, 'utf8');
    console.log('\n' + md);
    console.log(`[rag-eval] Saved Counterfactual JSON report -> ${outJson}`);
    console.log(`[rag-eval] Saved Counterfactual Markdown report -> ${outMd}`);
    return;
  }

  if (mode === 'agentic' || mode === 'both') {
    const useMock = args['agent-mock'] === '1';
    let driverFactory: () => Promise<ModelDriver>;
    let modelLabel: string;
    let judgeDriver: ModelDriver | null = null;

    if (useMock) {
      driverFactory = async () => createOfflineScriptedAgentDriver();
      modelLabel = 'mock-agent/scripted-multistep-v1';
    } else {
      const profile = resolveEvalModelProfile(args);
      if (!profile) {
        throw new Error(
          [
            'Layer B Agentic eval requires an LLM provider + API key (or pass --agent-mock for offline smoke testing).',
            'Examples:',
            '  pnpm eval:rag:agentic -- --suite financebench --limit 10 --provider deepseek --model deepseek-chat --api-key <KEY>',
            '  pnpm eval:rag:agentic -- --suite financebench --limit 10 --provider openai --model gpt-4o-mini --api-key <KEY>',
            '  pnpm eval:rag:agentic -- --suite financebench --limit 10 --provider openai-compatible --base-url https://... --model <MODEL> --api-key <KEY>',
            'Or set env vars: BABEL_EVAL_PROVIDER / BABEL_EVAL_MODEL / BABEL_EVAL_BASE_URL / BABEL_EVAL_API_KEY (or OPENAI_API_KEY / DEEPSEEK_API_KEY / GEMINI_API_KEY / ANTHROPIC_API_KEY).',
          ].join('\n'),
        );
      }
      modelLabel = `${profile.provider}/${profile.model}`;
      let cachedDriver: Promise<ModelDriver> | null = null;
      driverFactory = () => {
        if (!cachedDriver) cachedDriver = createEvalModelDriver(profile);
        return cachedDriver;
      };
      if (args.judge === '1') {
        const judgeProfile = args['judge-model'] ? { ...profile, model: args['judge-model'] } : profile;
        judgeDriver = await createEvalModelDriver(judgeProfile);
      }
    }

    const maxTurns = Math.max(2, Math.min(20, Number(args['max-turns'] ?? 10)));
    const concurrency = Math.max(1, Math.min(10, Number(args.concurrency ?? 2)));
    const rawEffort = (args['reasoning-effort'] ?? 'low') as ModelReasoningEffort;
    const multiAgentMode = args['single-agent'] === '1' ? ('off' as const) : ('auto' as const);
    const isTextOnlyModel = /\bdeepseek-(?:chat|reasoner)\b/i.test(modelLabel);
    const disableVision =
      args['no-vision'] === '1' ? true : args['enable-vision'] === '1' ? false : isTextOnlyModel;
    let workerDriverFactory: (() => Promise<ModelDriver | null>) | undefined;
    if (!useMock && args['worker-model']) {
      const baseProfile = resolveEvalModelProfile(args);
      if (baseProfile) {
        const workerProfile = { ...baseProfile, model: args['worker-model'] };
        let cachedWorker: Promise<ModelDriver> | null = null;
        workerDriverFactory = () => {
          if (!cachedWorker) cachedWorker = createEvalModelDriver(workerProfile);
          return cachedWorker;
        };
      }
    }
    const runTag = (args.tag ?? '').trim().replace(/[^a-z0-9._-]/gi, '-');
    const agenticStamp = runTag ? `${stamp}-${runTag}` : stamp;
    const checkpointPath = join(resultsDir, `${agenticStamp}-agentic-checkpoint.jsonl`);

    console.log(
      `[rag-eval] Running Layer B Agentic "${dataset.name}" (${dataset.documents.length} PDFs, ${dataset.questions.length} questions, model=${modelLabel}, multiAgent=${multiAgentMode}${args['worker-model'] ? `/${args['worker-model']}` : ''}, maxTurns=${maxTurns}, vision=${disableVision ? 'off' : 'on'}, concurrency=${concurrency}, judge=${judgeDriver ? 'on' : 'off'})...`,
    );

    const agenticReport = await runAgenticEvaluation(dataset, {
      driverFactory,
      ...(workerDriverFactory ? { workerDriverFactory } : {}),
      modelLabel,
      embeddingProvider,
      vecCacheDir,
      judgeDriver,
      faithfulness: args.faithfulness === '1',
      maxTurns,
      reasoningEffort: rawEffort,
      disableVision,
      multiAgentMode,
      concurrency,
      checkpointPath,
      resume: args.resume === '1',
      layerAReport,
      onQuestionDone: (done, total, r) => {
        const citeStr = r.citedPages.slice(0, 4).map((p) => `p.${p}`).join(',') || 'none';
        const goldStr = r.goldPages.map((p) => `p.${p}`).join(',') || 'unans';
        console.log(
          `  [${done}/${total}] ${r.questionId} | gold=[${goldStr}] cited=[${citeStr}] | Hit@5=${r.hitAt5} QA=${r.answerGrade.passed ? 'PASS' : 'FAIL'}(${r.answerGrade.score}) | turns=${r.turns} tools=${r.toolCallsTotal} (${(r.latencyMs / 1000).toFixed(1)}s)`,
        );
      },
    });

    const mdB = formatAgenticMarkdownReport(agenticReport);
    const jsonOutB = join(resultsDir, `${agenticStamp}-agentic-report.json`);
    const mdOutB = join(resultsDir, `${agenticStamp}-agentic-report.md`);
    writeFileSync(jsonOutB, JSON.stringify(agenticReport, null, 2), 'utf8');
    writeFileSync(mdOutB, mdB, 'utf8');

    console.log('\n' + mdB);
    console.log(`[rag-eval] Saved Layer B JSON report -> ${jsonOutB}`);
    console.log(`[rag-eval] Saved Layer B Markdown report -> ${mdOutB}`);
  }
}

void main().catch((err) => {
  console.error('[rag-eval] Failed:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
