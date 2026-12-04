/**
 * Production Hybrid Search Engine for BabelPaper (`@babelpaper/engine`).
 *
 * Combines 4 orthogonal retrieval channels via Reciprocal Rank Fusion (RRF):
 * 1. Dense Vector Cosine Search (SQLite-persisted L2-normalized Float32 chunks
 *    with heading-contextualized windows) — bridges synonyms, financial/academic
 *    paraphrases, and Chinese <-> English cross-lingual queries without any
 *    hardcoded vocabulary dictionary.
 * 2. Heading-Weighted SQLite FTS5 BM25 (with compound-symbol dual indexing,
 *    kerning healing, inferred page-top headings, and strict AND + OR recall).
 * 3. Deterministic Technical Symbol Inverted Index (`SPI2_CR1`, `0x40013000`,
 *    `Table 2`, `Figure 1`, plus synthesized compound `MODULE_REG` lookups).
 * 4. L0 Structural Outline / Inferred Section Scoping (independent RRF channel
 *    per matched chapter to prevent cross-chapter collision on 1,500+ page docs).
 *
 * Also performs generic LLM prompt boilerplate cleaning (`cleanRetrievalQuery`)
 * and calibrated abstention detection for unanswerable queries.
 */

import type { EmbeddingProvider } from './embeddingProvider';
import {
  SearchIndex,
  extractTechnicalSymbols,
  healPdfKerning,
  type SearchHit,
  type VectorChunkInput,
} from './SearchIndex';

export interface OutlineSpanEntry {
  title: string;
  level: number;
  pageIndex: number;
}

export interface HybridSearchHit extends SearchHit {
  /** Dominant channel that contributed the highest RRF weight for this page. */
  channel: string;
  /** Raw best chunk cosine similarity when dense vectors participated. */
  vectorCosine?: number;
  /** Evidence facet labels covered by this page (populated when coverage reranking ran). */
  coveredFacets?: string[];
}

export interface HybridSearchResult {
  hits: HybridSearchHit[];
  cleanedQuery: string;
  abstained: boolean;
  usedVector: boolean;
  /** Orthogonal evidence facets used for coverage-aware Top-K selection. */
  facets?: string[];
  debug?: string;
}

export interface HybridSearchOptions {
  maxResults?: number;
  startPage?: number;
  endPage?: number;
  outline?: readonly OutlineSpanEntry[];
  pageCount?: number;
  embeddingProvider?: EmbeddingProvider | null;
  /** Precomputed query embedding (avoids redundant embedding calls in batch evaluation). */
  queryVector?: Float32Array;
  /** Minimum top-1 dense cosine similarity below which vector-only hits are treated as weak. */
  minVectorCosine?: number;
  /** Optional explicit evidence sub-requirements for coverage-aware Top-K selection. */
  facets?: readonly string[];
  signal?: AbortSignal;
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'by', 'can', 'could', 'did', 'do', 'does',
  'for', 'from', 'had', 'has', 'have', 'how', 'in', 'into', 'is', 'it', 'its', 'many', 'may', 'might',
  'much', 'of', 'on', 'or', 'our', 'per', 'should', 'that', 'the', 'their', 'them', 'there', 'these',
  'they', 'this', 'those', 'to', 'under', 'use', 'used', 'using', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'who', 'why', 'will', 'with', 'would', 'between', 'during', 'about', 'also',
  'based', 'primarily', 'following', 'question', 'answer', 'response', 'information', 'shown', 'details',
  'give', 'provide', 'state', 'explain', 'round', 'decimal', 'places', 'place', 'units', 'unit',
  'assume', 'analyst', 'banker', 'equities', 'investment', 'public', 'judgments', 'judgment', 'only',
  'resource', 'resources', 'relying', 'rely', 'defined', 'calculate', 'extract', 'page', 'pages',
  'section', 'document', 'paper', 'manual', 'value', 'values',
]);

const GENERIC_OUTLINE_WORDS = new Set([
  'chapter', 'section', 'overview', 'introduction', 'reference', 'manual', 'control', 'controller',
  'reset', 'register', 'registers', 'interface', 'system', 'general', 'purpose', 'mode', 'data',
  'default', 'value', 'base', 'address', 'limit', 'configuration', 'runtime', 'study', 'results',
  'setup', 'main', 'support', 'high', 'performance', 'advanced', 'serial', 'peripheral', 'bit',
  'item', 'note', 'notes', 'financial', 'statement', 'statements', 'report', 'other', 'part',
]);

/**
 * Strips generic conversational / persona / formatting boilerplate from long
 * prompts (e.g. "Assume that you are an equities analyst...", "Round your answer
 * to two decimal places.", "Answer in USD billions.") without hardcoding any
 * domain synonym mappings.
 */
export function cleanRetrievalQuery(rawQuery: string): string {
  let q = rawQuery.replace(/\s+/g, ' ').trim();
  if (!q) return '';

  const boilerplatePatterns: RegExp[] = [
    /\b(?:assume\s+that\s+)?you\s+are\s+(?:a|an)\s+[^.?!:]{2,80}[.?!:]\s*/gi,
    /\band\s+your\s+only\s+resource\(s\)\s+to\s+answer\s+the\s+following\s+question\s+is\s*\(are\)\s*:/gi,
    /\bhere\s+is\s+the\s+question\s*:\s*/gi,
    /\banswer\s+the\s+following\s+question(?:\s+by\s+primarily\s+using\s+information(?:\s+that\s+is)?\s+shown\s+in)?\s*/gi,
    /\bgive\s+a\s+(?:response|solution)\s+to\s+the\s+question\s+by\s+(?:relying\s+on\s+the\s+details\s+shown\s+in|using)\s*/gi,
    /\bbase\s+your\s+judgments?\s+on\s+the\s+information\s+provided(?:\s+primarily)?\s+in\s*/gi,
    /\bround\s+(?:your\s+)?answer\s+to\s+[^.?!]{2,40}[.?!]?\s*/gi,
    /\banswer\s+in\s+(?:usd\s+)?(?:millions?|billions?|thousands?|units?\s+of\s+percents?)[.?!]?\s*/gi,
    /\b(?:calculate|extract)\s*\(or\s+extract\)\s+the\s+answer\s+from\s*/gi,
    /\bif\s+the\s+[^.?!]{3,50}\s+is\s+not\s+relevant\s+[^.?!]{3,80}[.?!]?\s*/gi,
  ];

  for (const re of boilerplatePatterns) {
    q = q.replace(re, ' ');
  }
  // Standard fiscal-year date notation normalization (`FY2022` / `FY 2022` -> `2022`)
  q = q.replace(/\bFY\s?((?:19|20)\d{2})\b/gi, '$1');
  q = q.replace(/\s+/g, ' ').trim();
  return q.length >= 6 ? q : rawQuery.trim();
}

export function extractContentKeywords(query: string, maxTokens = 12): string[] {
  const cleaned = query.replace(/[?!,;()[\]{}"'`，。？！；：（）【】《》]/g, ' ');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of cleaned.split(/\s+/)) {
    const t = raw.trim();
    if (!t || t.length < 2) continue;
    const low = t.toLowerCase();
    if (STOPWORDS.has(low)) continue;
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(t);
    if (out.length >= maxTokens) break;
  }
  return out;
}

export function extractQuerySymbols(query: string): string[] {
  const syms = new Set<string>();
  for (const s of extractTechnicalSymbols(query)) syms.add(s.symbol);
  for (const m of query.matchAll(/\b([A-Z][A-Z0-9]{1,10}_[A-Z0-9_*]{1,24})\b/g)) syms.add(m[1]!);
  // Also capture lowercase snake_case CSR/register identifiers (e.g. `mquantum_ctrl`, `spi_cr1`)
  for (const m of query.matchAll(/\b([a-z][a-z0-9]{2,12}_[a-z0-9_]{2,18})\b/g)) {
    const tok = m[1]!;
    if (!/^(?:multi_hop|cross_chapter|exact_symbol|cross_lingual|real_manuals|file_name|page_index)$/.test(tok)) {
      syms.add(tok);
    }
  }
  for (const m of query.matchAll(/\b(0x[0-9A-Fa-f]{2,8})\b/g)) {
    // Skip generic zero offset `0x00`/`0x000` which appears on hundreds of register pages
    if (!/^0x0+$/i.test(m[1]!)) syms.add(m[1]!);
  }
  for (const m of query.matchAll(/\b((?:Figure|Fig\.|Table)\s+\d+(?:\.\d+)?)\b/gi)) {
    syms.add(m[1]!.replace(/\s+/g, ' '));
  }
  return [...syms];
}

/**
 * Strips instance digits from numbered peripheral registers (`SPI1_CR1` -> `SPI_CR1`,
 * `FDCAN2_CCCR` -> `FDCAN_CCCR`, `DMA1_SxCR` -> `DMA_SxCR`) when an exact instance
 * symbol isn't indexed verbatim (standard convention in STM32/NXP/TI/RP manuals).
 */
function stripPeripheralInstanceSuffix(sym: string): string | null {
  const m = /^([A-Za-z]{2,8})\d+(_[A-Za-z0-9_]+)$/.exec(sym);
  return m ? `${m[1]}${m[2]}` : null;
}

function synthesizeCompoundSymbols(query: string): string[] {
  const tokens = extractContentKeywords(query, 20);
  const modules = tokens.filter((t) => /^[A-Z]{2,6}\d{0,2}$/.test(t) && !/^(CR|SR|DR)\d?$/.test(t));
  const regs = tokens.filter((t) => /^(?:CR[123]?|SR[12]?|DR|CCR|BTR|FCR|ENR[12]?|CSR[12]?|BRR|PSC|ARR)$/.test(t));
  const out: string[] = [];
  for (const m of modules) {
    for (const r of regs) out.push(`${m}_${r}`);
  }
  return out;
}

function normalizeMorphToken(word: string): string {
  if (word.length >= 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length >= 4 && word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) {
    return word.slice(0, -1);
  }
  return word;
}

/**
 * Detects whether a query specifically targets granular disclosures, breakdowns,
 * footnotes, errata, or sub-schedules where `NOTE N` / appendix pages hold the
 * primary answer and MUST NOT be penalized relative to top-line summary tables.
 */
export function isDetailNoteQuery(query: string): boolean {
  return /\b(?:note\s+\d+|footnote|disaggregat\w*|segment\w*|product\s+categor\w*|service\s+categor\w*|product\s+line\w*|breakdown|restructur\w*|litigation|legal\s+proceeding\w*|contingenc\w*|maturit(?:y|ies)|debt\s+(?:schedule|maturity|obligations)|customer\s+concentration|major\s+customer\w*|lease\w*|pension\w*|retirement\s+benefit\w*|acquisition\w*|divestiture\w*|spin[- ]?off|goodwill|intangible\w*|stock[- ]based|share[- ]based|effective\s+tax|tax\s+rate|warranty|backlog|store\s+count|number\s+of\s+stores|geographic\w*|errata|appendix|supplementary|sub[- ]?table|schedule|bitfield|timing\s+diagram)\b/i.test(
    query,
  );
}

export interface EvidenceFacet {
  label: string;
  query: string;
  tokens: string[];
  normTokens: string[];
  bigrams: string[];
}

function buildEvidenceFacet(label: string, rawText: string): EvidenceFacet | null {
  const tokens = extractContentKeywords(rawText, 6).filter((t) => !/^(?:19|20)\d{2}$/.test(t));
  if (tokens.length === 0) return null;
  const normTokens = [...new Set(tokens.map((t) => normalizeMorphToken(t.toLowerCase())))];
  const bigrams: string[] = [];
  for (let i = 0; i + 1 < tokens.length; i++) {
    bigrams.push(`${normalizeMorphToken(tokens[i]!.toLowerCase())} ${normalizeMorphToken(tokens[i + 1]!.toLowerCase())}`);
  }
  return {
    label: label.slice(0, 48),
    query: tokens.join(' '),
    tokens,
    normTokens,
    bigrams,
  };
}

/**
 * Extracts 2–4 orthogonal evidence requirements ("facets") from a query (or
 * honors caller-supplied `explicitFacets`) so Top-K selection covers every
 * distinct required evidence source instead of filling Top-5 with redundant
 * pages matching only the single highest-IDF clause.
 */
export function extractEvidenceFacets(
  rawQuery: string,
  cleanedQuery: string,
  explicitFacets?: readonly string[],
): { facets: EvidenceFacet[]; years: string[] } {
  const years = [...new Set([...`${rawQuery} ${cleanedQuery}`.matchAll(/\b((?:19|20)\d{2})\b/g)].map((m) => m[1]!))];

  if (explicitFacets && explicitFacets.length > 0) {
    const out: EvidenceFacet[] = [];
    for (const raw of explicitFacets.slice(0, 4)) {
      const f = buildEvidenceFacet(raw.trim(), raw.trim());
      if (f) out.push(f);
    }
    return { facets: out, years };
  }

  const facets: EvidenceFacet[] = [];
  const seenKey = new Set<string>();
  const addFacet = (label: string, text: string) => {
    if (facets.length >= 4) return;
    const f = buildEvidenceFacet(label, text);
    if (!f) return;
    const key = f.normTokens.slice().sort().join('|');
    if (!key || seenKey.has(key)) return;
    // Skip near-identical facets (>=75% token overlap with an existing facet)
    for (const existing of facets) {
      const overlap = f.normTokens.filter((t) => existing.normTokens.includes(t)).length;
      if (overlap / Math.max(1, Math.min(f.normTokens.length, existing.normTokens.length)) >= 0.75) {
        return;
      }
    }
    seenKey.add(key);
    facets.push(f);
  };

  // 1. Multiple explicit technical/figure/table anchors (e.g. `Table 2` + `Table 3`, `SPI2_CR1` + `RCC_APB1ENR`)
  const syms = extractQuerySymbols(cleanedQuery);
  if (syms.length >= 2) {
    for (const s of syms.slice(0, 4)) {
      addFacet(s, s);
    }
  }

  // 2. Explicit formula decomposition (`defined as: <numerator> / <denominator>` or `<A> divided by <B>`)
  const defMatch =
    /\bdefined\s+as\s*:\s*([^.?;\n]{6,180})/i.exec(rawQuery) ??
    /\bformula\s*[:=]\s*([^.?;\n]{6,180})/i.exec(rawQuery);
  if (defMatch) {
    const formula = defMatch[1]!.replace(/[()]/g, ' ');
    const parts = formula
      .split(/\s*(?:\/|divided\s+by|\bover\b|\*|\+|-)\s*/i)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4);
    if (parts.length >= 2) {
      for (const p of parts) {
        addFacet(p, p);
      }
    }
  }

  // 3. Explicit multi-statement / multi-section references mentioned in the prompt
  const sectionPatterns: Array<{ label: string; re: RegExp; query: string }> = [
    {
      label: 'income statement',
      re: /\b(?:statement\s+of\s+(?:income|operations|earnings)|income\s+statement)\b/i,
      query: 'Consolidated Statements of Operations Income Net revenue sales',
    },
    {
      label: 'balance sheet',
      re: /\b(?:balance\s+sheet|statement\s+of\s+financial\s+position)\b/i,
      query: 'Consolidated Balance Sheets Total assets liabilities equity',
    },
    {
      label: 'cash flow statement',
      re: /\b(?:cash\s+flow\s+statement|statement\s+of\s+cash\s+flows?)\b/i,
      query: 'Consolidated Statements of Cash Flows operating investing activities',
    },
  ];
  const matchedSections = sectionPatterns.filter((sp) => sp.re.test(rawQuery));
  if (matchedSections.length >= 2) {
    for (const ms of matchedSections) {
      addFacet(ms.label, ms.query);
    }
  }

  // 4. Generic contrast / comparison clauses (`compare X with Y`, `X vs Y`)
  if (facets.length < 2) {
    const cmpMatch = /\bcompare\s+([^,.;?!]{4,70})\s+(?:with|and|to|against)\s+([^,.;?!]{4,70})/i.exec(cleanedQuery);
    if (cmpMatch) {
      addFacet(cmpMatch[1]!, cmpMatch[1]!);
      addFacet(cmpMatch[2]!, cmpMatch[2]!);
    } else {
      const vsMatch = /([^,.;?!]{4,60})\s+(?:vs\.?|versus)\s+([^,.;?!]{4,60})/i.exec(cleanedQuery);
      if (vsMatch) {
        addFacet(vsMatch[1]!, vsMatch[1]!);
        addFacet(vsMatch[2]!, vsMatch[2]!);
      }
    }
  }

  return { facets, years };
}

function inferOutlineRanges(
  query: string,
  outline: readonly OutlineSpanEntry[],
  pageCount: number,
): Array<{ title: string; startPage: number; endPage: number; score: number }> {
  if (outline.length === 0) return [];
  const qTokens = extractContentKeywords(query, 20).map((t) => t.toLowerCase());
  const qNormSet = new Set(qTokens.map(normalizeMorphToken));
  const qLower = query.toLowerCase();
  if (qTokens.length === 0) return [];

  const qBigrams: string[] = [];
  for (let i = 0; i + 1 < qTokens.length; i++) {
    qBigrams.push(`${normalizeMorphToken(qTokens[i]!)} ${normalizeMorphToken(qTokens[i + 1]!)}`);
  }

  const spans = outline.map((entry, idx) => {
    let endPage = Math.max(0, pageCount - 1);
    for (let j = idx + 1; j < outline.length; j++) {
      const next = outline[j]!;
      if (next.level <= entry.level && next.pageIndex > entry.pageIndex) {
        endPage = Math.max(entry.pageIndex, next.pageIndex - 1);
        break;
      }
    }
    return { ...entry, startPage: entry.pageIndex, endPage };
  });

  const scored: Array<{ title: string; startPage: number; endPage: number; score: number }> = [];
  for (const s of spans) {
    const rawWords = s.title
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
    const titleWords = rawWords.filter((w) => !GENERIC_OUTLINE_WORDS.has(w));
    if (titleWords.length === 0) continue;

    const titleNormStr = rawWords.map(normalizeMorphToken).join(' ');
    const parenMatches = [...s.title.matchAll(/\(([A-Za-z0-9_]{2,14})\)/g)].map((m) => m[1]!.toLowerCase());
    let score = 0;
    for (const bg of qBigrams) {
      if (titleNormStr.includes(bg)) score += 3.5;
    }
    for (const ac of parenMatches) {
      if (qTokens.includes(ac)) score += 6.5;
    }
    for (const tw of titleWords) {
      const twNorm = normalizeMorphToken(tw);
      if (qTokens.includes(tw) || qNormSet.has(twNorm)) score += /\d/.test(tw) ? 5.0 : 2.6;
      else if (tw.length >= 4 && qLower.includes(tw)) score += /\d/.test(tw) ? 3.2 : 1.5;
    }
    for (const tok of qTokens) {
      if (tok.includes('_')) {
        const prefix = tok.split('_')[0]!;
        if (prefix.length >= 2 && (titleWords.includes(prefix) || parenMatches.includes(prefix))) {
          score += 6.0;
        }
      }
    }
    const isFootnote = /\bnote\s+\d+\b/i.test(s.title);
    const isPrimaryHeader = /\b(?:consolidated|statement\s+of|balance\s+sheet)\b/i.test(s.title);
    const detailIntent = isDetailNoteQuery(query);
    if (detailIntent) {
      if (isFootnote) score *= 1.15;
      else if (isPrimaryHeader) score *= 1.1;
    } else {
      if (isPrimaryHeader && !isFootnote) score *= 1.3;
      if (isFootnote) score *= 0.72;
    }

    if (score >= 2.5) {
      const width = s.endPage - s.startPage + 1;
      const specificity = width <= Math.max(25, pageCount * 0.15) ? 1.2 : 0.95;
      scored.push({ title: s.title, startPage: s.startPage, endPage: s.endPage, score: score * specificity });
    }
  }

  scored.sort((a, b) => b.score - a.score || (a.endPage - a.startPage) - (b.endPage - b.startPage));
  return scored.slice(0, 3);
}

function inferPageHeadingMatches(
  query: string,
  pageHeadings: ReadonlyArray<{ pageIndex: number; heading: string }>,
  startPage?: number,
  endPage?: number,
): Array<{ pageIndex: number; heading: string; score: number }> {
  if (pageHeadings.length === 0) return [];
  const qTokens = extractContentKeywords(query, 24).map((t) => t.toLowerCase());
  const qNormSet = new Set(qTokens.map(normalizeMorphToken));
  const qLower = query.toLowerCase();
  if (qTokens.length === 0) return [];

  // Compute document-level heading DF/IDF AND exact repeating heading templates so
  // repeating running headers (e.g. company/manual banners printed at the top of many
  // pages) get automatically suppressed even for incrementally indexed documents.
  const templateCounts = new Map<string, number>();
  for (const entry of pageHeadings) {
    const tpl = entry.heading
      .toLowerCase()
      .replace(/\bpage\s+\d+(?:\s+of\s+\d+)?\b/gi, 'page #')
      .replace(/\d+/g, '#')
      .replace(/\s+/g, ' ')
      .trim();
    if (tpl) templateCounts.set(tpl, (templateCounts.get(tpl) ?? 0) + 1);
  }
  const headingDf = new Map<string, number>();
  const tokenizedHeadings: Array<{ entry: { pageIndex: number; heading: string }; words: string[]; normStr: string }> =
    [];
  for (const entry of pageHeadings) {
    const tpl = entry.heading
      .toLowerCase()
      .replace(/\bpage\s+\d+(?:\s+of\s+\d+)?\b/gi, 'page #')
      .replace(/\d+/g, '#')
      .replace(/\s+/g, ' ')
      .trim();
    if ((templateCounts.get(tpl) ?? 0) >= 4) continue;
    const hWords = entry.heading
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
    if (hWords.length === 0) continue;
    const normWords = hWords.map(normalizeMorphToken);
    for (const nw of new Set(normWords)) {
      headingDf.set(nw, (headingDf.get(nw) ?? 0) + 1);
    }
    tokenizedHeadings.push({ entry, words: hWords, normStr: normWords.join(' ') });
  }
  const totalHeadedPages = Math.max(1, tokenizedHeadings.length);
  const isRunningHeaderToken = (normWord: string): boolean => {
    const df = headingDf.get(normWord) ?? 0;
    return df >= 5 && df / totalHeadedPages > 0.18;
  };
  const headingIdf = (normWord: string): number => {
    const df = headingDf.get(normWord) ?? 1;
    return Math.log((totalHeadedPages + 1) / (df + 1));
  };

  // Build salient 2-gram phrases from the cleaned query (skipping pairs made purely of running-header words)
  const bigrams: Array<{ phrase: string; idfBoost: number }> = [];
  for (let i = 0; i + 1 < qTokens.length; i++) {
    const a = normalizeMorphToken(qTokens[i]!);
    const b = normalizeMorphToken(qTokens[i + 1]!);
    if (isRunningHeaderToken(a) && isRunningHeaderToken(b)) continue;
    const avgIdf = (headingIdf(a) + headingIdf(b)) * 0.5;
    bigrams.push({ phrase: `${a} ${b}`, idfBoost: Math.max(2.0, Math.min(6.0, avgIdf * 1.4)) });
  }

  const hits: Array<{ pageIndex: number; heading: string; score: number }> = [];
  for (const { entry, words: hWords, normStr: hNormStr } of tokenizedHeadings) {
    if (startPage !== undefined && entry.pageIndex < startPage) continue;
    if (endPage !== undefined && entry.pageIndex > endPage) continue;

    let score = 0;
    let matchedDistinct = 0;
    let matchedBigram = false;
    for (const bg of bigrams) {
      if (hNormStr.includes(bg.phrase)) {
        score += bg.idfBoost;
        matchedBigram = true;
      }
    }
    for (const hw of new Set(hWords)) {
      const hwNorm = normalizeMorphToken(hw);
      if (isRunningHeaderToken(hwNorm)) continue;
      const idf = headingIdf(hwNorm);
      if (GENERIC_OUTLINE_WORDS.has(hw)) {
        if (qTokens.includes(hw) || qNormSet.has(hwNorm)) score += 0.35 * Math.min(2.0, idf);
        continue;
      }
      if (qTokens.includes(hw) || qNormSet.has(hwNorm)) {
        score += (/\d/.test(hw) ? 1.15 : 0.9) * Math.max(0.8, idf);
        matchedDistinct++;
      } else if (hw.length >= 5 && qLower.includes(hw)) {
        score += 0.6 * Math.max(0.6, idf);
        matchedDistinct++;
      }
    }
    // Primary statement/chapter pages outrank footnote detail pages (`NOTE 3. ...`) on top-line queries,
    // EXCEPT when the query explicitly asks for granular breakdowns, disclosures, segments, restructuring,
    // litigation, debt schedules, errata, or footnotes.
    const isFootnote = /\bnote\s+\d+\b/i.test(entry.heading);
    const isPrimaryHeader = /\b(?:consolidated|statement\s+of|balance\s+sheet|table\s+\d+|figure\s+\d+)\b/i.test(
      entry.heading,
    );
    const detailIntent = isDetailNoteQuery(query);
    if (detailIntent) {
      if (isFootnote) score *= 1.15;
      else if (isPrimaryHeader) score *= 1.1;
    } else {
      if (isPrimaryHeader && !isFootnote) score *= 1.4;
      if (isFootnote) score *= 0.68;
    }

    if (score >= 3.2 && (matchedDistinct >= 1 || matchedBigram)) {
      hits.push({ pageIndex: entry.pageIndex, heading: entry.heading, score });
    }
  }
  hits.sort((a, b) => b.score - a.score || a.pageIndex - b.pageIndex);
  return hits.slice(0, 12);
}

function isPredominantlyCjk(text: string): boolean {
  const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
  const ascii = (text.match(/[A-Za-z]/g) ?? []).length;
  return cjk >= 4 && cjk / Math.max(1, cjk + ascii) >= 0.35;
}

/**
 * Splits a page into overlapping windows prefixed with its structural section
 * heading so dense embeddings capture both table/body text and section context.
 */
export function chunkPageForEmbedding(
  heading: string,
  rawText: string,
  options: { chunkSize?: number; overlap?: number; maxChunksPerPage?: number } = {},
): Array<{ chunkIndex: number; text: string; snippet: string }> {
  const chunkSize = options.chunkSize ?? 1100;
  const overlap = options.overlap ?? 180;
  const maxChunks = options.maxChunksPerPage ?? 6;
  const healed = healPdfKerning(rawText).replace(/\s+/g, ' ').trim();
  const cleanHead = healPdfKerning(heading).trim();
  if (!healed && !cleanHead) return [];
  const prefix = cleanHead ? `[${cleanHead}] ` : '';

  if (healed.length <= chunkSize) {
    const full = `${prefix}${healed}`.trim();
    return [{ chunkIndex: 0, text: full, snippet: full.slice(0, 240) }];
  }

  const out: Array<{ chunkIndex: number; text: string; snippet: string }> = [];
  const step = Math.max(200, chunkSize - overlap);
  for (let start = 0, idx = 0; start < healed.length && idx < maxChunks; start += step, idx++) {
    const slice = healed.slice(start, start + chunkSize).trim();
    if (!slice) break;
    const full = `${prefix}${slice}`;
    out.push({ chunkIndex: idx, text: full, snippet: slice.slice(0, 240) });
    if (start + chunkSize >= healed.length) break;
  }
  return out;
}

/**
 * Incrementally computes and persists chunk embeddings into `search.sqlite` for
 * any pages not yet embedded by `provider.model`.
 */
export async function ensureEmbeddingsIndexed(
  index: SearchIndex,
  provider: EmbeddingProvider,
  options: {
    batchChunks?: number;
    maxPages?: number;
    signal?: AbortSignal;
    onProgress?: (embeddedPages: number, totalPages: number) => void;
  } = {},
): Promise<{ newlyEmbeddedPages: number; totalEmbeddedPages: number; totalChunks: number }> {
  const allPages = index.listAllPages();
  const already = index.getEmbeddedPages(provider.model);
  const pending = allPages
    .filter((p) => !already.has(p.pageIndex))
    .slice(0, options.maxPages ?? allPages.length);

  if (pending.length === 0) {
    return { newlyEmbeddedPages: 0, totalEmbeddedPages: already.size, totalChunks: 0 };
  }

  const batchLimit = Math.max(8, Math.min(128, options.batchChunks ?? 32));
  interface PendingChunk {
    pageIndex: number;
    chunkIndex: number;
    text: string;
    snippet: string;
  }

  let buffer: PendingChunk[] = [];
  let embeddedPages = already.size;
  let totalChunks = 0;
  const completedPages = new Set<number>();

  const flush = async () => {
    if (buffer.length === 0) return;
    const vecs = await provider.embedPassages(
      buffer.map((c) => c.text),
      options.signal,
    );
    const rows: VectorChunkInput[] = [];
    for (let i = 0; i < buffer.length; i++) {
      const c = buffer[i]!;
      const vec = vecs[i];
      if (!vec) continue;
      rows.push({
        pageIndex: c.pageIndex,
        chunkIndex: c.chunkIndex,
        snippet: c.snippet,
        vector: vec,
      });
      completedPages.add(c.pageIndex);
    }
    index.upsertPageEmbeddings(provider.model, rows);
    totalChunks += rows.length;
    embeddedPages = already.size + completedPages.size;
    options.onProgress?.(embeddedPages, allPages.length);
    buffer = [];
  };

  for (const page of pending) {
    if (options.signal?.aborted) break;
    const chunks = chunkPageForEmbedding(page.heading, page.content);
    for (const ch of chunks) {
      buffer.push({ pageIndex: page.pageIndex, ...ch });
      if (buffer.length >= batchLimit) await flush();
    }
  }
  await flush();

  return {
    newlyEmbeddedPages: completedPages.size,
    totalEmbeddedPages: already.size + completedPages.size,
    totalChunks,
  };
}

/**
 * Production 4-Channel Hybrid Search (Dense Vector + Heading-Weighted FTS5 BM25
 * + Deterministic Technical Symbol Index + L0 Outline Scoping) fused via RRF.
 */
export async function hybridSearch(
  index: SearchIndex,
  rawQuery: string,
  options: HybridSearchOptions = {},
): Promise<HybridSearchResult> {
  const maxResults = Math.max(1, Math.min(50, options.maxResults ?? 15));
  const cleanedQuery = cleanRetrievalQuery(rawQuery);
  const isCjkQuery = isPredominantlyCjk(cleanedQuery);
  const symbols = extractQuerySymbols(cleanedQuery);
  const keywords = extractContentKeywords(cleanedQuery, 12);
  const ftsQuery = keywords.join(' ') || cleanedQuery;
  const pageCount = options.pageCount ?? Math.max(1, index.indexedCount());
  const outlineRanges = options.outline?.length ? inferOutlineRanges(cleanedQuery, options.outline, pageCount) : [];
  const { facets, years } = extractEvidenceFacets(rawQuery, cleanedQuery, options.facets);
  const detailIntent = isDetailNoteQuery(rawQuery) || isDetailNoteQuery(cleanedQuery);
  const allPageHeadings = index.getPageHeadings();
  const pageHeadingHits = inferPageHeadingMatches(
    cleanedQuery,
    allPageHeadings,
    options.startPage,
    options.endPage,
  );

  // Adaptive channel weights:
  // - Cross-lingual CJK queries rely heavily on multilingual dense embeddings so a
  //   single stray English token (e.g. "ResNet") in BM25 cannot outvote semantic matches.
  // - Same-language technical/financial queries balance lexical BM25 + structural
  //   page headings + exact symbols with dense embeddings as semantic boost/paraphrase.
  const hasRichNativeOutline = (options.outline?.length ?? 0) >= 25;
  const vecWeight = isCjkQuery ? 4.0 : 1.25;
  const ftsStrictWeight = isCjkQuery ? 0.55 : hasRichNativeOutline ? 2.55 : 1.85;
  const ftsOrWeight = isCjkQuery ? 0.35 : 1.35;
  const pageHeadingWeight = isCjkQuery ? 0.8 : hasRichNativeOutline ? 1.15 : 2.8;

  const channels: Array<{ name: string; weight: number; pages: number[] }> = [];
  const metaByPage = new Map<number, { heading: string; snippet: string; matchCount: number; vectorCosine?: number }>();

  const recordMeta = (
    pageIndex: number,
    meta: { heading?: string; snippet?: string; matchCount?: number; vectorCosine?: number },
  ) => {
    const prev = metaByPage.get(pageIndex);
    if (!prev) {
      metaByPage.set(pageIndex, {
        heading: meta.heading ?? '',
        snippet: meta.snippet ?? '',
        matchCount: meta.matchCount ?? 1,
        ...(meta.vectorCosine !== undefined ? { vectorCosine: meta.vectorCosine } : {}),
      });
    } else {
      if (meta.heading && !prev.heading) prev.heading = meta.heading;
      if (meta.snippet && (!prev.snippet || meta.snippet.length > prev.snippet.length)) prev.snippet = meta.snippet;
      if (meta.matchCount && meta.matchCount > prev.matchCount) prev.matchCount = meta.matchCount;
      if (meta.vectorCosine !== undefined && (prev.vectorCosine === undefined || meta.vectorCosine > prev.vectorCosine)) {
        prev.vectorCosine = meta.vectorCosine;
      }
    }
  };

  // Channel 1: Dense Vector Cosine Similarity (when embeddings exist for the configured model)
  let usedVector = false;
  let topVectorCosine = 0;
  const provider = options.embeddingProvider;
  if (provider && index.embeddedPageCount(provider.model) > 0) {
    const qVec = options.queryVector ?? (await provider.embedQuery(cleanedQuery, options.signal));
    const vecHits = index.vectorSearch(qVec, provider.model, {
      maxResults: Math.max(20, maxResults * 2),
      startPage: options.startPage,
      endPage: options.endPage,
    });
    if (vecHits.length > 0) {
      usedVector = true;
      topVectorCosine = vecHits[0]!.maxCosine;
      channels.push({ name: 'dense-vector', weight: vecWeight, pages: vecHits.map((h) => h.pageIndex) });
      for (const h of vecHits) {
        recordMeta(h.pageIndex, { heading: h.heading, snippet: h.snippet, vectorCosine: h.maxCosine });
      }
    }
  }

  // Channel 2: Deterministic Technical Symbol Inverted Index
  let explicitSymbolMissing = false;
  if (symbols.length > 0) {
    const symPages: number[] = [];
    let matchedAny = false;
    const primaryRange = outlineRanges[0];
    for (const sym of symbols) {
      const scoped = primaryRange
        ? index.lookupSymbol(sym, maxResults * 2, primaryRange.startPage, primaryRange.endPage)
        : [];
      let hits =
        scoped.length > 0 ? scoped : index.lookupSymbol(sym, maxResults * 2, options.startPage, options.endPage);
      if (hits.length === 0) {
        const genericSym = stripPeripheralInstanceSuffix(sym);
        if (genericSym) {
          hits = index.lookupSymbol(genericSym, maxResults * 2, options.startPage, options.endPage);
        }
      }
      if (hits.length > 0) {
        matchedAny = true;
        for (const h of hits) {
          symPages.push(h.pageIndex);
          recordMeta(h.pageIndex, { heading: h.symbol, snippet: h.context, matchCount: 2 });
        }
      }
    }
    if (matchedAny) {
      channels.push({ name: 'symbol-index', weight: 2.8, pages: symPages });
    } else {
      explicitSymbolMissing = true;
    }
  }

  // Channel 2b: Synthesized compound hardware register symbols (`CAN1` + `CR1` -> `CAN1_CR1`)
  const compoundSyms = synthesizeCompoundSymbols(cleanedQuery);
  if (compoundSyms.length > 0) {
    const compPages: number[] = [];
    for (const sym of compoundSyms) {
      for (const h of index.lookupSymbol(sym, maxResults, options.startPage, options.endPage)) {
        compPages.push(h.pageIndex);
        recordMeta(h.pageIndex, { heading: h.symbol, snippet: h.context, matchCount: 2 });
      }
    }
    if (compPages.length > 0) {
      channels.push({ name: 'compound-symbol', weight: 2.4, pages: compPages });
    }
  }

  // Channel 3a: L0 Outline Chapter-Scoped FTS5 BM25 (independent channel per top matched chapter)
  const outlineWeights = [2.1, 1.7, 1.4];
  for (let i = 0; i < Math.min(3, outlineRanges.length); i++) {
    const r = outlineRanges[i]!;
    const startP = options.startPage !== undefined ? Math.max(options.startPage, r.startPage) : r.startPage;
    const endP = options.endPage !== undefined ? Math.min(options.endPage, r.endPage) : r.endPage;
    if (startP > endP) continue;
    const scopedHits = index.search(ftsQuery, {
      mode: 'auto',
      startPage: startP,
      endPage: endP,
      maxResults: maxResults,
      preferOr: keywords.length >= 4,
    });
    // Always seed the exact TOC section start page when bookmark title matched strongly
    // (e.g. `47.9.1 I2C control register 1 (I2C_CR1)` -> p.2001 in a 3,329p manual).
    const tocPages: number[] = [];
    if (r.score >= 4.5 && startP === r.startPage && r.endPage - r.startPage <= 8) {
      tocPages.push(r.startPage);
      const preview = index.getPageContent(r.startPage)?.replace(/\s+/g, ' ').trim().slice(0, 220) ?? '';
      recordMeta(r.startPage, { heading: r.title, snippet: preview, matchCount: 2 });
    }
    for (const h of scopedHits) {
      tocPages.push(h.pageIndex);
      recordMeta(h.pageIndex, { heading: h.heading, snippet: h.snippet, matchCount: h.matchCount });
    }
    if (tocPages.length > 0) {
      channels.push({
        name: `toc-scoped-${i + 1}`,
        weight: outlineWeights[i] ?? 1.4,
        pages: tocPages,
      });
    }
  }

  // Channel 3b: Page-Top Structural Heading Channel (recovers exact financial statements / chapters
  // even when a PDF ships without native `/Outlines` bookmarks).
  // Skip for CJK cross-lingual queries when dense vectors are already active to avoid stray ASCII bias.
  if (pageHeadingHits.length > 0 && !(isCjkQuery && usedVector && symbols.length === 0)) {
    channels.push({
      name: 'page-heading',
      weight: pageHeadingWeight,
      pages: pageHeadingHits.map((h) => h.pageIndex),
    });
    for (const h of pageHeadingHits) {
      const preview = index.getPageContent(h.pageIndex)?.replace(/\s+/g, ' ').trim().slice(0, 220) ?? '';
      recordMeta(h.pageIndex, { heading: h.heading, snippet: preview, matchCount: 2 });
    }
  }

  // Channel 4: Global Heading-Weighted FTS5 BM25 (strict AND + weighted OR for multi-term natural queries)
  const ftsStrict = index.search(ftsQuery, {
    mode: 'auto',
    startPage: options.startPage,
    endPage: options.endPage,
    maxResults: maxResults * 2,
  });
  if (ftsStrict.length > 0) {
    channels.push({ name: 'fts5-bm25', weight: ftsStrictWeight, pages: ftsStrict.map((h) => h.pageIndex) });
    for (const h of ftsStrict) {
      recordMeta(h.pageIndex, { heading: h.heading, snippet: h.snippet, matchCount: h.matchCount });
    }
  }
  if (keywords.length >= 3 && !(isCjkQuery && usedVector && symbols.length === 0)) {
    const ftsOr = index.search(ftsQuery, {
      mode: 'auto',
      startPage: options.startPage,
      endPage: options.endPage,
      maxResults: maxResults * 2,
      preferOr: true,
    });
    if (ftsOr.length > 0) {
      channels.push({ name: 'fts5-or-bm25', weight: ftsOrWeight, pages: ftsOr.map((h) => h.pageIndex) });
      for (const h of ftsOr) {
        recordMeta(h.pageIndex, { heading: h.heading, snippet: h.snippet, matchCount: h.matchCount });
      }
    }
  }

  // Channel 5: Orthogonal Per-Facet Recall Channels (ensures every distinct evidence slot
  // in multi-hop / multi-statement / comparative queries enters the Top-30 candidate pool).
  if (facets.length >= 2 && !(isCjkQuery && usedVector && symbols.length === 0)) {
    const facetScale = 1 / Math.sqrt(facets.length);
    for (let i = 0; i < facets.length; i++) {
      const f = facets[i]!;
      const fFts = index.search(f.query, {
        mode: 'auto',
        startPage: options.startPage,
        endPage: options.endPage,
        maxResults: 8,
        preferOr: f.tokens.length >= 3,
      });
      if (fFts.length > 0) {
        channels.push({
          name: `facet-fts-${i + 1}`,
          weight: 1.15 * facetScale,
          pages: fFts.map((h) => h.pageIndex),
        });
        for (const h of fFts) {
          recordMeta(h.pageIndex, { heading: h.heading, snippet: h.snippet, matchCount: h.matchCount });
        }
      }
      const fHeads = inferPageHeadingMatches(f.query, allPageHeadings, options.startPage, options.endPage);
      if (fHeads.length > 0) {
        channels.push({
          name: `facet-head-${i + 1}`,
          weight: 1.65 * facetScale,
          pages: fHeads.slice(0, 6).map((h) => h.pageIndex),
        });
        for (const h of fHeads.slice(0, 6)) {
          const preview = index.getPageContent(h.pageIndex)?.replace(/\s+/g, ' ').trim().slice(0, 220) ?? '';
          recordMeta(h.pageIndex, { heading: h.heading, snippet: preview, matchCount: 2 });
        }
      }
    }
  }

  // Reciprocal Rank Fusion (k = 60)
  const rrfK = 60;
  const fused = new Map<number, { score: number; channel: string; bestContrib: number }>();
  for (const ch of channels) {
    const seen = new Set<number>();
    let rank = 0;
    for (const p of ch.pages) {
      if (seen.has(p)) continue;
      seen.add(p);
      rank++;
      const contrib = ch.weight / (rrfK + rank);
      const prev = fused.get(p);
      if (!prev) {
        fused.set(p, { score: contrib, channel: ch.name, bestContrib: contrib });
      } else {
        prev.score += contrib;
        if (contrib > prev.bestContrib) {
          prev.bestContrib = contrib;
          prev.channel = ch.name;
        }
      }
    }
  }

  const baseRanked = [...fused.entries()]
    .map(([pageIndex, v]) => ({ pageIndex, score: v.score, channel: v.channel }))
    .sort((a, b) => b.score - a.score || a.pageIndex - b.pageIndex);

  // Coverage-Aware Submodular Top-K Reranking:
  // Greedily maximizes base RRF relevance × marginal uncovered facet coverage while
  // dampening duplicate/adjacent pages that add zero new evidence facets.
  const rerankPoolSize = Math.min(baseRanked.length, Math.max(24, maxResults * 2));
  const pool = baseRanked.slice(0, rerankPoolSize);
  const headingSig = (h: string): string =>
    h
      .toLowerCase()
      .replace(/\d+/g, '#')
      .replace(/[^a-z#\u4e00-\u9fff]+/g, ' ')
      .trim()
      .slice(0, 48);

  const pageFacetScores = new Map<number, number[]>();
  const pageCoveredLabels = new Map<number, string[]>();
  const pageSigs = new Map<number, string>();

  if (pool.length > 1) {
    for (const cand of pool) {
      const meta = metaByPage.get(cand.pageIndex);
      const headingRaw = meta?.heading ?? '';
      pageSigs.set(cand.pageIndex, headingSig(headingRaw));
      if (facets.length === 0) continue;

      const rawContent = index.getPageContent(cand.pageIndex) ?? meta?.snippet ?? '';
      const normHead = healPdfKerning(headingRaw).toLowerCase();
      const normBody = healPdfKerning(rawContent.slice(0, 12_000)).toLowerCase();
      const yearHits = years.filter((y) => normBody.includes(y) || normHead.includes(y)).length;
      const multiYearBonus = years.length >= 2 && yearHits >= 2 ? 0.16 : 0;

      const scores: number[] = [];
      const labels: string[] = [];
      for (const f of facets) {
        let tokenHits = 0;
        let headHits = 0;
        for (const t of f.normTokens) {
          const inHead = normHead.includes(t);
          const inBody = normBody.includes(t);
          if (inHead) {
            headHits++;
            tokenHits += 1;
          } else if (inBody) {
            tokenHits += 1;
          }
        }
        let bigramHit = false;
        for (const bg of f.bigrams) {
          if (normHead.includes(bg) || normBody.includes(bg)) {
            bigramHit = true;
            break;
          }
        }
        const denom = Math.max(1, f.normTokens.length);
        let cov = tokenHits / denom;
        if (headHits > 0) cov = Math.min(1, cov + 0.25 * (headHits / denom));
        if (bigramHit) cov = Math.min(1, cov + 0.25);
        if (cov >= 0.45 && multiYearBonus > 0) cov = Math.min(1, cov + multiYearBonus);
        scores.push(cov);
        if (cov >= 0.55) labels.push(f.label);
      }
      pageFacetScores.set(cand.pageIndex, scores);
      pageCoveredLabels.set(cand.pageIndex, labels);
    }
  }

  let ranked: Array<{ pageIndex: number; score: number; channel: string; coveredFacets?: string[] }>;
  if (pool.length <= 1) {
    ranked = pool;
  } else {
    const remaining = [...pool];
    const selected: Array<{ pageIndex: number; score: number; channel: string; coveredFacets?: string[] }> = [];
    const covered = new Array<number>(facets.length).fill(0);
    const seenSigs = new Set<string>();
    const selectedPages: number[] = [];
    const targetCount = Math.min(maxResults, remaining.length);

    for (let slot = 0; slot < targetCount; slot++) {
      let bestIdx = 0;
      let bestEff = -1;

      for (let i = 0; i < remaining.length; i++) {
        const cand = remaining[i]!;
        const fScores = pageFacetScores.get(cand.pageIndex);
        let eff = cand.score;

        if (facets.length >= 2 && fScores) {
          if (slot === 0) {
            const totalCov = fScores.reduce((s, v) => s + v, 0) / facets.length;
            eff *= 1 + 0.28 * totalCov;
          } else {
            let marginalGain = 0;
            for (let fi = 0; fi < facets.length; fi++) {
              const gain = Math.max(0, (fScores[fi] ?? 0) - covered[fi]!);
              marginalGain += gain;
            }
            const sig = pageSigs.get(cand.pageIndex) ?? '';
            const isDupHeading = sig.length >= 8 && seenSigs.has(sig);
            const isAdjacent = selectedPages.some((sp) => Math.abs(sp - cand.pageIndex) <= 1);
            const dupPenalty = marginalGain < 0.2 && (isDupHeading || isAdjacent) ? 0.78 : 1.0;
            eff *= (1 + 0.95 * marginalGain) * dupPenalty;
          }
        } else if (slot >= 1) {
          // Single-facet query: keep rank #1 untouched, gently diversify slots 2..K against exact duplicate headings
          const sig = pageSigs.get(cand.pageIndex) ?? '';
          const isDupHeading = sig.length >= 8 && seenSigs.has(sig);
          if (isDupHeading) eff *= 0.88;
        }

        if (eff > bestEff) {
          bestEff = eff;
          bestIdx = i;
        }
      }

      const chosen = remaining.splice(bestIdx, 1)[0]!;
      const cScores = pageFacetScores.get(chosen.pageIndex);
      if (cScores) {
        for (let fi = 0; fi < facets.length; fi++) {
          covered[fi] = Math.max(covered[fi]!, cScores[fi] ?? 0);
        }
      }
      const sig = pageSigs.get(chosen.pageIndex) ?? '';
      if (sig.length >= 8) seenSigs.add(sig);
      selectedPages.push(chosen.pageIndex);
      const covLabels = pageCoveredLabels.get(chosen.pageIndex);
      selected.push({
        ...chosen,
        ...(covLabels && covLabels.length > 0 ? { coveredFacets: covLabels } : {}),
      });
    }

    ranked = selected;
  }

  // Calibrated abstention logic:
  // 1) Explicit queried technical symbol (e.g. SPI7_CR1, 0x40099900, Table 999) missing everywhere -> abstain.
  // 2) No hits at all -> abstain.
  // 3) When dense vectors are active, only abstain if BOTH top cosine is very weak AND no exact symbol matched.
  let abstained = ranked.length === 0 || explicitSymbolMissing;
  if (!abstained && usedVector && options.minVectorCosine !== undefined) {
    if (topVectorCosine < options.minVectorCosine && symbols.length === 0) abstained = true;
  }

  const hits: HybridSearchHit[] = abstained
    ? []
    : ranked.map((r) => {
        const meta = metaByPage.get(r.pageIndex);
        return {
          pageIndex: r.pageIndex,
          heading: meta?.heading ?? '',
          snippet: meta?.snippet ?? '',
          matchCount: meta?.matchCount ?? 1,
          score: Math.round(r.score * 10_000) / 10_000,
          channel: r.channel,
          ...(meta?.vectorCosine !== undefined ? { vectorCosine: Math.round(meta.vectorCosine * 10_000) / 10_000 } : {}),
          ...(r.coveredFacets && r.coveredFacets.length > 0 ? { coveredFacets: r.coveredFacets } : {}),
        };
      });

  const debugParts = [
    usedVector ? `vecTop=${topVectorCosine.toFixed(3)}` : null,
    isCjkQuery ? 'CJK' : null,
    detailIntent ? 'detailNote' : null,
    facets.length >= 2 ? `facets=[${facets.map((f) => f.label).join('; ')}]` : null,
    symbols.length > 0 ? `syms=[${symbols.join(',')}]` : null,
    outlineRanges.length > 0
      ? `toc=[${outlineRanges.map((r) => `${r.title}(p.${r.startPage + 1}-${r.endPage + 1})`).join('; ')}]`
      : null,
    pageHeadingHits.length > 0
      ? `pHead=[${pageHeadingHits.slice(0, 3).map((h) => `p.${h.pageIndex + 1}:${h.heading.slice(0, 32)}`).join('; ')}]`
      : null,
    explicitSymbolMissing ? 'MISSING_SYMBOL' : null,
  ].filter(Boolean);

  return {
    hits,
    cleanedQuery,
    abstained,
    usedVector,
    ...(facets.length > 0 ? { facets: facets.map((f) => f.label) } : {}),
    debug: debugParts.join(' | ') || undefined,
  };
}
