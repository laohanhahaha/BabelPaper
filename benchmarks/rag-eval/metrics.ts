/**
 * Standard Information Retrieval (IR) & Anti-Hallucination metrics for
 * multi-page PDF retrieval evaluation (aligned with BEIR / ViDoRe / MMLongBench).
 */

import type { MetricSummary, QuestionEvalResult } from './schema';

export function dedupePages(pages: readonly number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const p of pages) {
    if (!Number.isInteger(p) || p < 1 || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/** 1 if at least one gold page appears in top-K predictions, else 0. */
export function hitAtK(predicted: readonly number[], gold: readonly number[], k: number): number {
  if (gold.length === 0) return 0;
  const goldSet = new Set(gold);
  for (const p of predicted.slice(0, k)) {
    if (goldSet.has(p)) return 1;
  }
  return 0;
}

/** Fraction of ALL gold pages recovered within top-K predictions (crucial for multi-hop QA). */
export function recallAtK(predicted: readonly number[], gold: readonly number[], k: number): number {
  if (gold.length === 0) return 0;
  const goldSet = new Set(gold);
  let matched = 0;
  for (const p of dedupePages(predicted).slice(0, k)) {
    if (goldSet.has(p)) matched++;
  }
  return matched / goldSet.size;
}

/** Reciprocal rank of the FIRST relevant gold page in the ranked list. */
export function reciprocalRank(predicted: readonly number[], gold: readonly number[]): number {
  if (gold.length === 0) return 0;
  const goldSet = new Set(gold);
  const uniq = dedupePages(predicted);
  for (let i = 0; i < uniq.length; i++) {
    if (goldSet.has(uniq[i]!)) return 1 / (i + 1);
  }
  return 0;
}

/** Binary-relevance NDCG@K (primary metric on ViDoRe & BEIR). */
export function ndcgAtK(predicted: readonly number[], gold: readonly number[], k: number): number {
  if (gold.length === 0) return 0;
  const goldSet = new Set(gold);
  const uniq = dedupePages(predicted).slice(0, k);
  let dcg = 0;
  for (let i = 0; i < uniq.length; i++) {
    if (goldSet.has(uniq[i]!)) {
      dcg += 1 / Math.log2(i + 2);
    }
  }
  const idealCount = Math.min(goldSet.size, k);
  let idcg = 0;
  for (let i = 0; i < idealCount; i++) {
    idcg += 1 / Math.log2(i + 2);
  }
  return idcg > 0 ? dcg / idcg : 0;
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 100) / 100;
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export function aggregateMetrics(results: readonly QuestionEvalResult[]): MetricSummary {
  const answerable = results.filter((r) => !r.unanswerable && r.goldPages.length > 0);
  const unanswerable = results.filter((r) => r.unanswerable || r.goldPages.length === 0);
  const avg = (arr: readonly number[]): number =>
    arr.length > 0 ? round4(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;
  const latencies = results.map((r) => r.latencyMs);

  return {
    count: results.length,
    answerableCount: answerable.length,
    unanswerableCount: unanswerable.length,
    hitAt1: avg(answerable.map((r) => r.hitAt1)),
    hitAt5: avg(answerable.map((r) => r.hitAt5)),
    hitAt10: avg(answerable.map((r) => r.hitAt10)),
    recallAt1: avg(answerable.map((r) => r.recallAt1)),
    recallAt5: avg(answerable.map((r) => r.recallAt5)),
    recallAt10: avg(answerable.map((r) => r.recallAt10)),
    allEvidenceAt5: avg(answerable.map((r) => (r.recallAt5 >= 0.9999 ? 1 : 0))),
    mrr: avg(answerable.map((r) => r.mrr)),
    ndcgAt10: avg(answerable.map((r) => r.ndcgAt10)),
    unanswerableRejectRate:
      unanswerable.length > 0
        ? round4(unanswerable.filter((r) => r.abstained).length / unanswerable.length)
        : null,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
  };
}
