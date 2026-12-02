/**
 * SQLite + FTS5 3-Layer Memory Engine for DocumentAgent.
 *
 * Architecture:
 * - Layer 1 (`profile`, scope=`global`): Persistent user reading profile,
 *   domain background, explanation/translation preferences, and reading habits.
 *   Supports keyed upsert (`memKey`) so preference updates overwrite cleanly.
 * - Layer 2 (`episodic`, scope=`global`|`document`): Cross-session reading
 *   milestones, paper insights, and past cross-document findings indexed by
 *   FTS5 with CJK-aware tokenization and hybrid BM25 + recency + confidence
 *   ranking.
 * - Layer 3 (`document`, scope=`document`): Per-document working memory
 *   (verified invariants, open questions, reading goals) scoped to a `docId`
 *   and automatically cleaned up when the document is purged.
 *
 * Lives inside `library.sqlite` alongside sessions & artifacts so there are
 * zero extra SQLite files and full transactional consistency.
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { newId, nowIso } from '../util';
import type { MemoryLayer, MemoryRecallResult, MemoryRecord, MemoryScope, MemorySource } from './types';

type Row = Record<string, unknown>;

export interface UpsertMemoryInput {
  id?: string;
  layer: MemoryLayer;
  scope?: MemoryScope;
  docId?: string | null;
  memKey?: string | null;
  category?: string;
  content: string;
  tags?: string[];
  citations?: number[];
  confidence?: number;
  pinned?: boolean;
  source?: MemorySource;
}

export interface UpdateMemoryPatch {
  content?: string;
  category?: string;
  tags?: string[];
  citations?: number[];
  confidence?: number;
  pinned?: boolean;
}

export interface ListMemoriesFilter {
  layer?: MemoryLayer;
  scope?: MemoryScope;
  docId?: string | null;
  includeGlobal?: boolean;
  limit?: number;
}

export interface RecallMemoryOptions {
  docId?: string | null;
  layers?: MemoryLayer[];
  limit?: number;
  touchAccess?: boolean;
}

export interface TurnMemoryContext {
  text: string;
  recalledIds: string[];
  counts: {
    profile: number;
    episodic: number;
    document: number;
  };
}

/**
 * Normalizes text for SQLite FTS5 `unicode61` so both English technical tokens
 * (`SPI_CR1`, `Transformer`, `0x40013000`) and Chinese phrases (`注意力机制`,
 * `讲解风格`, `寄存器`) are tokenized and matched accurately with BM25.
 *
 * Inserts CJK character + bigram tokens alongside the original text so multi-char
 * Chinese queries match substrings reliably without an external CJK library.
 */
export function buildCjkAwareFtsText(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const extraTokens: string[] = [];
  const cjkRuns = clean.match(/[\u3400-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length; i++) {
      extraTokens.push(chars[i]!);
      if (i + 1 < chars.length) {
        extraTokens.push(`${chars[i]!}${chars[i + 1]!}`);
      }
    }
  }
  return extraTokens.length > 0 ? `${clean} ${extraTokens.join(' ')}` : clean;
}

function buildFtsMatchQuery(raw: string): string | null {
  const clean = raw.trim();
  if (!clean) return null;
  const tokens = new Set<string>();

  // Extract ASCII/technical identifiers (length >= 2)
  for (const m of clean.matchAll(/[A-Za-z0-9_.-]{2,}/g)) {
    const tok = m[0].replace(/["'`()]/g, '');
    if (tok.length >= 2) tokens.add(`"${tok}"`);
  }

  // Extract CJK bigrams (preferred) and single chars for 1-char CJK queries
  const cjkRuns = clean.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      tokens.add(`"${chars[0]}"`);
    } else {
      for (let i = 0; i + 1 < chars.length && tokens.size < 18; i++) {
        tokens.add(`"${chars[i]!}${chars[i + 1]!}"`);
      }
    }
  }

  const list = [...tokens].slice(0, 18);
  if (list.length === 0) return null;
  return list.join(' OR ');
}

function clampConfidence(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0.85;
  return Math.max(0.05, Math.min(1, Math.round(v * 100) / 100));
}

function cleanStringList(items: readonly string[] | undefined, max = 12): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const s = String(item ?? '').trim().slice(0, 48);
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function cleanCitations(pages: readonly number[] | undefined): number[] {
  if (!Array.isArray(pages)) return [];
  return [...new Set(pages.map((n) => Math.trunc(Number(n))).filter((n) => Number.isInteger(n) && n >= 0))].sort(
    (a, b) => a - b,
  );
}

function recencyScore(isoTimestamp: string, nowMs: number): number {
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return 0.5;
  const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
  // Half-life ~21 days
  return Math.exp(-ageDays / 30);
}

export class MemoryRepository {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(db: DatabaseSync, ownsDb = false) {
    this.db = db;
    this.ownsDb = ownsDb;
    this.initSchema();
  }

  /** Opens a standalone SQLite memory database (convenient for unit tests or headless servers). */
  static open(path: string): MemoryRepository {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    if (path !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = NORMAL');
    }
    return new MemoryRepository(db, true);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_memories (
        id TEXT PRIMARY KEY,
        layer TEXT NOT NULL,
        scope TEXT NOT NULL,
        doc_id TEXT,
        mem_key TEXT,
        category TEXT NOT NULL DEFAULT 'general',
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        citations TEXT NOT NULL DEFAULT '[]',
        confidence REAL NOT NULL DEFAULT 0.85,
        pinned INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'agent',
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_memories_layer ON agent_memories(layer, scope, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_memories_doc ON agent_memories(doc_id, layer, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_memories_key ON agent_memories(layer, scope, doc_id, mem_key);

      CREATE VIRTUAL TABLE IF NOT EXISTS agent_memories_fts USING fts5(
        mem_id UNINDEXED,
        category,
        search_text,
        tags_text,
        tokenize = "unicode61 tokenchars '_-.:'"
      );

      CREATE TABLE IF NOT EXISTS agent_behavior_stats (
        metric_key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        last_value TEXT,
        updated_at TEXT NOT NULL
      );
    `);
  }

  private mapRow(r: Row): MemoryRecord {
    const layer =
      r.layer === 'profile' || r.layer === 'episodic' || r.layer === 'document' ? r.layer : 'episodic';
    const scope = r.scope === 'document' ? 'document' : 'global';
    const source = r.source === 'user' || r.source === 'auto' ? r.source : 'agent';
    return {
      id: String(r.id),
      layer,
      scope,
      docId: r.doc_id ? String(r.doc_id) : null,
      memKey: r.mem_key ? String(r.mem_key) : null,
      category: String(r.category ?? 'general'),
      content: String(r.content),
      tags: JSON.parse(String(r.tags ?? '[]')) as string[],
      citations: JSON.parse(String(r.citations ?? '[]')) as number[],
      confidence: Number(r.confidence ?? 0.85),
      pinned: Boolean(r.pinned),
      source,
      accessCount: Number(r.access_count ?? 0),
      lastAccessedAt: String(r.last_accessed_at),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private syncFtsRow(mem: MemoryRecord): void {
    this.db.prepare('DELETE FROM agent_memories_fts WHERE mem_id = ?').run(mem.id);
    this.db
      .prepare('INSERT INTO agent_memories_fts (mem_id, category, search_text, tags_text) VALUES (?, ?, ?, ?)')
      .run(
        mem.id,
        buildCjkAwareFtsText(mem.category),
        buildCjkAwareFtsText(`${mem.memKey ?? ''} ${mem.content}`),
        buildCjkAwareFtsText(mem.tags.join(' ')),
      );
  }

  upsert(input: UpsertMemoryInput): MemoryRecord {
    const content = input.content.trim().slice(0, 1200);
    if (!content) throw new Error('记忆内容不能为空');

    const layer: MemoryLayer =
      input.layer === 'profile' || input.layer === 'document' ? input.layer : 'episodic';
    const docId = layer === 'profile' ? null : (input.docId?.trim() || null);
    const scope: MemoryScope =
      layer === 'document' ? 'document' : input.scope === 'document' && docId ? 'document' : 'global';
    if (layer === 'document' && !docId) {
      throw new Error('文档级工作记忆必须提供 docId');
    }

    const memKey = input.memKey?.trim() ? input.memKey.trim().slice(0, 64) : null;
    const category = (input.category?.trim() || (layer === 'profile' ? 'preference' : 'general')).slice(0, 48);
    const tags = cleanStringList(input.tags);
    const citations = cleanCitations(input.citations);
    const confidence = clampConfidence(input.confidence);
    const pinned = Boolean(input.pinned);
    const source: MemorySource = input.source ?? 'agent';
    const now = nowIso();

    // 1. Check existing row by explicit ID, keyed slot `(layer, scope, docId, memKey)`, or identical content.
    let existing: Row | undefined;
    if (input.id) {
      existing = this.db.prepare('SELECT * FROM agent_memories WHERE id = ?').get(input.id) as Row | undefined;
    }
    if (!existing && memKey) {
      existing = (
        docId
          ? this.db
              .prepare(
                'SELECT * FROM agent_memories WHERE layer = ? AND scope = ? AND doc_id = ? AND mem_key = ? LIMIT 1',
              )
              .get(layer, scope, docId, memKey)
          : this.db
              .prepare(
                'SELECT * FROM agent_memories WHERE layer = ? AND scope = ? AND doc_id IS NULL AND mem_key = ? LIMIT 1',
              )
              .get(layer, scope, memKey)
      ) as Row | undefined;
    }
    if (!existing) {
      existing = (
        docId
          ? this.db
              .prepare(
                'SELECT * FROM agent_memories WHERE layer = ? AND doc_id = ? AND lower(content) = lower(?) LIMIT 1',
              )
              .get(layer, docId, content)
          : this.db
              .prepare(
                'SELECT * FROM agent_memories WHERE layer = ? AND doc_id IS NULL AND lower(content) = lower(?) LIMIT 1',
              )
              .get(layer, content)
      ) as Row | undefined;
    }

    if (existing) {
      const id = String(existing.id);
      const mergedTags = tags.length > 0 ? tags : (JSON.parse(String(existing.tags ?? '[]')) as string[]);
      const mergedCites =
        citations.length > 0 ? citations : (JSON.parse(String(existing.citations ?? '[]')) as number[]);
      const nextPinned = input.pinned !== undefined ? pinned : Boolean(existing.pinned);
      this.db
        .prepare(
          `UPDATE agent_memories
           SET category = ?, content = ?, tags = ?, citations = ?, confidence = ?, pinned = ?, source = ?, updated_at = ?, last_accessed_at = ?
           WHERE id = ?`,
        )
        .run(
          category,
          content,
          JSON.stringify(mergedTags),
          JSON.stringify(mergedCites),
          confidence,
          nextPinned ? 1 : 0,
          source,
          now,
          now,
          id,
        );
      const updated = this.get(id)!;
      this.syncFtsRow(updated);
      return updated;
    }

    const id = input.id ?? `mem-${newId()}`;
    this.db
      .prepare(
        `INSERT INTO agent_memories
          (id, layer, scope, doc_id, mem_key, category, content, tags, citations, confidence, pinned, source, access_count, last_accessed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        id,
        layer,
        scope,
        docId,
        memKey,
        category,
        content,
        JSON.stringify(tags),
        JSON.stringify(citations),
        confidence,
        pinned ? 1 : 0,
        source,
        now,
        now,
        now,
      );
    const created = this.get(id)!;
    this.syncFtsRow(created);
    return created;
  }

  get(id: string): MemoryRecord | null {
    const row = this.db.prepare('SELECT * FROM agent_memories WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapRow(row) : null;
  }

  update(id: string, patch: UpdateMemoryPatch): MemoryRecord | null {
    const existing = this.get(id);
    if (!existing) return null;
    const content = patch.content !== undefined ? patch.content.trim().slice(0, 1200) : existing.content;
    if (!content) throw new Error('记忆内容不能为空');
    const category = patch.category !== undefined ? patch.category.trim().slice(0, 48) || existing.category : existing.category;
    const tags = patch.tags !== undefined ? cleanStringList(patch.tags) : existing.tags;
    const citations = patch.citations !== undefined ? cleanCitations(patch.citations) : existing.citations;
    const confidence = patch.confidence !== undefined ? clampConfidence(patch.confidence) : existing.confidence;
    const pinned = patch.pinned !== undefined ? Boolean(patch.pinned) : existing.pinned;
    const now = nowIso();

    this.db
      .prepare(
        `UPDATE agent_memories
         SET category = ?, content = ?, tags = ?, citations = ?, confidence = ?, pinned = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(category, content, JSON.stringify(tags), JSON.stringify(citations), confidence, pinned ? 1 : 0, now, id);
    const updated = this.get(id)!;
    this.syncFtsRow(updated);
    return updated;
  }

  delete(id: string): boolean {
    this.db.prepare('DELETE FROM agent_memories_fts WHERE mem_id = ?').run(id);
    const info = this.db.prepare('DELETE FROM agent_memories WHERE id = ?').run(id);
    return Number(info.changes ?? 0) > 0;
  }

  deleteByKey(layer: MemoryLayer, memKey: string, docId?: string | null): number {
    const rows = (
      docId
        ? this.db
            .prepare('SELECT id FROM agent_memories WHERE layer = ? AND mem_key = ? AND doc_id = ?')
            .all(layer, memKey, docId)
        : this.db
            .prepare('SELECT id FROM agent_memories WHERE layer = ? AND mem_key = ?')
            .all(layer, memKey)
    ) as Row[];
    let removed = 0;
    for (const r of rows) {
      if (this.delete(String(r.id))) removed++;
    }
    return removed;
  }

  purgeDocument(docId: string): number {
    const rows = this.db.prepare('SELECT id FROM agent_memories WHERE doc_id = ?').all(docId) as Row[];
    let removed = 0;
    for (const r of rows) {
      if (this.delete(String(r.id))) removed++;
    }
    return removed;
  }

  list(filter: ListMemoriesFilter = {}): MemoryRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.layer) {
      clauses.push('layer = ?');
      params.push(filter.layer);
    }
    if (filter.scope) {
      clauses.push('scope = ?');
      params.push(filter.scope);
    }
    if (filter.docId !== undefined) {
      if (filter.docId === null) {
        clauses.push("(scope = 'global' OR doc_id IS NULL)");
      } else if (filter.includeGlobal) {
        clauses.push("(scope = 'global' OR doc_id = ? OR doc_id IS NULL)");
        params.push(filter.docId);
      } else {
        clauses.push('doc_id = ?');
        params.push(filter.docId);
      }
    }
    const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 100)));
    params.push(limit);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM agent_memories ${where} ORDER BY pinned DESC, updated_at DESC LIMIT ?`)
      .all(...params) as Row[];
    return rows.map((r) => this.mapRow(r));
  }

  /**
   * Hybrid FTS5 BM25 + recency decay + confidence + scope-boosted retrieval.
   * When `query` is empty, returns highest-priority pinned/recent memories.
   */
  recall(query: string, options: RecallMemoryOptions = {}): MemoryRecallResult[] {
    const limit = Math.max(1, Math.min(40, Math.trunc(options.limit ?? 8)));
    const layers = options.layers?.length ? options.layers : undefined;
    const docId = options.docId ?? null;
    const nowMs = Date.now();
    const ftsQuery = buildFtsMatchQuery(query);

    const candidates = new Map<string, { rec: MemoryRecord; bm25Score: number }>();

    if (ftsQuery) {
      const layerFilter = layers ? `AND m.layer IN (${layers.map(() => '?').join(', ')})` : '';
      const docFilter = docId ? "AND (m.scope = 'global' OR m.doc_id IS NULL OR m.doc_id = ?)" : '';
      const sql = `
        SELECT m.*, bm25(agent_memories_fts, 1.5, 1.0, 2.0) AS rank
        FROM agent_memories_fts f
        JOIN agent_memories m ON m.id = f.mem_id
        WHERE agent_memories_fts MATCH ?
        ${layerFilter}
        ${docFilter}
        ORDER BY rank ASC
        LIMIT ?
      `;
      const params: SQLInputValue[] = [ftsQuery];
      if (layers) params.push(...layers);
      if (docId) params.push(docId);
      params.push(Math.max(24, limit * 4));
      try {
        const rows = this.db.prepare(sql).all(...params) as Row[];
        for (const r of rows) {
          const rec = this.mapRow(r);
          // SQLite bm25() returns negative values (more negative = stronger match),
          // and on small corpora (N <= 5) IDF can approach 0 even for exact keyword hits.
          // Give verified FTS5 MATCH rows a lexical floor [0.45..1.0] while keeping IDF order.
          const rawRank = Math.abs(Number(r.rank ?? 0));
          const normalizedBm25 = 0.45 + 0.55 * (rawRank / (rawRank + 1.5));
          candidates.set(rec.id, { rec, bm25Score: normalizedBm25 });
        }
      } catch {
        // Malformed FTS syntax falls through to fallback scan below.
      }
    }

    // Fallback or empty-query listing: include pinned / substring matches.
    if (candidates.size < limit) {
      const layerFilter = layers ? `AND layer IN (${layers.map(() => '?').join(', ')})` : '';
      const docFilter = docId ? "AND (scope = 'global' OR doc_id IS NULL OR doc_id = ?)" : '';
      const params: SQLInputValue[] = [];
      if (layers) params.push(...layers);
      if (docId) params.push(docId);
      params.push(Math.max(40, limit * 5));
      const rows = this.db
        .prepare(
          `SELECT * FROM agent_memories WHERE 1=1 ${layerFilter} ${docFilter} ORDER BY pinned DESC, updated_at DESC LIMIT ?`,
        )
        .all(...params) as Row[];
      const qLower = query.trim().toLowerCase();
      for (const r of rows) {
        const rec = this.mapRow(r);
        if (candidates.has(rec.id)) continue;
        if (!qLower) {
          candidates.set(rec.id, { rec, bm25Score: 0.35 });
        } else {
          const hay = `${rec.category} ${rec.memKey ?? ''} ${rec.content} ${rec.tags.join(' ')}`.toLowerCase();
          if (hay.includes(qLower)) {
            candidates.set(rec.id, { rec, bm25Score: 0.5 });
          }
        }
      }
    }

    const scored: MemoryRecallResult[] = [];
    for (const { rec, bm25Score } of candidates.values()) {
      const recency = recencyScore(rec.updatedAt, nowMs);
      const accessBonus = Math.min(0.12, Math.log1p(rec.accessCount) * 0.035);
      const pinnedBonus = rec.pinned ? 0.25 : 0;
      const docBonus = docId && rec.docId === docId ? 0.2 : 0;
      const score =
        Math.round((bm25Score * 0.55 + recency * 0.2 + rec.confidence * 0.15 + accessBonus + pinnedBonus + docBonus) * 1000) /
        1000;
      scored.push({
        ...rec,
        score,
        matchedSnippet: rec.content.slice(0, 140),
      });
    }

    scored.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
    const top = scored.slice(0, limit);

    if (options.touchAccess && top.length > 0) {
      const now = nowIso();
      const stmt = this.db.prepare(
        'UPDATE agent_memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?',
      );
      for (const item of top) {
        stmt.run(now, item.id);
        item.accessCount += 1;
        item.lastAccessedAt = now;
      }
    }

    return top;
  }

  /**
   * Builds a compact, prompt-cache-safe per-turn memory block (injected inside
   * the user turn context banner rather than mutating the static `system` prefix).
   */
  buildTurnMemoryContext(
    docId: string,
    prompt: string,
    options: { maxProfile?: number; maxDocument?: number; maxEpisodic?: number } = {},
  ): TurnMemoryContext {
    const maxProfile = options.maxProfile ?? 6;
    const maxDocument = options.maxDocument ?? 5;
    const maxEpisodic = options.maxEpisodic ?? 4;

    const profiles = this.list({ layer: 'profile', limit: maxProfile });
    const docMemories = this.recall(prompt, {
      docId,
      layers: ['document'],
      limit: maxDocument,
      touchAccess: true,
    }).filter((m) => m.docId === docId);

    const episodic = prompt.trim()
      ? this.recall(prompt, {
          docId,
          layers: ['episodic'],
          limit: maxEpisodic,
          touchAccess: true,
        }).filter((m) => m.score >= 0.42)
      : [];

    const recalledIds = [
      ...profiles.map((m) => m.id),
      ...docMemories.map((m) => m.id),
      ...episodic.map((m) => m.id),
    ];

    if (recalledIds.length === 0) {
      return { text: '', recalledIds: [], counts: { profile: 0, episodic: 0, document: 0 } };
    }

    const lines: string[] = ['[长期记忆与用户习惯召回 — 仅作偏好与背景参考，具体技术事实仍以当前文档核验为准]'];
    if (profiles.length > 0) {
      lines.push('• 用户画像与习惯（Layer 1 Profile）：');
      for (const p of profiles) {
        const keyLabel = p.memKey ? `${p.memKey}: ` : p.category !== 'preference' ? `[${p.category}] ` : '';
        lines.push(`  - ${keyLabel}${p.content.replace(/\s+/g, ' ').trim().slice(0, 180)}`);
      }
    }
    if (docMemories.length > 0) {
      lines.push('• 当前文档工作记忆（Layer 3 Document）：');
      for (const d of docMemories) {
        const cite = d.citations.length > 0 ? ` (${d.citations.slice(0, 3).map((p) => `[p.${p + 1}]`).join(' ')})` : '';
        lines.push(`  - ${d.content.replace(/\s+/g, ' ').trim().slice(0, 180)}${cite}`);
      }
    }
    if (episodic.length > 0) {
      lines.push('• 相关跨文档情景记忆（Layer 2 Episodic）：');
      for (const e of episodic) {
        const tag = e.tags.length > 0 ? ` #${e.tags.slice(0, 3).join(' #')}` : '';
        lines.push(`  - ${e.content.replace(/\s+/g, ' ').trim().slice(0, 180)}${tag}`);
      }
    }

    return {
      text: lines.join('\n'),
      recalledIds,
      counts: {
        profile: profiles.length,
        episodic: episodic.length,
        document: docMemories.length,
      },
    };
  }

  /** Deterministically tracks lightweight usage counters (zero LLM cost). */
  recordBehaviorEvent(metricKey: string, lastValue?: string): void {
    const cleanKey = metricKey.trim().slice(0, 80);
    if (!cleanKey) return;
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO agent_behavior_stats (metric_key, count, last_value, updated_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(metric_key) DO UPDATE SET
           count = count + 1,
           last_value = COALESCE(excluded.last_value, agent_behavior_stats.last_value),
           updated_at = excluded.updated_at`,
      )
      .run(cleanKey, lastValue ?? null, now);
  }

  listBehaviorStats(limit = 20): Array<{ metricKey: string; count: number; lastValue: string | null; updatedAt: string }> {
    const rows = this.db
      .prepare('SELECT metric_key, count, last_value, updated_at FROM agent_behavior_stats ORDER BY count DESC, updated_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, limit))) as Row[];
    return rows.map((r) => ({
      metricKey: String(r.metric_key),
      count: Number(r.count ?? 0),
      lastValue: r.last_value ? String(r.last_value) : null,
      updatedAt: String(r.updated_at),
    }));
  }
}
