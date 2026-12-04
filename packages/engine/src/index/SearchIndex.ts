/**
 * Persistent SQLite FTS5 + technical symbol index per document.
 *
 * Designed specifically for developer manuals, chip datasheets (1000–5000+ pages)
 * and academic papers:
 * - Preserves `_`, `-`, `.`, `:` inside FTS5 tokens so identifiers like `SPI_CR1`,
 *   `RCC_AHB1ENR`, `0x40013000`, `28.5.1`, and `t_SU:DAT` are indexed atomically.
 * - Supports prefix queries (`SPI_*`), weighted BM25 (headings boosted 5x over body),
 *   page-range scoping, exact symbol lookup, and deterministic verbatim quote checks.
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { nowIso } from '../util';
import { decodeFloat32Vector, dotProduct, encodeFloat32Vector } from './embeddingProvider';

type Row = Record<string, unknown>;

export interface SearchHit {
  pageIndex: number;
  heading: string;
  snippet: string;
  matchCount: number;
  score: number;
}

export interface SymbolHit {
  symbol: string;
  pageIndex: number;
  kind: 'register' | 'hex' | 'anchor';
  context: string;
}

export interface SearchOptions {
  mode?: 'auto' | 'exact' | 'symbol';
  /** Optional inclusive 0-based page bounds to scope search to a single chapter/peripheral. */
  startPage?: number;
  endPage?: number;
  maxResults?: number;
  /** When true, runs FTS5 OR-BM25 directly (useful for natural-language multi-keyword queries). */
  preferOr?: boolean;
  /** Optional distinct evidence sub-requirements for coverage-aware Top-K reranking (e.g. ["Net income", "Total assets"]). */
  facets?: readonly string[];
}

export interface VectorChunkInput {
  pageIndex: number;
  chunkIndex: number;
  snippet: string;
  vector: Float32Array;
}

export interface VectorSearchHit {
  pageIndex: number;
  heading: string;
  snippet: string;
  /** Aggregated cosine similarity score (max chunk cosine + multi-chunk bonus). */
  score: number;
  /** Raw best single-chunk cosine similarity in [-1, 1]. */
  maxCosine: number;
}

export interface ExtractedSymbol {
  symbol: string;
  kind: 'register' | 'hex' | 'anchor';
  context: string;
}

/** Deterministic technical symbol extractor (registers, macros, hex addresses, Figure/Table anchors). */
export function extractTechnicalSymbols(text: string): ExtractedSymbol[] {
  if (!text) return [];
  const seen = new Map<string, ExtractedSymbol>();
  const lines = text.split(/\r?\n/);

  const add = (symbol: string, kind: ExtractedSymbol['kind'], line: string) => {
    const key = symbol.toLowerCase();
    if (seen.has(key) || seen.size >= 120) return;
    seen.set(key, { symbol, kind, context: line.replace(/\s+/g, ' ').trim().slice(0, 160) });
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1. Hardware registers / macros / snake-case uppercase identifiers (e.g. SPI_CR1, RCC_AHB1ENR, DMA_SxCR).
    for (const m of line.matchAll(/\b([A-Z][A-Z0-9]{1,9}_[A-Z0-9_]{1,24})\b/g)) {
      const sym = m[1]!;
      if (sym.length >= 4 && !/^_+$/.test(sym)) add(sym, 'register', line);
    }

    // 2. Hex addresses / offsets on address/register lines (e.g. 0x40013000, 0x00, 0x00000000).
    if (/offset|address|base|reset|mask|0x[0-9a-f]{4,}/i.test(line)) {
      for (const m of line.matchAll(/\b(0x[0-9A-Fa-f]{2,8})\b/g)) {
        add(m[1]!, 'hex', line);
      }
    }

    // 3. Figure / Table / Register numbered anchors.
    for (const m of line.matchAll(/\b((?:Figure|Fig\.|Table)\s+\d+(?:\.\d+)?)\b/gi)) {
      add(m[1]!.replace(/\s+/g, ' '), 'anchor', line);
    }
  }

  return [...seen.values()];
}

/**
 * Heals common `pdf.js` kerning split artifacts (e.g. `Cash Flow s` -> `Cash Flows`,
 * `Statement s` -> `Statements`) strictly for search/embedding normalization
 * without mutating verbatim `pages_meta.content`.
 */
export function healPdfKerning(rawText: string): string {
  if (!rawText) return '';
  return rawText.replace(/\b([A-Za-z]{3,})\s+([sS])\b(?![A-Za-z])/g, '$1$2');
}

/**
 * Normalizes a candidate page-top line into a digit-invariant template so
 * repeating running headers (`RM0999 Manual | Page 1152 | SPI2`, `3M Company
 * and Subsidiaries`) can be detected unsupervised across pages in O(N).
 */
export function normalizeHeaderTemplate(line: string): string {
  return line
    .toLowerCase()
    .replace(/\bpage\s+\d+(?:\s+of\s+\d+)?\b/gi, 'page #')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Identifies repeating running-header templates across a batch of PDF pages
 * (lines occurring at the top of `>= 4` pages, such as book/chapter running
 * titles or company names on SEC filings).
 */
export function detectRepeatingPageHeaders(
  pages: ReadonlyArray<{ text: string }>,
  minRepeats = 4,
): Set<string> {
  if (pages.length < minRepeats) return new Set();
  const counts = new Map<string, number>();
  for (const page of pages) {
    if (!page.text) continue;
    const seenOnPage = new Set<string>();
    const topLines = page.text
      .split(/\r?\n/)
      .map((l) =>
        healPdfKerning(l)
          .replace(/^(?:table\s+of\s+contents\b[\s|·\-:]*)+/i, '')
          .replace(/\s+/g, ' ')
          .trim(),
      )
      .filter(Boolean)
      .slice(0, 4);
    for (const rawLine of topLines) {
      const line = rawLine.length > 220 ? rawLine.slice(0, 220) : rawLine;
      if (line.length < 4) continue;
      const tpl = normalizeHeaderTemplate(line);
      if (!tpl || seenOnPage.has(tpl)) continue;
      seenOnPage.add(tpl);
      counts.set(tpl, (counts.get(tpl) ?? 0) + 1);
    }
  }
  const repeating = new Set<string>();
  for (const [tpl, count] of counts.entries()) {
    if (count >= minRepeats) repeating.add(tpl);
  }
  return repeating;
}

/**
 * Extracts a concise structural heading from the top lines of a PDF page when
 * the PDF has no native `/Outlines` bookmark entry for that page (e.g. SEC
 * 10-K/10-Q filings, arXiv papers without bookmarks, or OCR'd engineering PDFs).
 * Automatically skips repeating running-header templates when provided.
 */
export function extractInferredPageHeading(
  rawText: string,
  repeatingHeaders?: ReadonlySet<string>,
): string {
  if (!rawText) return '';
  const lines = rawText
    .split(/\r?\n/)
    .map((l) =>
      healPdfKerning(l)
        .replace(/^(?:table\s+of\s+contents\b[\s|·\-:]*)+/i, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(Boolean)
    .slice(0, 10);

  const picked: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.length > 220 ? rawLine.slice(0, 220) : rawLine;
    if (line.length < 4) continue;
    // Skip bare page numbers, running TOC links, dates-only, or pure numeric table rows
    if (/^(?:table\s+of\s+contents|page\s+\d+(?:\s+of\s+\d+)?|\d{1,5}|[-–—•·|]+)$/i.test(line)) continue;
    if (/^[\d\s.,$%()\-+/:]+$/.test(line)) continue;
    // Skip unsupervised repeating running page headers (e.g. company name or manual running banner)
    if (repeatingHeaders && repeatingHeaders.has(normalizeHeaderTemplate(line))) continue;
    // Favor structural headers: Item N / Chapter N / Section N / ALL-CAPS titles / financial & paper headings
    const isStructural =
      /^(?:item\s+\d+|note\s+\d+|chapter\s+\d+|section\s+\d+|appendix\s+[a-z]|\d+(?:\.\d+){0,2}\s+[A-Z]|consolidated\s+statements?|balance\s+sheets?|statements?\s+of\s+|table\s+\d+|figure\s+\d+)/i.test(
        line,
      ) ||
      /\b(?:consolidated\s+statements?\s+of|consolidated\s+balance\s+sheets?|statements?\s+of\s+(?:income|operations|cash\s+flows?|financial\s+position))\b/i.test(
        line,
      ) ||
      (line.length <= 96 && /^[A-Z][A-Z0-9\s,&\-():/]+$/.test(line)) ||
      (picked.length === 0 && line.length <= 120 && !/[.;]$/.test(line));
    if (isStructural) {
      picked.push(line.slice(0, 140));
      if (picked.length >= 2) break;
    }
  }
  return picked.join(' · ').slice(0, 240);
}

/**
 * Appends space-split sub-tokens for compound technical identifiers (`SPI2_CR1` ->
 * `SPI2 CR1`, `WAL_SYNC_METHOD` -> `WAL SYNC METHOD`) and heals kerning splits
 * strictly inside the FTS5 search index so BOTH exact atomic symbol queries AND
 * split natural-language queries rank the true definition page #1.
 * `pages_meta.content` remains 100% verbatim for `verify_quote` and `exact` search.
 */
function buildFtsIndexableText(rawText: string): string {
  if (!rawText) return '';
  const healed = healPdfKerning(rawText);
  const decomposed: string[] = [];
  const seen = new Set<string>();
  for (const m of healed.matchAll(/\b([A-Za-z][A-Za-z0-9]{1,12}_[A-Za-z0-9_]{1,28})\b/g)) {
    const token = m[1]!;
    if (seen.has(token)) continue;
    seen.add(token);
    const parts = token.split('_').filter((p) => p.length >= 2);
    if (parts.length >= 2) decomposed.push(parts.join(' '));
    if (seen.size >= 160) break;
  }
  return decomposed.length > 0 ? `${healed}\n${decomposed.join(' ')}` : healed;
}

/** Safely converts a user or Agent search query into an FTS5 MATCH expression. */
function buildFtsQuery(raw: string, preferOr = false): string | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  // Support explicit wildcard prefix queries like `SPI_*` or `DMA*`.
  const parts = cleaned
    .split(/\s+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 12);
  if (parts.length === 0) return null;

  const exprs: string[] = [];
  for (const token of parts) {
    if (token.endsWith('*') && token.length >= 2) {
      const stem = token.slice(0, -1).replace(/["'`()]/g, '');
      if (stem) exprs.push(`"${stem}"*`);
    } else {
      const safe = token.replace(/["'`()]/g, '');
      if (safe) exprs.push(`"${safe}"`);
    }
  }
  if (exprs.length === 0) return null;
  return exprs.join(preferOr ? ' OR ' : ' AND ');
}

export class SearchIndex {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  static open(path: string): SearchIndex {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    if (path !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = NORMAL');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS pages_meta (
        page_index INTEGER PRIMARY KEY,
        heading TEXT NOT NULL DEFAULT '',
        char_count INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL DEFAULT '',
        indexed_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
        page_index UNINDEXED,
        heading,
        content,
        tokenize = "unicode61 tokenchars '_-.:'"
      );

      CREATE TABLE IF NOT EXISTS symbols (
        symbol TEXT NOT NULL,
        symbol_lower TEXT NOT NULL,
        page_index INTEGER NOT NULL,
        kind TEXT NOT NULL,
        context TEXT NOT NULL,
        PRIMARY KEY (symbol_lower, page_index)
      );
      CREATE INDEX IF NOT EXISTS idx_symbols_lower ON symbols(symbol_lower);
      CREATE INDEX IF NOT EXISTS idx_symbols_page ON symbols(page_index);

      CREATE TABLE IF NOT EXISTS page_embeddings (
        page_index INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        snippet TEXT NOT NULL DEFAULT '',
        vector BLOB NOT NULL,
        indexed_at TEXT NOT NULL,
        PRIMARY KEY (page_index, chunk_index, model)
      );
      CREATE INDEX IF NOT EXISTS idx_page_embeddings_model ON page_embeddings(model, page_index);
    `);
    return new SearchIndex(db);
  }

  close(): void {
    this.db.close();
  }

  indexedCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM pages_meta').get() as Row | undefined;
    return Number(row?.c ?? 0);
  }

  hasPage(pageIndex: number): boolean {
    const row = this.db.prepare('SELECT 1 AS ok FROM pages_meta WHERE page_index = ?').get(pageIndex) as Row | undefined;
    return !!row;
  }

  getIndexedPages(): Set<number> {
    const rows = this.db.prepare('SELECT page_index FROM pages_meta').all() as Row[];
    return new Set(rows.map((r) => Number(r.page_index)));
  }

  getPageContent(pageIndex: number): string | null {
    const row = this.db.prepare('SELECT content FROM pages_meta WHERE page_index = ?').get(pageIndex) as Row | undefined;
    return row ? String(row.content ?? '') : null;
  }

  /** Batch-indexes pages inside a single SQLite transaction (1000 pages < 150ms). */
  indexPages(entries: ReadonlyArray<{ pageIndex: number; heading?: string; text: string }>): void {
    if (entries.length === 0) return;
    const now = nowIso();
    const delFts = this.db.prepare('DELETE FROM pages_fts WHERE rowid = ?');
    const delSym = this.db.prepare('DELETE FROM symbols WHERE page_index = ?');
    const insMeta = this.db.prepare(
      'INSERT OR REPLACE INTO pages_meta (page_index, heading, char_count, content, indexed_at) VALUES (?, ?, ?, ?, ?)',
    );
    const insFts = this.db.prepare('INSERT INTO pages_fts (rowid, page_index, heading, content) VALUES (?, ?, ?, ?)');
    const insSym = this.db.prepare(
      'INSERT OR REPLACE INTO symbols (symbol, symbol_lower, page_index, kind, context) VALUES (?, ?, ?, ?, ?)',
    );

    const repeatingHeaders = entries.length >= 6 ? detectRepeatingPageHeaders(entries, 4) : undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const entry of entries) {
        const text = entry.text ?? '';
        const explicitHeading = (entry.heading ?? '').trim();
        const heading = explicitHeading || extractInferredPageHeading(text, repeatingHeaders);
        delFts.run(entry.pageIndex);
        delSym.run(entry.pageIndex);
        insMeta.run(entry.pageIndex, heading, text.length, text, now);
        insFts.run(entry.pageIndex, entry.pageIndex, heading, buildFtsIndexableText(text));
        for (const sym of extractTechnicalSymbols(text)) {
          insSym.run(sym.symbol, sym.symbol.toLowerCase(), entry.pageIndex, sym.kind, sym.context);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Instant symbol / register lookup (supports exact `SPI_CR1` or prefix `SPI_*`). */
  lookupSymbol(query: string, maxResults = 25, startPage?: number, endPage?: number): SymbolHit[] {
    const clean = query.trim().toLowerCase();
    if (!clean) return [];
    const isPrefix = clean.endsWith('*');
    const stem = isPrefix ? clean.slice(0, -1) : clean;
    if (!stem) return [];

    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (isPrefix) {
      conditions.push('symbol_lower LIKE ?');
      params.push(`${stem}%`);
    } else {
      conditions.push('symbol_lower = ?');
      params.push(stem);
    }
    if (startPage !== undefined) {
      conditions.push('page_index >= ?');
      params.push(startPage);
    }
    if (endPage !== undefined) {
      conditions.push('page_index <= ?');
      params.push(endPage);
    }
    params.push(maxResults);

    const rows = this.db
      .prepare(
        `SELECT symbol, page_index, kind, context FROM symbols WHERE ${conditions.join(' AND ')} ORDER BY page_index ASC LIMIT ?`,
      )
      .all(...params) as Row[];

    return rows.map((r) => ({
      symbol: String(r.symbol),
      pageIndex: Number(r.page_index),
      kind: (r.kind as SymbolHit['kind']) || 'register',
      context: String(r.context),
    }));
  }

  /** Fast weighted BM25 + exact substring search over the persistent FTS5 index. */
  search(query: string, options: SearchOptions = {}): SearchHit[] {
    const clean = query.trim();
    if (!clean) return [];
    const maxResults = Math.max(1, Math.min(50, options.maxResults ?? 20));
    const mode = options.mode ?? 'auto';
    const startPage = options.startPage;
    const endPage = options.endPage;

    if (mode === 'symbol') {
      const syms = this.lookupSymbol(clean, maxResults, startPage, endPage);
      return syms.map((s) => ({
        pageIndex: s.pageIndex,
        heading: s.symbol,
        snippet: s.context,
        matchCount: 1,
        score: 10,
      }));
    }

    if (mode === 'exact') {
      return this.exactSubstringSearch(clean, maxResults, startPage, endPage);
    }

    // Auto mode: run weighted FTS5 AND query first; if empty on multi-word query, fall back to OR, then exact substring.
    const runFts = (expr: string): SearchHit[] => {
      const conditions = ['pages_fts MATCH ?'];
      const params: SQLInputValue[] = [expr];
      if (startPage !== undefined) {
        conditions.push('pages_fts.page_index >= ?');
        params.push(startPage);
      }
      if (endPage !== undefined) {
        conditions.push('pages_fts.page_index <= ?');
        params.push(endPage);
      }
      params.push(maxResults);
      try {
        const rows = this.db
          .prepare(
            `SELECT page_index, heading,
                    bm25(pages_fts, 0.0, 5.0, 1.0) AS rank_score,
                    snippet(pages_fts, 2, '«', '»', '…', 36) AS snip
             FROM pages_fts
             WHERE ${conditions.join(' AND ')}
             ORDER BY rank_score ASC, page_index ASC
             LIMIT ?`,
          )
          .all(...params) as Row[];
        return rows.map((r) => {
          const snip = String(r.snip ?? '').replace(/\s+/g, ' ').trim();
          const matchCount = Math.max(1, (snip.match(/«/g) ?? []).length);
          return {
            pageIndex: Number(r.page_index),
            heading: String(r.heading ?? ''),
            snippet: snip,
            matchCount,
            score: -Number(r.rank_score ?? 0),
          };
        });
      } catch {
        return [];
      }
    };

    if (options.preferOr) {
      const orExpr = buildFtsQuery(clean, true);
      let hits = orExpr ? runFts(orExpr) : [];
      if (hits.length === 0) hits = this.exactSubstringSearch(clean, maxResults, startPage, endPage);
      return hits;
    }

    const andExpr = buildFtsQuery(clean, false);
    let hits = andExpr ? runFts(andExpr) : [];
    if (hits.length === 0 && clean.includes(' ')) {
      const orExpr = buildFtsQuery(clean, true);
      if (orExpr) hits = runFts(orExpr);
    }
    if (hits.length === 0) {
      hits = this.exactSubstringSearch(clean, maxResults, startPage, endPage);
    }
    return hits;
  }

  /** Returns all indexed pages (`pageIndex`, `heading`, `content`) ordered by page index. */
  listAllPages(): Array<{ pageIndex: number; heading: string; content: string }> {
    const rows = this.db
      .prepare('SELECT page_index, heading, content FROM pages_meta ORDER BY page_index ASC')
      .all() as Row[];
    return rows.map((r) => ({
      pageIndex: Number(r.page_index),
      heading: String(r.heading ?? ''),
      content: String(r.content ?? ''),
    }));
  }

  /** Returns inferred or explicit page headings across the document. */
  getPageHeadings(): Array<{ pageIndex: number; heading: string }> {
    const rows = this.db
      .prepare("SELECT page_index, heading FROM pages_meta WHERE heading != '' ORDER BY page_index ASC")
      .all() as Row[];
    return rows.map((r) => ({ pageIndex: Number(r.page_index), heading: String(r.heading ?? '') }));
  }

  // ------------------------------------------------ Dense Vector Storage & Search

  /** Batch-upserts L2-normalized Float32 chunk embeddings for a specific model inside one transaction. */
  upsertPageEmbeddings(model: string, chunks: readonly VectorChunkInput[]): void {
    if (chunks.length === 0) return;
    const now = nowIso();
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO page_embeddings
         (page_index, chunk_index, model, dims, snippet, vector, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const ch of chunks) {
        stmt.run(
          ch.pageIndex,
          ch.chunkIndex,
          model,
          ch.vector.length,
          ch.snippet.slice(0, 260),
          encodeFloat32Vector(ch.vector),
          now,
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  embeddedPageCount(model: string): number {
    const row = this.db
      .prepare('SELECT COUNT(DISTINCT page_index) AS c FROM page_embeddings WHERE model = ?')
      .get(model) as Row | undefined;
    return Number(row?.c ?? 0);
  }

  getEmbeddedPages(model: string): Set<number> {
    const rows = this.db
      .prepare('SELECT DISTINCT page_index FROM page_embeddings WHERE model = ?')
      .all(model) as Row[];
    return new Set(rows.map((r) => Number(r.page_index)));
  }

  clearEmbeddings(model?: string): void {
    if (model) {
      this.db.prepare('DELETE FROM page_embeddings WHERE model = ?').run(model);
    } else {
      this.db.exec('DELETE FROM page_embeddings');
    }
  }

  /**
   * Exact L2-normalized Float32 cosine similarity search over all embedded chunks
   * for `model`. Aggregates chunk scores to page level via `max + 0.12 * secondMax`
   * so multi-chunk dense hits outrank single passing mentions.
   */
  vectorSearch(
    queryVector: Float32Array,
    model: string,
    options: { maxResults?: number; startPage?: number; endPage?: number } = {},
  ): VectorSearchHit[] {
    if (queryVector.length === 0) return [];
    const maxResults = Math.max(1, Math.min(50, options.maxResults ?? 20));
    const conditions = ['e.model = ?'];
    const params: SQLInputValue[] = [model];
    if (options.startPage !== undefined) {
      conditions.push('e.page_index >= ?');
      params.push(options.startPage);
    }
    if (options.endPage !== undefined) {
      conditions.push('e.page_index <= ?');
      params.push(options.endPage);
    }

    const rows = this.db
      .prepare(
        `SELECT e.page_index, e.snippet, e.vector, COALESCE(m.heading, '') AS heading
         FROM page_embeddings e
         LEFT JOIN pages_meta m ON m.page_index = e.page_index
         WHERE ${conditions.join(' AND ')}`,
      )
      .all(...params) as Row[];

    const byPage = new Map<
      number,
      { heading: string; bestSnippet: string; best: number; secondBest: number }
    >();

    for (const r of rows) {
      const blob = r.vector as Uint8Array;
      if (!blob || blob.byteLength === 0) continue;
      const vec = decodeFloat32Vector(blob);
      const sim = dotProduct(queryVector, vec);
      const pageIndex = Number(r.page_index);
      const cur = byPage.get(pageIndex);
      if (!cur) {
        byPage.set(pageIndex, {
          heading: String(r.heading ?? ''),
          bestSnippet: String(r.snippet ?? ''),
          best: sim,
          secondBest: 0,
        });
      } else if (sim > cur.best) {
        cur.secondBest = cur.best;
        cur.best = sim;
        cur.bestSnippet = String(r.snippet ?? '');
      } else if (sim > cur.secondBest) {
        cur.secondBest = sim;
      }
    }

    return [...byPage.entries()]
      .map(([pageIndex, agg]) => ({
        pageIndex,
        heading: agg.heading,
        snippet: agg.bestSnippet,
        score: agg.best + (agg.secondBest > 0 ? 0.12 * agg.secondBest : 0),
        maxCosine: agg.best,
      }))
      .sort((a, b) => b.score - a.score || a.pageIndex - b.pageIndex)
      .slice(0, maxResults);
  }

  private exactSubstringSearch(query: string, maxResults: number, startPage?: number, endPage?: number): SearchHit[] {
    const needle = query.toLowerCase();
    const conditions = ['instr(lower(content), ?) > 0'];
    const params: SQLInputValue[] = [needle];
    if (startPage !== undefined) {
      conditions.push('page_index >= ?');
      params.push(startPage);
    }
    if (endPage !== undefined) {
      conditions.push('page_index <= ?');
      params.push(endPage);
    }
    params.push(maxResults);

    const rows = this.db
      .prepare(`SELECT page_index, heading, content FROM pages_meta WHERE ${conditions.join(' AND ')} ORDER BY page_index ASC LIMIT ?`)
      .all(...params) as Row[];

    return rows.map((r) => {
      const content = String(r.content ?? '');
      const lower = content.toLowerCase();
      let idx = lower.indexOf(needle);
      let count = 0;
      let pos = idx;
      while (pos >= 0) {
        count++;
        pos = lower.indexOf(needle, pos + needle.length);
      }
      const s = Math.max(0, idx - 80);
      const e = Math.min(content.length, idx + needle.length + 140);
      const snippet = (s > 0 ? '…' : '') + content.slice(s, e).replace(/\s+/g, ' ').trim() + (e < content.length ? '…' : '');
      return {
        pageIndex: Number(r.page_index),
        heading: String(r.heading ?? ''),
        snippet,
        matchCount: Math.max(1, count),
        score: count,
      };
    });
  }

  /** Deterministic anti-hallucination check: verifies whether a phrase/spec appears verbatim on a page. */
  verifyQuote(pageIndex: number, phrase: string): { found: boolean; exactLine?: string } {
    const content = this.getPageContent(pageIndex);
    const clean = phrase.replace(/\s+/g, ' ').trim();
    if (!content || !clean) return { found: false };
    const normalized = content.replace(/\s+/g, ' ');
    const idx = normalized.toLowerCase().indexOf(clean.toLowerCase());
    if (idx < 0) return { found: false };
    const start = Math.max(0, idx - 60);
    const end = Math.min(normalized.length, idx + clean.length + 100);
    return {
      found: true,
      exactLine: (start > 0 ? '…' : '') + normalized.slice(start, end).trim() + (end < normalized.length ? '…' : ''),
    };
  }
}
