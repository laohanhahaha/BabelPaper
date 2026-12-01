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

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const entry of entries) {
        const heading = (entry.heading ?? '').trim();
        const text = entry.text ?? '';
        delFts.run(entry.pageIndex);
        delSym.run(entry.pageIndex);
        insMeta.run(entry.pageIndex, heading, text.length, text, now);
        insFts.run(entry.pageIndex, entry.pageIndex, heading, text);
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
