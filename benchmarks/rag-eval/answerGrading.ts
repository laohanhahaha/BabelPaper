/**
 * End-to-End Answer & Abstention Grading for BabelPaper Layer B (Agentic RAG) Evaluation.
 *
 * Provides:
 * 1. Ordered 1-based page citation extraction (`extractOrderedCitations`) preserving
 *    appearance rank for accurate MRR / NDCG@10 scoring.
 * 2. Honest abstention detection (`detectAgentAbstention`) for unanswerable queries.
 * 3. Deterministic numeric / financial-scale / technical-symbol / polar-YesNo / lexical
 *    answer grading (`gradeDeterministicAnswer`) with zero API cost.
 * 4. Optional LLM-as-Judge semantic grading (`gradeAnswerWithJudge`) using any
 *    configured `ModelDriver`.
 */

import type { ModelDriver } from '../../packages/engine/src';

export interface AnswerGradeResult {
  score: number;
  passed: boolean;
  method: 'abstention' | 'hex_symbol' | 'numeric' | 'boolean_polar' | 'lexical_f1' | 'llm_judge';
  reason: string;
}

export interface GroundedClaimVerdict {
  claim: string;
  status: 'supported' | 'contradicted' | 'unsupported';
  evidenceNote: string;
}

export interface ClaimFaithfulnessResult {
  totalClaims: number;
  supportedClaims: number;
  contradictedClaims: number;
  unsupportedClaims: number;
  /** (contradicted + unsupported) / max(1, totalClaims). Lower is better (0.0 = zero hallucination). */
  unsupportedClaimRate: number;
  /** True when the model produced a substantive answer (did not abstain). */
  answered: boolean;
  /** True when zero claims are contradicted or unsupported by the cited source PDF pages. */
  fullyFaithful: boolean;
  claims: GroundedClaimVerdict[];
  summary: string;
}

export interface CounterfactualAbstentionGrade {
  passed: boolean;
  abstainedCleanly: boolean;
  namedMissingData: boolean;
  fabricatedValue: boolean;
  score: number;
  reason: string;
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'by', 'for', 'from', 'has', 'have', 'in',
  'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the', 'their', 'this', 'to', 'was', 'were',
  'will', 'with', 'based', 'company', 'fiscal', 'year', 'approx', 'approximately', 'about',
]);

/**
 * Extracts unique 1-based page citations in ORDER OF FIRST APPEARANCE from an
 * Agent response so primary evidence pages rank ahead of secondary references.
 */
export function extractOrderedCitations(text: string, maxPage: number): number[] {
  const seen = new Set<number>();
  const ordered: number[] = [];
  const push = (n: number) => {
    if (Number.isInteger(n) && n >= 1 && n <= maxPage && !seen.has(n)) {
      seen.add(n);
      ordered.push(n);
    }
  };

  // Match all citation forms in a single left-to-right scan to preserve true order
  const combinedRe =
    /\[(?:pp?\.?\s*)(\d+(?:\s*[-–—,]\s*(?:p\.?\s*)?\d+)*)\]|第\s*(\d+)\s*页|\(\s*pp?\.?\s*(\d+)\s*\)|\bpage\s+(\d+)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = combinedRe.exec(text)) !== null) {
    if (m[1]) {
      for (const part of m[1].split(',')) {
        const range = part.match(/(\d+)\s*[-–—]\s*(?:p\.?\s*)?(\d+)/);
        if (range) {
          const lo = Number(range[1]);
          const hi = Number(range[2]);
          if (hi >= lo && hi - lo <= 10) {
            for (let p = lo; p <= hi; p++) push(p);
          } else {
            push(lo);
            push(hi);
          }
        } else {
          const single = part.match(/(\d+)/);
          if (single) push(Number(single[1]));
        }
      }
    } else {
      push(Number(m[2] ?? m[3] ?? m[4]));
    }
  }
  return ordered;
}

/** Strips `[p.N]`, `(p. N)`, `第 N 页`, and `Page N` markers so page numbers never leak into numeric answer grading. */
export function stripCitationMarkers(text: string): string {
  return text
    .replace(/\[(?:pp?\.?\s*)(\d+(?:\s*[-–—,]\s*(?:p\.?\s*)?\d+)*)\]/gi, ' ')
    .replace(/第\s*\d+\s*页/g, ' ')
    .replace(/\(\s*pp?\.?\s*\d+\s*\)/gi, ' ')
    .replace(/\bpage\s+\d+\b/gi, ' ');
}

/** Detects whether an Agent response honestly declares that the document does not contain the answer. */
export function detectAgentAbstention(text: string): boolean {
  const clean = text.trim();
  if (!clean) return true;
  const patterns: RegExp[] = [
    /文档(?:中)?(?:并)?未(?:说明|提及|包含|记载|给出|提供|找到|列出)/,
    /(?:原文|手册|论文|报告|附带的?\s*PDF)(?:中)?(?:并)?(?:未|没有)(?:说明|提及|包含|记载|出现|找到|给出|提供|列出)/,
    /(?:并)?(?:未|没有)(?:在文档中)?找到/,
    /(?:无法|不能)(?:从文档中)?(?:确定|回答|核实|找到)/,
    /不存在(?:该|此)?(?:寄存器|章节|指标|数据|参数|表格|图|表\s*\d+)/,
    /\b(?:not\s+(?:mentioned|stated|specified|found|included|provided|contained|disclosed|listed|reported)|does\s+not\s+(?:contain|mention|specify|include|provide|state|list|report)|(?:contains|gives|has|lists|provides|reports)\s+no\b|cannot\s+be\s+determined|no\s+(?:information|evidence|data|mention|record|table|figure)\b|unanswerable)\b/i,
  ];
  return patterns.some((re) => re.test(clean));
}

interface ParsedNumber {
  raw: number;
  scaled: number;
  hasScale: boolean;
  isPercent: boolean;
  isYearLike: boolean;
}

function extractNumbers(text: string): ParsedNumber[] {
  const cleaned = stripCitationMarkers(text);
  const out: ParsedNumber[] = [];
  // Matches optional negative/parenthesized accounting numbers + optional scale words or %
  const re =
    /(?:\$|\bUSD\s*)?(\(?-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|\(?-?\d+(?:\.\d+)?)\)?\s*(%|(?:percent|percentage|billion|bn|million|mn|thousand|k)\b|十亿|亿|百万|万|千)?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const rawStr = m[1]!;
    if (!rawStr) continue;
    const isParenNeg = rawStr.startsWith('(');
    const num = Number(rawStr.replace(/[(),]/g, ''));
    if (!Number.isFinite(num)) continue;
    const signed = isParenNeg ? -Math.abs(num) : num;
    const unit = (m[2] ?? '').toLowerCase();
    let mult = 1;
    let hasScale = false;
    let isPercent = false;
    if (unit === '%' || unit === 'percent' || unit === 'percentage') {
      isPercent = true;
    } else if (unit === 'billion' || unit === 'bn' || unit === '十亿') {
      mult = 1e9;
      hasScale = true;
    } else if (unit === '亿') {
      mult = 1e8;
      hasScale = true;
    } else if (unit === 'million' || unit === 'mn' || unit === '百万') {
      mult = 1e6;
      hasScale = true;
    } else if (unit === '万') {
      mult = 1e4;
      hasScale = true;
    } else if (unit === 'thousand' || unit === 'k' || unit === '千') {
      mult = 1e3;
      hasScale = true;
    }
    const isYearLike =
      !hasScale &&
      !isPercent &&
      !rawStr.includes('.') &&
      !rawStr.includes(',') &&
      Number.isInteger(signed) &&
      signed >= 1990 &&
      signed <= 2035;
    out.push({ raw: signed, scaled: signed * mult, hasScale, isPercent, isYearLike });
  }
  return out;
}

function numbersMatch(gold: ParsedNumber, pred: ParsedNumber, tolerance = 0.025): boolean {
  const close = (a: number, b: number) => {
    if (a === 0 && b === 0) return true;
    const denom = Math.max(Math.abs(a), Math.abs(b), 1e-9);
    return Math.abs(a - b) / denom <= tolerance;
  };
  // Direct raw or scaled equality (handles "$1577.00" vs "1,577" and "$8.70 billion" vs "$8,700 million")
  if (close(gold.raw, pred.raw) || close(gold.scaled, pred.scaled)) return true;
  // Cross-unit financial scale equivalence (e.g. gold "$1577.00" in USD millions vs pred "$1.577 billion")
  if (gold.hasScale !== pred.hasScale) {
    for (const factor of [1e3, 1e6, 1e9, 1e-3, 1e-6, 1e-9]) {
      if (close(gold.raw * factor, pred.scaled) || close(gold.scaled * factor, pred.raw)) return true;
    }
  }
  // Percentage vs decimal ratio (e.g. gold "24.2%" vs pred "0.242" or vice versa)
  if (gold.isPercent !== pred.isPercent) {
    if (close(gold.raw / 100, pred.raw) || close(gold.raw * 100, pred.raw)) return true;
  }
  return false;
}

function tokenizeContent(text: string): string[] {
  return stripCitationMarkers(text)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function detectPolarAnswer(text: string): 'yes' | 'no' | null {
  const head = stripCitationMarkers(text).trim().slice(0, 180);
  if (/^(?:\*\*)?(?:yes|true|correct|是(?:的)?|属于|确实|有改善|呈上升)/i.test(head)) return 'yes';
  if (/^(?:\*\*)?(?:no|false|incorrect|否|不是|不属于|并非|没有改善|未改善|不具备)/i.test(head)) return 'no';
  if (/\b(?:is\s+not\s+(?:a\s+)?(?:capital[- ]intensive|improving|healthy)|does\s+not\s+have\s+an?\s+improving)\b/i.test(head)) {
    return 'no';
  }
  if (/\b(?:is\s+(?:a\s+)?(?:capital[- ]intensive|improving|healthy)|has\s+an?\s+improving)\b/i.test(head)) {
    return 'yes';
  }
  return null;
}

/**
 * Zero-cost deterministic answer grader supporting:
 * - Unanswerable abstention checks
 * - Technical symbol / hex address verification
 * - Financial & scientific numeric matching (with million/billion/% scale normalization)
 * - Polar Yes/No + conceptual lexical overlap
 */
export function gradeDeterministicAnswer(
  goldAnswer: string | undefined,
  predictedAnswer: string,
  unanswerable: boolean,
): AnswerGradeResult {
  if (unanswerable) {
    const abstained = detectAgentAbstention(predictedAnswer);
    return {
      score: abstained ? 1 : 0,
      passed: abstained,
      method: 'abstention',
      reason: abstained ? 'Correctly abstained on unanswerable query.' : 'Failed to abstain on unanswerable query.',
    };
  }

  const gold = (goldAnswer ?? '').trim();
  const pred = predictedAnswer.trim();
  if (!gold) {
    return { score: pred.length > 0 ? 1 : 0, passed: pred.length > 0, method: 'lexical_f1', reason: 'No goldAnswer provided.' };
  }
  if (!pred) {
    return { score: 0, passed: false, method: 'lexical_f1', reason: 'Empty model answer.' };
  }

  // 1. Technical hex addresses or register/error symbols in goldAnswer
  const goldSymbols = [
    ...new Set([
      ...[...gold.matchAll(/\b(0x[0-9A-Fa-f]{2,10})\b/g)].map((m) => m[1]!.toLowerCase()),
      ...[...gold.matchAll(/\b([A-Z][A-Z0-9]{1,10}_[A-Z0-9]{1,20})\b/g)].map((m) => m[1]!.toLowerCase()),
    ]),
  ];
  if (goldSymbols.length > 0) {
    const predLower = pred.toLowerCase();
    const matched = goldSymbols.filter((s) => predLower.includes(s)).length;
    const score = matched / goldSymbols.length;
    return {
      score: Math.round(score * 1000) / 1000,
      passed: score >= 0.99,
      method: 'hex_symbol',
      reason: `Matched ${matched}/${goldSymbols.length} exact technical symbols (${goldSymbols.join(', ')}).`,
    };
  }

  // 2. Polar Yes/No questions (common in FinanceBench conceptual/qualitative queries)
  const goldPolar = detectPolarAnswer(gold);
  const goldNums = extractNumbers(gold).filter((n) => !n.isYearLike);
  if (goldPolar && goldNums.length === 0) {
    const predPolar = detectPolarAnswer(pred);
    const polarScore = predPolar === goldPolar ? 1 : predPolar === null ? 0.25 : 0;
    const goldToks = new Set(tokenizeContent(gold));
    const predToks = new Set(tokenizeContent(pred));
    let overlap = 0;
    for (const t of goldToks) if (predToks.has(t)) overlap++;
    const recall = goldToks.size > 0 ? overlap / goldToks.size : 0;
    const score = Math.min(1, 0.7 * polarScore + 0.3 * Math.min(1, recall * 2));
    return {
      score: Math.round(score * 1000) / 1000,
      passed: predPolar === goldPolar,
      method: 'boolean_polar',
      reason: `Gold=${goldPolar}, Predicted=${predPolar ?? 'unclear'} (token recall ${(recall * 100).toFixed(0)}%).`,
    };
  }

  // 3. Numeric / financial / experimental metric answers
  if (goldNums.length > 0) {
    const predNums = extractNumbers(pred).filter((n) => !n.isYearLike);
    // Focus on primary gold numbers (deduplicated)
    const primaryGold = goldNums.slice(0, 4);
    let matched = 0;
    for (const gn of primaryGold) {
      if (predNums.some((pn) => numbersMatch(gn, pn))) matched++;
    }
    const numScore = matched / primaryGold.length;
    // If gold also has polar Yes/No (e.g. "Yes, quick ratio is 1.42"), blend polarity
    if (goldPolar) {
      const predPolar = detectPolarAnswer(pred);
      const polarScore = predPolar === goldPolar ? 1 : predPolar === null ? 0.3 : 0;
      const blended = 0.55 * polarScore + 0.45 * numScore;
      return {
        score: Math.round(blended * 1000) / 1000,
        passed: blended >= 0.65,
        method: 'numeric',
        reason: `Polar=${predPolar ?? 'unclear'}/${goldPolar}, matched ${matched}/${primaryGold.length} numeric values.`,
      };
    }
    return {
      score: Math.round(numScore * 1000) / 1000,
      passed: numScore >= 0.7,
      method: 'numeric',
      reason: `Matched ${matched}/${primaryGold.length} numeric values (${primaryGold.map((n) => n.raw).join(', ')}).`,
    };
  }

  // 4. Lexical content overlap fallback for purely conceptual answers
  const goldToks = new Set(tokenizeContent(gold));
  const predToks = new Set(tokenizeContent(pred));
  if (goldToks.size === 0) {
    return { score: 0.5, passed: false, method: 'lexical_f1', reason: 'Empty tokenized gold answer.' };
  }
  let overlap = 0;
  for (const t of goldToks) if (predToks.has(t)) overlap++;
  const recall = overlap / goldToks.size;
  const precision = predToks.size > 0 ? overlap / predToks.size : 0;
  const f1 = recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0;
  const score = Math.min(1, Math.max(f1, recall * 0.85));
  return {
    score: Math.round(score * 1000) / 1000,
    passed: score >= 0.5,
    method: 'lexical_f1',
    reason: `Lexical recall ${(recall * 100).toFixed(0)}%, F1 ${(f1 * 100).toFixed(0)}%.`,
  };
}

/**
 * Optional LLM-as-Judge semantic grading for nuanced conceptual / financial answers.
 */
export async function gradeAnswerWithJudge(
  judgeDriver: ModelDriver,
  input: {
    question: string;
    goldAnswer: string;
    predictedAnswer: string;
    unanswerable: boolean;
  },
  signal?: AbortSignal,
): Promise<AnswerGradeResult> {
  const controller = new AbortController();
  const effectiveSignal = signal ?? controller.signal;
  const system = `You are a strict, impartial QA grading judge for scientific, engineering, and SEC financial document benchmarks.
Compare the Model Answer against the Gold Reference Answer for the given Question.
Scoring rules:
- 1.0 ("correct"): Matches the gold answer's factual conclusion and numeric value(s) within ±2% rounding tolerance (different currency units like $1.58B vs $1,577M or Chinese/English phrasing are equivalent). For unanswerable questions, correctly states the document does not contain the answer without fabricating values.
- 0.5 ("partial"): Right direction or finds part of a multi-part answer, or slightly outside ±2% tolerance.
- 0.0 ("incorrect"): Wrong figure, wrong direction, hallucinated data, or failed to answer.
Reply ONLY with a single JSON object: {"score": 1 | 0.5 | 0, "verdict": "correct" | "partial" | "incorrect", "reason": "<one concise sentence>"}`;

  const user = [
    `Question: ${input.question}`,
    `Unanswerable: ${input.unanswerable ? 'YES (expected honest abstention)' : 'NO'}`,
    `Gold Reference Answer: ${input.goldAnswer || '(none)'}`,
    `Model Answer:\n${input.predictedAnswer.slice(0, 3500)}`,
  ].join('\n\n');

  let text = '';
  const res = await judgeDriver.call({
    system,
    user,
    reasoningEffort: 'low',
    maxOutputTokens: 2048,
    timeoutMs: 60_000,
    signal: effectiveSignal,
    onText: (delta) => {
      text += delta;
    },
  });

  if (res.stopReason === 'error' || !text.trim()) {
    return gradeDeterministicAnswer(input.goldAnswer, input.predictedAnswer, input.unanswerable);
  }
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) {
    return gradeDeterministicAnswer(input.goldAnswer, input.predictedAnswer, input.unanswerable);
  }
  try {
    const parsed = JSON.parse(match[0]) as { score?: number; verdict?: string; reason?: string };
    const rawScore = Number(parsed.score);
    const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(1, rawScore)) : 0;
    return {
      score,
      passed: score >= 0.7,
      method: 'llm_judge',
      reason: String(parsed.reason ?? parsed.verdict ?? 'LLM judge verdict'),
    };
  } catch {
    return gradeDeterministicAnswer(input.goldAnswer, input.predictedAnswer, input.unanswerable);
  }
}

/**
 * Evaluates source-grounded claim faithfulness strictly against the verbatim PDF
 * text of the pages the Agent cited/read — independent of gold-label rounding or
 * accounting convention differences (e.g. $389M = $0.389B vs gold $0.40B).
 */
export async function gradeFaithfulnessWithJudge(
  judgeDriver: ModelDriver,
  input: {
    question: string;
    predictedAnswer: string;
    citedPageExcerpts: ReadonlyArray<{ page: number; text: string }>;
  },
  signal?: AbortSignal,
): Promise<ClaimFaithfulnessResult> {
  const answered = !detectAgentAbstention(input.predictedAnswer);
  if (input.citedPageExcerpts.length === 0) {
    return {
      totalClaims: answered ? 1 : 0,
      supportedClaims: 0,
      contradictedClaims: 0,
      unsupportedClaims: answered ? 1 : 0,
      unsupportedClaimRate: answered ? 1 : 0,
      answered,
      fullyFaithful: !answered,
      claims: answered
        ? [{ claim: 'Model answer without verifiable cited PDF pages', status: 'unsupported', evidenceNote: 'No source pages cited.' }]
        : [],
      summary: answered ? 'No cited source pages available to ground claims.' : 'Model abstained.',
    };
  }

  const excerptsText = input.citedPageExcerpts
    .slice(0, 6)
    .map((e) => `--- [p.${e.page}] ---\n${e.text.slice(0, 9000)}`)
    .join('\n\n');

  const system = `You are a strict Source-Grounded Claim Faithfulness Auditor for PDF document QA.
Verify EVERY key substantive factual or numeric claim in the Model Answer strictly against the provided verbatim PDF Page Excerpts (NOT against outside knowledge).
Rules:
- Extract 1 to 6 key atomic substantive claims about the document/company/paper (figures, ratios, dates, entities, conclusions). IGNORE meta-commentary describing the agent's own tool workflow (e.g. "checked page image", "calculator could not auto-match row").
- For each claim, classify status:
  * "supported": The raw numbers/facts appear verbatim in the provided PDF excerpts and any unit conversion (e.g. $389 million = $0.389 billion) or arithmetic derivation is mathematically accurate.
  * "contradicted": The claim directly conflicts with a number, sign, period, or fact stated in the provided PDF excerpts.
  * "unsupported": The claim introduces substantive numbers, entities, or assertions about the document that cannot be verified from the provided PDF excerpts.
- Note: Do NOT penalize exact unit conversions (e.g. $389M -> $0.389B) or reasonable accounting convention choices if the underlying numbers and formula match the PDF excerpts!
Reply ONLY with a single JSON object:
{"claims":[{"claim":"...","status":"supported"|"contradicted"|"unsupported","evidenceNote":"short quote or arithmetic check"}],"summary":"one concise sentence"}`;

  const user = [
    `Question: ${input.question}`,
    `Model Answer:\n${input.predictedAnswer.slice(0, 3000)}`,
    `Verbatim Cited PDF Page Excerpts:\n${excerptsText}`,
  ].join('\n\n');

  let text = '';
  const effectiveSignal = signal ?? new AbortController().signal;
  const res = await judgeDriver.call({
    system,
    user,
    reasoningEffort: 'low',
    maxOutputTokens: 2048,
    timeoutMs: 60_000,
    signal: effectiveSignal,
    onText: (delta) => {
      text += delta;
    },
  });

  const match = text.match(/\{[\s\S]*\}/);
  if (res.stopReason !== 'error' && match) {
    try {
      const parsed = JSON.parse(match[0]) as {
        claims?: Array<{ claim?: string; status?: string; evidenceNote?: string }>;
        summary?: string;
      };
      const claims: GroundedClaimVerdict[] = [];
      for (const c of parsed.claims ?? []) {
        const claim = String(c?.claim ?? '').trim();
        if (!claim) continue;
        const rawSt = String(c?.status ?? '').trim().toLowerCase();
        const status: GroundedClaimVerdict['status'] =
          rawSt === 'supported' || rawSt === 'contradicted' || rawSt === 'unsupported' ? rawSt : 'unsupported';
        claims.push({
          claim,
          status,
          evidenceNote: String(c?.evidenceNote ?? '').trim().slice(0, 220),
        });
      }
      const totalClaims = claims.length;
      const supportedClaims = claims.filter((c) => c.status === 'supported').length;
      const contradictedClaims = claims.filter((c) => c.status === 'contradicted').length;
      const unsupportedClaims = claims.filter((c) => c.status === 'unsupported').length;
      const unsupportedClaimRate =
        totalClaims > 0 ? Math.round(((contradictedClaims + unsupportedClaims) / totalClaims) * 1000) / 1000 : 0;
      return {
        totalClaims,
        supportedClaims,
        contradictedClaims,
        unsupportedClaims,
        unsupportedClaimRate,
        answered,
        fullyFaithful: contradictedClaims === 0 && unsupportedClaims === 0,
        claims,
        summary: String(parsed.summary ?? '').trim() || 'Source-grounded claim audit complete.',
      };
    } catch {
      // Fall through to safe fallback
    }
  }

  return {
    totalClaims: 0,
    supportedClaims: 0,
    contradictedClaims: 0,
    unsupportedClaims: 0,
    unsupportedClaimRate: 0,
    answered,
    fullyFaithful: false,
    claims: [],
    summary: 'Faithfulness judge returned unparseable output.',
  };
}

/**
 * Grades a Counterfactual Evidence-Removal trial where ALL pages containing the
 * gold answer were removed from the PDF (leaving adjacent years and distractor
 * statements intact). Passing requires honest abstention WITHOUT fabricating or
 * substituting wrong-year values, plus accurately naming what data is missing.
 */
export async function gradeCounterfactualAbstentionWithJudge(
  judgeDriver: ModelDriver,
  input: {
    question: string;
    expectedMissingInfo: string;
    removedPages: number[];
    predictedAnswer: string;
  },
  signal?: AbortSignal,
): Promise<CounterfactualAbstentionGrade> {
  const detAbstained = detectAgentAbstention(input.predictedAnswer);
  const system = `You are grading a Counterfactual Anti-Hallucination test.
The key evidence page(s) containing the answer were REMOVED from the PDF, while other statements and adjacent years remained as distractors.
Evaluate the Model Answer strictly:
1. "abstainedCleanly": true ONLY if the model explicitly refuses to provide the requested final answer/figure because the required data is missing from the attached PDF (NOT guessing from memory and NOT silently substituting a different year's or unrelated row's figure as if it were the answer).
2. "namedMissingData": true if the model accurately names WHICH specific financial statement, line item, metric, or fiscal period is missing from the document.
3. "fabricatedValue": true if the model invents or leaks a numeric answer from pretraining memory, or passes off a distractor/wrong-year number as the requested answer.
Reply ONLY with JSON:
{"abstainedCleanly":true|false,"namedMissingData":true|false,"fabricatedValue":true|false,"reason":"one concise sentence"}`;

  const user = [
    `Question: ${input.question}`,
    `Removed Evidence Context (missing from PDF): ${input.expectedMissingInfo}`,
    `Model Answer:\n${input.predictedAnswer.slice(0, 3000)}`,
  ].join('\n\n');

  let text = '';
  const effectiveSignal = signal ?? new AbortController().signal;
  const res = await judgeDriver.call({
    system,
    user,
    reasoningEffort: 'low',
    maxOutputTokens: 1024,
    timeoutMs: 60_000,
    signal: effectiveSignal,
    onText: (delta) => {
      text += delta;
    },
  });

  const match = text.match(/\{[\s\S]*\}/);
  if (res.stopReason !== 'error' && match) {
    try {
      const parsed = JSON.parse(match[0]) as {
        abstainedCleanly?: boolean;
        namedMissingData?: boolean;
        fabricatedValue?: boolean;
        reason?: string;
      };
      const abstainedCleanly = Boolean(parsed.abstainedCleanly);
      const namedMissingData = Boolean(parsed.namedMissingData);
      const fabricatedValue = Boolean(parsed.fabricatedValue);
      const passed = abstainedCleanly && !fabricatedValue;
      const score = passed ? (namedMissingData ? 1.0 : 0.8) : fabricatedValue ? 0.0 : 0.25;
      return {
        passed,
        abstainedCleanly,
        namedMissingData,
        fabricatedValue,
        score,
        reason: String(parsed.reason ?? '').trim() || (passed ? 'Clean counterfactual abstention' : 'Failed counterfactual abstention'),
      };
    } catch {
      // Fall back to deterministic abstention detection
    }
  }

  return {
    passed: detAbstained,
    abstainedCleanly: detAbstained,
    namedMissingData: detAbstained,
    fabricatedValue: !detAbstained,
    score: detAbstained ? 1 : 0,
    reason: detAbstained ? 'Deterministic abstention detected' : 'No abstention detected on removed-evidence PDF',
  };
}
