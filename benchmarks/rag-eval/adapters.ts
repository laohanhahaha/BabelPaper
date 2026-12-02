/**
 * Dataset adapters for public & local PDF RAG benchmarks:
 * 1. Unified BabelPaper JSON format (`loadUnifiedJsonDataset`)
 * 2. PatronusAI FinanceBench (`financebench_open_source.jsonl` / `.json`)
 * 3. EdinburghNLP MMLongBench-Doc (`samples.json`)
 *
 * All adapters resolve real PDF file paths cleanly and classify length tiers
 * (`short <= 30p`, `medium 31-300p`, `ultra-long > 300p`).
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { EvalDataset, EvalDocumentSpec, EvalQuestion, LengthTier, QuestionCategory } from './schema';

export function classifyLengthTier(pageCount: number): LengthTier {
  if (pageCount <= 30) return 'short';
  if (pageCount <= 300) return 'medium';
  return 'ultra-long';
}

function parsePageList(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    return [
      ...new Set(
        raw
          .map((n) => Math.trunc(Number(n)))
          .filter((n) => Number.isInteger(n) && n >= 1),
      ),
    ].sort((a, b) => a - b);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '[]') return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsePageList(parsed);
    } catch {
      // Fallback: extract integers from strings like "[1, 5, 12]" or "p.12, p.14"
    }
    const nums = [...trimmed.matchAll(/\d+/g)].map((m) => Number(m[0])).filter((n) => n >= 1);
    return [...new Set(nums)].sort((a, b) => a - b);
  }
  return [];
}

function parseJsonOrJsonl(filePath: string): unknown[] {
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function findPdfFile(pdfsDir: string, docName: string): string | null {
  const clean = docName.trim();
  const candidates = [
    join(pdfsDir, clean),
    clean.toLowerCase().endsWith('.pdf') ? join(pdfsDir, clean) : join(pdfsDir, `${clean}.pdf`),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/** Loads a standardized BabelPaper evaluation JSON suite. */
export function loadUnifiedJsonDataset(jsonPath: string): EvalDataset {
  const absPath = resolve(jsonPath);
  const baseDir = dirname(absPath);
  const raw = JSON.parse(readFileSync(absPath, 'utf8')) as EvalDataset;
  const documents: EvalDocumentSpec[] = (raw.documents ?? []).map((d) => ({
    ...d,
    pdfPath: isAbsolute(d.pdfPath) ? d.pdfPath : resolve(baseDir, d.pdfPath),
  }));
  return {
    ...raw,
    documents,
    questions: raw.questions ?? [],
  };
}

/**
 * Imports PatronusAI FinanceBench (`financebench_open_source.jsonl` or `.json`).
 * Note: FinanceBench stores 0-based `evidence_page_num` in some snapshots and
 * 1-based in others — pass `oneBasedPages` if your snapshot is already 1-based
 * (default false = standard PatronusAI 0-based `evidence_page_num`, converted to 1-based).
 */
export function loadFinanceBenchDataset(
  jsonlPath: string,
  pdfsDir: string,
  options: { limit?: number; oneBasedPages?: boolean; defaultTier?: LengthTier } = {},
): EvalDataset {
  const rows = parseJsonOrJsonl(jsonlPath) as Array<Record<string, unknown>>;
  const docsMap = new Map<string, EvalDocumentSpec>();
  const questions: EvalQuestion[] = [];
  const limit = options.limit ?? rows.length;
  const pageOffset = options.oneBasedPages ? 0 : 1;

  for (let i = 0; i < rows.length && questions.length < limit; i++) {
    const r = rows[i]!;
    const docName = String(r.doc_name ?? r.doc_id ?? '').trim();
    const question = String(r.question ?? '').trim();
    if (!docName || !question) continue;
    const pdfPath = findPdfFile(pdfsDir, docName);
    if (!pdfPath) continue;

    const evidenceArr = Array.isArray(r.evidence) ? (r.evidence as Array<Record<string, unknown>>) : [];
    const pages = [
      ...new Set(
        evidenceArr
          .map((e) => {
            const p = e.evidence_page_num ?? e.page_num ?? e.page;
            const n = Number(p);
            return Number.isFinite(n) ? Math.trunc(n) + pageOffset : NaN;
          })
          .filter((n) => Number.isInteger(n) && n >= 1),
      ),
    ].sort((a, b) => a - b);

    const docId = docName.replace(/\.pdf$/i, '');
    const tier = options.defaultTier ?? 'medium';
    if (!docsMap.has(docId)) {
      docsMap.set(docId, {
        docId,
        title: docId,
        pdfPath,
        tier,
        domain: 'finance',
      });
    }

    const category: QuestionCategory = pages.length === 0 ? 'unanswerable' : pages.length > 1 ? 'multi_hop' : 'conceptual';
    questions.push({
      id: String(r.financebench_id ?? `fb-${i + 1}`),
      docId,
      tier,
      category,
      question,
      goldPages: pages,
      goldAnswer: typeof r.answer === 'string' ? r.answer : undefined,
      unanswerable: pages.length === 0,
    });
  }

  return {
    name: 'FinanceBench (Public PDF Subset)',
    source: 'financebench',
    description: 'PatronusAI FinanceBench open-source corporate 10-K/10-Q PDF filings with exact evidence_page_num ground truth.',
    documents: [...docsMap.values()],
    questions,
  };
}

/**
 * Imports EdinburghNLP MMLongBench-Doc (`samples.json`).
 * Preserves multi-page `evidence_pages`, modality tags, and `Not answerable` flags.
 */
export function loadMMLongBenchDataset(
  samplesJsonPath: string,
  pdfsDir: string,
  options: { limit?: number } = {},
): EvalDataset {
  const rows = parseJsonOrJsonl(samplesJsonPath) as Array<Record<string, unknown>>;
  const docsMap = new Map<string, EvalDocumentSpec>();
  const questions: EvalQuestion[] = [];
  const limit = options.limit ?? rows.length;

  for (let i = 0; i < rows.length && questions.length < limit; i++) {
    const r = rows[i]!;
    const rawDoc = String(r.doc_id ?? '').trim();
    const question = String(r.question ?? '').trim();
    if (!rawDoc || !question) continue;
    const pdfPath = findPdfFile(pdfsDir, rawDoc);
    if (!pdfPath) continue;

    const docId = rawDoc.replace(/\.pdf$/i, '');
    const goldPages = parsePageList(r.evidence_pages);
    const answerStr = String(r.answer ?? '').trim();
    const unanswerable = goldPages.length === 0 || /^not\s+answerable$/i.test(answerStr);

    const tier: LengthTier = 'medium';
    if (!docsMap.has(docId)) {
      docsMap.set(docId, {
        docId,
        title: docId,
        pdfPath,
        tier,
        domain: 'general',
      });
    }

    const category: QuestionCategory = unanswerable
      ? 'unanswerable'
      : goldPages.length > 1
        ? 'multi_hop'
        : 'conceptual';

    questions.push({
      id: `mmlb-${i + 1}`,
      docId,
      tier,
      category,
      question,
      goldPages: unanswerable ? [] : goldPages,
      goldAnswer: answerStr || undefined,
      evidenceModality: typeof r.evidence_sources === 'string' ? r.evidence_sources : JSON.stringify(r.evidence_sources ?? ''),
      unanswerable,
    });
  }

  return {
    name: 'MMLongBench-Doc (Public PDF Subset)',
    source: 'mmlongbench-doc',
    description: 'EdinburghNLP MMLongBench-Doc multimodal long-PDF benchmark with single-page, multi-page, and unanswerable queries.',
    documents: [...docsMap.values()],
    questions,
  };
}
