/**
 * Unified schema for BabelPaper's multi-tier RAG & Long-Document Retrieval
 * Evaluation Suite (`benchmarks/rag-eval/`).
 *
 * Compatible with:
 * - Built-in 3-tier PDF stress suite (Short 15p / Medium 120p / Ultra-Long 1,500p)
 * - Real local academic papers (`samples/` / `参考论文/`)
 * - PatronusAI FinanceBench (`financebench_open_source.jsonl`)
 * - EdinburghNLP MMLongBench-Doc (`samples.json`)
 * - Custom user Golden Q&A JSON files
 */

export type LengthTier = 'short' | 'medium' | 'ultra-long';

export type QuestionCategory =
  | 'exact_symbol'
  | 'cross_chapter'
  | 'conceptual'
  | 'cross_lingual'
  | 'multi_hop'
  | 'unanswerable';

export interface EvalDocumentSpec {
  docId: string;
  title: string;
  /** Path to real PDF file (absolute or relative to dataset directory). */
  pdfPath: string;
  tier: LengthTier;
  domain: 'academic' | 'hardware' | 'systems' | 'finance' | 'general';
  /** Expected page count (informational; actual count is probed by pdf.js). */
  expectedPages?: number;
}

export interface EvalQuestion {
  id: string;
  docId: string;
  tier: LengthTier;
  category: QuestionCategory;
  question: string;
  /** 1-based ground-truth evidence page numbers. Empty array means unanswerable. */
  goldPages: number[];
  /** Optional reference answer or exact key value (e.g. `0x40013000`, `28.4 BLEU`). */
  goldAnswer?: string;
  /** Optional chapter/module hint (used only for analysis, never leaked to retrievers). */
  chapterHint?: string;
  /** Optional evidence modality metadata (e.g. `text`, `table`, `chart`, `figure`). */
  evidenceModality?: string;
  /** Explicit flag for anti-hallucination abstention questions. */
  unanswerable?: boolean;
}

export interface EvalDataset {
  name: string;
  source: 'synthetic-3tier' | 'local-papers' | 'real-manuals' | 'financebench' | 'mmlongbench-doc' | 'custom';
  description: string;
  documents: EvalDocumentSpec[];
  questions: EvalQuestion[];
}

export interface IndexedDocContext {
  docId: string;
  title: string;
  tier: LengthTier;
  pageCount: number;
  /** 0-based page texts extracted via real `pdfLoader`. */
  pageTexts: string[];
  /** Native PDF bookmark outline extracted via real `pdfLoader`. */
  outline: Array<{ title: string; level: number; pageIndex: number }>;
  /** Real indexing duration (ms) for this retriever. */
  indexMs: number;
}

export interface RetrievalHit {
  /** 1-based page number. */
  page: number;
  score: number;
  snippet?: string;
  channel?: string;
}

export interface RetrievalOutput {
  hits: RetrievalHit[];
  latencyMs: number;
  /** True when the retriever considers the query unsupported / below evidence threshold. */
  abstained?: boolean;
  /** Optional diagnostic trace (e.g. narrowed chapter range, extracted symbols). */
  debug?: string;
}

export interface RetrieverEngine {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  /** Indexes a parsed PDF document and returns a queryable handle. */
  prepare(doc: Omit<IndexedDocContext, 'indexMs'>): Promise<{
    indexMs: number;
    search(query: string, topK: number): Promise<RetrievalOutput>;
    close(): void;
  }>;
}

export interface QuestionEvalResult {
  questionId: string;
  docId: string;
  tier: LengthTier;
  category: QuestionCategory;
  question: string;
  goldPages: number[];
  predictedPages: number[];
  unanswerable: boolean;
  abstained: boolean;
  hitAt1: number;
  hitAt5: number;
  hitAt10: number;
  recallAt1: number;
  recallAt5: number;
  recallAt10: number;
  /** Fraction of answerable questions where ALL required gold evidence pages appear within Top-5. */
  allEvidenceAt5?: number;
  mrr: number;
  ndcgAt10: number;
  latencyMs: number;
  debug?: string;
}

export interface MetricSummary {
  count: number;
  answerableCount: number;
  unanswerableCount: number;
  hitAt1: number;
  hitAt5: number;
  hitAt10: number;
  recallAt1: number;
  recallAt5: number;
  recallAt10: number;
  /** Fraction of answerable questions where ALL required gold evidence pages appear within Top-5. */
  allEvidenceAt5?: number;
  mrr: number;
  ndcgAt10: number;
  /** Fraction of unanswerable queries correctly abstained (when unanswerableCount > 0). */
  unanswerableRejectRate: number | null;
  p50LatencyMs: number;
  p95LatencyMs: number;
}

export interface RetrieverBenchmarkSummary {
  retrieverId: string;
  label: string;
  description: string;
  overall: MetricSummary;
  byTier: Partial<Record<LengthTier, MetricSummary>>;
  byCategory: Partial<Record<QuestionCategory, MetricSummary>>;
  docStats: Array<{
    docId: string;
    title: string;
    tier: LengthTier;
    pageCount: number;
    parseMs: number;
    indexMs: number;
  }>;
  failures: Array<{
    questionId: string;
    tier: LengthTier;
    category: QuestionCategory;
    question: string;
    goldPages: number[];
    predictedPages: number[];
    debug?: string;
  }>;
}

export interface FullEvalReport {
  generatedAt: string;
  datasetName: string;
  datasetSource: EvalDataset['source'];
  totalDocuments: number;
  totalPages: number;
  totalQuestions: number;
  topK: number;
  retrievers: RetrieverBenchmarkSummary[];
}
