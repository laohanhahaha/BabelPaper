/**
 * Lightweight SQLite persistence for Document Agent conversations and artifacts.
 *
 * Stored alongside `.babel` projects (e.g. `agent.sqlite`) so existing project
 * schema migrations and tests stay completely untouched.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { newId, nowIso } from '../util';
import type { GlobalGlossaryEntry, GlossaryEntry } from '@babelpaper/core';
import { MemoryRepository } from './memoryStore';
import type {
  AcademicMetadata,
  AgentArtifact,
  AgentArtifactKind,
  AgentAttachment,
  AgentContextStats,
  AgentMessage,
  AgentSession,
  AgentSubagentRun,
  AgentToolTrace,
  AttachmentKind,
  AttachmentSummary,
  PageEvidenceRecord,
  ResearchWorkspace,
  SourceEvidenceRecord,
  WorkspaceCollection,
  WorkspaceDocument,
} from './types';

type Row = Record<string, unknown>;

export interface AgentStoreOptions {
  /** Optional resolver returning `<libraryRoot>/docs/<docId>/artifacts` so artifacts materialize as real `.md` files. */
  artifactsDirForDoc?: (docId: string) => string;
  /** Optional resolver returning `<libraryRoot>/docs/<docId>` so attachment deletion cleans up disk files. */
  docDirForDoc?: (docId: string) => string;
}

function artifactFileName(title: string, id: string): string {
  const slug = title
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 48)
    .replace(/^-+|-+$/g, '');
  const shortId = id.replace(/^art-/, '').slice(0, 8);
  return `${slug || 'artifact'}-${shortId}.md`;
}

function formatArtifactDiskMarkdown(art: AgentArtifact): string {
  const citeLine = art.citations.length > 0 ? `[${art.citations.map((p) => p + 1).join(', ')}]` : '[]';
  return [
    '---',
    `id: ${art.id}`,
    `title: ${JSON.stringify(art.title)}`,
    `kind: ${art.kind}`,
    `citations: ${citeLine}`,
    `updatedAt: ${art.updatedAt}`,
    '---',
    '',
    art.markdown.trim(),
    '',
  ].join('\n');
}

export class AgentStore {
  private readonly db: DatabaseSync;
  readonly memory: MemoryRepository;
  private readonly artifactsDirForDoc?: (docId: string) => string;
  private readonly docDirForDoc?: (docId: string) => string;

  private constructor(db: DatabaseSync, options?: AgentStoreOptions) {
    this.db = db;
    this.memory = new MemoryRepository(db, false);
    this.artifactsDirForDoc = options?.artifactsDirForDoc;
    this.docDirForDoc = options?.docDirForDoc;
  }

  static open(path: string, options?: AgentStoreOptions): AgentStore {
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_documents (
        doc_id TEXT PRIMARY KEY,
        file_name TEXT NOT NULL,
        title TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'upload',
        page_count INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        added_at TEXT NOT NULL,
        last_opened_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_docs_opened ON workspace_documents(last_opened_at DESC);

      CREATE TABLE IF NOT EXISTS agent_sessions (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_sessions_doc ON agent_sessions(doc_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS agent_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        citations TEXT NOT NULL DEFAULT '[]',
        evidence_pages TEXT NOT NULL DEFAULT '[]',
        evidence_sources TEXT NOT NULL DEFAULT '[]',
        attachment_ids TEXT NOT NULL DEFAULT '[]',
        tool_traces TEXT NOT NULL DEFAULT '[]',
        artifact_ids TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_messages_session ON agent_messages(session_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS agent_attachments (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        session_id TEXT,
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        kind TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        file_path TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_attachments_doc ON agent_attachments(doc_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_attachments_session ON agent_attachments(session_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS agent_artifacts (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        session_id TEXT,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        markdown TEXT NOT NULL,
        citations TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_artifacts_doc ON agent_artifacts(doc_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS agent_skill_prefs (
        skill_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS global_glossary (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        target TEXT NOT NULL,
        domain TEXT NOT NULL DEFAULT '',
        source_lang TEXT NOT NULL DEFAULT 'auto',
        target_lang TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_global_glossary_source ON global_glossary(LOWER(source));
      CREATE INDEX IF NOT EXISTS idx_global_glossary_domain ON global_glossary(domain);

      CREATE TABLE IF NOT EXISTS workspace_collections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        parent_id TEXT,
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_collections_name ON workspace_collections(LOWER(name));

      CREATE TABLE IF NOT EXISTS research_workspaces (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        research_question TEXT NOT NULL DEFAULT '',
        doc_ids TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_research_workspaces_updated ON research_workspaces(updated_at DESC);
    `);
    // Seamless upgrade for existing `library.sqlite` databases.
    const cols = db.prepare('PRAGMA table_info(agent_messages)').all() as Row[];
    if (!cols.some((c) => c.name === 'evidence_pages')) {
      db.exec("ALTER TABLE agent_messages ADD COLUMN evidence_pages TEXT NOT NULL DEFAULT '[]'");
    }
    if (!cols.some((c) => c.name === 'evidence_sources')) {
      db.exec("ALTER TABLE agent_messages ADD COLUMN evidence_sources TEXT NOT NULL DEFAULT '[]'");
    }
    if (!cols.some((c) => c.name === 'attachment_ids')) {
      db.exec("ALTER TABLE agent_messages ADD COLUMN attachment_ids TEXT NOT NULL DEFAULT '[]'");
    }
    if (!cols.some((c) => c.name === 'context_stats')) {
      db.exec('ALTER TABLE agent_messages ADD COLUMN context_stats TEXT');
    }
    if (!cols.some((c) => c.name === 'subagents')) {
      db.exec('ALTER TABLE agent_messages ADD COLUMN subagents TEXT');
    }
    const docCols = db.prepare('PRAGMA table_info(workspace_documents)').all() as Row[];
    if (!docCols.some((c) => c.name === 'pinned')) {
      db.exec('ALTER TABLE workspace_documents ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
    }
    if (!docCols.some((c) => c.name === 'tags_json')) {
      db.exec("ALTER TABLE workspace_documents ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!docCols.some((c) => c.name === 'last_page')) {
      db.exec('ALTER TABLE workspace_documents ADD COLUMN last_page INTEGER NOT NULL DEFAULT 0');
    }
    if (!docCols.some((c) => c.name === 'updated_at')) {
      db.exec("ALTER TABLE workspace_documents ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
    }
    if (!docCols.some((c) => c.name === 'metadata_json')) {
      db.exec("ALTER TABLE workspace_documents ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!docCols.some((c) => c.name === 'collection_ids')) {
      db.exec("ALTER TABLE workspace_documents ADD COLUMN collection_ids TEXT NOT NULL DEFAULT '[]'");
    }
    return new AgentStore(db, options);
  }

  close(): void {
    this.db.close();
  }

  // ----------------------------------------------------- workspace documents

  private parseMetadataJson(raw: unknown): AcademicMetadata | undefined {
    if (typeof raw !== 'string' || !raw.trim() || raw.trim() === '{}') return undefined;
    try {
      const parsed = JSON.parse(raw) as AcademicMetadata;
      return parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0 ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private parseStringArrayJson(raw: unknown, maxLen = 32): string[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.map((t) => String(t).trim()).filter(Boolean).slice(0, maxLen);
    } catch {
      return [];
    }
  }

  private parseTagsJson(raw: unknown): string[] {
    return this.parseStringArrayJson(raw, 16);
  }

  private normalizeTags(tags: readonly string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of tags) {
      const clean = raw.trim().slice(0, 32);
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
      if (out.length >= 16) break;
    }
    return out;
  }

  upsertDocument(input: {
    docId: string;
    fileName: string;
    title: string;
    source?: 'upload' | 'sample';
    pageCount: number;
    sizeBytes?: number;
  }): WorkspaceDocument {
    const now = nowIso();
    const existing = this.db
      .prepare('SELECT doc_id, title, added_at, source, size_bytes, pinned, tags_json, last_page FROM workspace_documents WHERE doc_id = ?')
      .get(input.docId) as Row | undefined;
    if (existing) {
      this.db
        .prepare('UPDATE workspace_documents SET file_name = ?, page_count = ?, size_bytes = ?, last_opened_at = ?, updated_at = ? WHERE doc_id = ?')
        .run(
          input.fileName,
          input.pageCount,
          input.sizeBytes ?? Number(existing.size_bytes ?? 0),
          now,
          now,
          input.docId,
        );
      return {
        docId: input.docId,
        fileName: input.fileName,
        title: String(existing.title),
        source: existing.source === 'sample' ? 'sample' : 'upload',
        pageCount: input.pageCount,
        sizeBytes: input.sizeBytes ?? Number(existing.size_bytes ?? 0),
        addedAt: String(existing.added_at),
        lastOpenedAt: now,
        pinned: Boolean(existing.pinned),
        tags: this.parseTagsJson(existing.tags_json),
        lastPage: Math.max(0, Number(existing.last_page ?? 0)),
        updatedAt: now,
        sessions: this.listSessions(input.docId),
      };
    }
    const source = input.source ?? 'upload';
    const sizeBytes = input.sizeBytes ?? 0;
    this.db
      .prepare(
        'INSERT INTO workspace_documents (doc_id, file_name, title, source, page_count, size_bytes, added_at, last_opened_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(input.docId, input.fileName, input.title, source, input.pageCount, sizeBytes, now, now, now);
    return {
      docId: input.docId,
      fileName: input.fileName,
      title: input.title,
      source,
      pageCount: input.pageCount,
      sizeBytes,
      addedAt: now,
      lastOpenedAt: now,
      pinned: false,
      tags: [],
      lastPage: 0,
      updatedAt: now,
      sessions: this.listSessions(input.docId),
    };
  }

  listWorkspaceTree(): WorkspaceDocument[] {
    const docRows = this.db
      .prepare(
        'SELECT doc_id, file_name, title, source, page_count, size_bytes, added_at, last_opened_at, pinned, tags_json, last_page, updated_at, metadata_json, collection_ids FROM workspace_documents ORDER BY pinned DESC, last_opened_at DESC',
      )
      .all() as Row[];
    const sessionRows = this.db
      .prepare(`
        SELECT s.id, s.doc_id, s.title, s.created_at, s.updated_at,
               (SELECT COUNT(*) FROM agent_messages m WHERE m.session_id = s.id) AS message_count
        FROM agent_sessions s
        ORDER BY s.updated_at DESC
      `)
      .all() as Row[];
    const byDoc = new Map<string, AgentSession[]>();
    for (const r of sessionRows) {
      const docId = String(r.doc_id);
      let list = byDoc.get(docId);
      if (!list) {
        list = [];
        byDoc.set(docId, list);
      }
      list.push({
        id: String(r.id),
        docId,
        title: String(r.title),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
        messageCount: Number(r.message_count ?? 0),
      });
    }
    return docRows.map((r) => {
      const docId = String(r.doc_id);
      const metadata = this.parseMetadataJson(r.metadata_json);
      const collectionIds = this.parseStringArrayJson(r.collection_ids, 32);
      return {
        docId,
        fileName: String(r.file_name),
        title: String(r.title),
        source: r.source === 'sample' ? 'sample' : 'upload',
        pageCount: Number(r.page_count ?? 0),
        sizeBytes: Number(r.size_bytes ?? 0),
        addedAt: String(r.added_at),
        lastOpenedAt: String(r.last_opened_at),
        pinned: Boolean(r.pinned),
        tags: this.parseTagsJson(r.tags_json),
        ...(metadata ? { metadata } : {}),
        ...(collectionIds.length > 0 ? { collectionIds } : {}),
        lastPage: Math.max(0, Number(r.last_page ?? 0)),
        updatedAt: String(r.updated_at || r.last_opened_at || ''),
        sessions: byDoc.get(docId) ?? [],
      };
    });
  }

  getDocument(docId: string): WorkspaceDocument | null {
    const r = this.db
      .prepare(
        'SELECT doc_id, file_name, title, source, page_count, size_bytes, added_at, last_opened_at, pinned, tags_json, last_page, updated_at, metadata_json, collection_ids FROM workspace_documents WHERE doc_id = ?',
      )
      .get(docId) as Row | undefined;
    if (!r) return null;
    const metadata = this.parseMetadataJson(r.metadata_json);
    const collectionIds = this.parseStringArrayJson(r.collection_ids, 32);
    return {
      docId: String(r.doc_id),
      fileName: String(r.file_name),
      title: String(r.title),
      source: r.source === 'sample' ? 'sample' : 'upload',
      pageCount: Number(r.page_count ?? 0),
      sizeBytes: Number(r.size_bytes ?? 0),
      addedAt: String(r.added_at),
      lastOpenedAt: String(r.last_opened_at),
      pinned: Boolean(r.pinned),
      tags: this.parseTagsJson(r.tags_json),
      ...(metadata ? { metadata } : {}),
      ...(collectionIds.length > 0 ? { collectionIds } : {}),
      lastPage: Math.max(0, Number(r.last_page ?? 0)),
      updatedAt: String(r.updated_at || r.last_opened_at || ''),
      sessions: this.listSessions(docId),
    };
  }

  renameDocument(docId: string, title: string): void {
    const clean = title.trim();
    if (!clean) return;
    this.db.prepare('UPDATE workspace_documents SET title = ?, updated_at = ? WHERE doc_id = ?').run(clean, nowIso(), docId);
  }

  updateDocumentMeta(
    docId: string,
    patch: {
      title?: string;
      pinned?: boolean;
      tags?: readonly string[];
      lastPage?: number;
      metadata?: Partial<AcademicMetadata>;
      collectionIds?: readonly string[];
    },
  ): WorkspaceDocument | null {
    const current = this.getDocument(docId);
    if (!current) return null;
    const title = patch.title?.trim() ? patch.title.trim() : current.title;
    const pinned = typeof patch.pinned === 'boolean' ? patch.pinned : Boolean(current.pinned);
    const tags = Array.isArray(patch.tags) ? this.normalizeTags(patch.tags) : (current.tags ?? []);
    const lastPage =
      typeof patch.lastPage === 'number' && Number.isFinite(patch.lastPage)
        ? Math.max(0, Math.trunc(patch.lastPage))
        : (current.lastPage ?? 0);
    const mergedMeta: AcademicMetadata = {
      ...(current.metadata ?? {}),
      ...(patch.metadata ?? {}),
    };
    // Strip empty keys cleanly.
    for (const [k, v] of Object.entries(mergedMeta) as Array<[keyof AcademicMetadata, unknown]>) {
      if (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)) {
        delete mergedMeta[k];
      }
    }
    const collectionIds = Array.isArray(patch.collectionIds)
      ? [...new Set(patch.collectionIds.map((c) => c.trim()).filter(Boolean))].slice(0, 32)
      : (current.collectionIds ?? []);
    const now = nowIso();
    this.db
      .prepare(
        'UPDATE workspace_documents SET title = ?, pinned = ?, tags_json = ?, last_page = ?, metadata_json = ?, collection_ids = ?, updated_at = ? WHERE doc_id = ?',
      )
      .run(
        title,
        pinned ? 1 : 0,
        JSON.stringify(tags),
        lastPage,
        JSON.stringify(mergedMeta),
        JSON.stringify(collectionIds),
        now,
        docId,
      );
    return this.getDocument(docId);
  }

  // ------------------------------------------------------- collections

  listCollections(): WorkspaceCollection[] {
    const rows = this.db
      .prepare('SELECT id, name, parent_id, description, created_at, updated_at FROM workspace_collections ORDER BY LOWER(name) ASC')
      .all() as Row[];
    const docs = this.listWorkspaceTree();
    const counts = new Map<string, number>();
    for (const d of docs) {
      for (const cid of d.collectionIds ?? []) {
        counts.set(cid, (counts.get(cid) ?? 0) + 1);
      }
    }
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      parentId: r.parent_id ? String(r.parent_id) : null,
      ...(r.description ? { description: String(r.description) } : {}),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      docCount: counts.get(String(r.id)) ?? 0,
    }));
  }

  upsertCollection(input: { id?: string; name: string; parentId?: string | null; description?: string }): WorkspaceCollection {
    const name = input.name.trim().slice(0, 80);
    if (!name) throw new Error('合集名称不能为空');
    const description = (input.description ?? '').trim().slice(0, 240);
    const parentId = input.parentId?.trim() || null;
    const now = nowIso();

    if (input.id) {
      const existing = this.db.prepare('SELECT id, created_at FROM workspace_collections WHERE id = ?').get(input.id) as Row | undefined;
      if (existing) {
        this.db
          .prepare('UPDATE workspace_collections SET name = ?, parent_id = ?, description = ?, updated_at = ? WHERE id = ?')
          .run(name, parentId, description, now, input.id);
        return this.listCollections().find((c) => c.id === input.id) ?? {
          id: input.id,
          name,
          parentId,
          ...(description ? { description } : {}),
          createdAt: String(existing.created_at),
          updatedAt: now,
          docCount: 0,
        };
      }
    }

    const id = input.id?.trim() || `col-${newId()}`;
    this.db
      .prepare(
        'INSERT INTO workspace_collections (id, name, parent_id, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, name, parentId, description, now, now);
    return {
      id,
      name,
      parentId,
      ...(description ? { description } : {}),
      createdAt: now,
      updatedAt: now,
      docCount: 0,
    };
  }

  deleteCollection(collectionId: string): boolean {
    const docs = this.listWorkspaceTree();
    for (const d of docs) {
      if (d.collectionIds?.includes(collectionId)) {
        this.updateDocumentMeta(d.docId, {
          collectionIds: d.collectionIds.filter((c) => c !== collectionId),
        });
      }
    }
    const res = this.db.prepare('DELETE FROM workspace_collections WHERE id = ?').run(collectionId);
    return Number(res.changes ?? 0) > 0;
  }

  // --------------------------------------------------- research workspaces

  listResearchWorkspaces(): ResearchWorkspace[] {
    const rows = this.db
      .prepare('SELECT id, title, research_question, doc_ids, created_at, updated_at FROM research_workspaces ORDER BY updated_at DESC')
      .all() as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      researchQuestion: String(r.research_question ?? ''),
      docIds: this.parseStringArrayJson(r.doc_ids, 64),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  getResearchWorkspace(id: string): ResearchWorkspace | null {
    const r = this.db
      .prepare('SELECT id, title, research_question, doc_ids, created_at, updated_at FROM research_workspaces WHERE id = ?')
      .get(id) as Row | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      title: String(r.title),
      researchQuestion: String(r.research_question ?? ''),
      docIds: this.parseStringArrayJson(r.doc_ids, 64),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  upsertResearchWorkspace(input: {
    id?: string;
    title: string;
    researchQuestion?: string;
    docIds: readonly string[];
  }): ResearchWorkspace {
    const title = input.title.trim().slice(0, 120);
    if (!title) throw new Error('研究专题名称不能为空');
    const researchQuestion = (input.researchQuestion ?? '').trim().slice(0, 800);
    const docIds = [...new Set(input.docIds.map((d) => d.trim()).filter(Boolean))].slice(0, 64);
    const now = nowIso();

    if (input.id) {
      const existing = this.db.prepare('SELECT id, created_at FROM research_workspaces WHERE id = ?').get(input.id) as Row | undefined;
      if (existing) {
        this.db
          .prepare('UPDATE research_workspaces SET title = ?, research_question = ?, doc_ids = ?, updated_at = ? WHERE id = ?')
          .run(title, researchQuestion, JSON.stringify(docIds), now, input.id);
        return {
          id: input.id,
          title,
          researchQuestion,
          docIds,
          createdAt: String(existing.created_at),
          updatedAt: now,
        };
      }
    }

    const id = input.id?.trim() || `ws-${newId()}`;
    this.db
      .prepare(
        'INSERT INTO research_workspaces (id, title, research_question, doc_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, title, researchQuestion, JSON.stringify(docIds), now, now);
    return {
      id,
      title,
      researchQuestion,
      docIds,
      createdAt: now,
      updatedAt: now,
    };
  }

  deleteResearchWorkspace(id: string): boolean {
    const res = this.db.prepare('DELETE FROM research_workspaces WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  removeDocument(docId: string): void {
    this.db.prepare('DELETE FROM workspace_documents WHERE doc_id = ?').run(docId);
  }

  /** Completely purges all workspace, session, message, attachment, memory, and artifact rows for a document. */
  purgeDocumentRecords(docId: string): void {
    this.memory.purgeDocument(docId);
    this.db.prepare('DELETE FROM agent_attachments WHERE doc_id = ?').run(docId);
    this.db.prepare('DELETE FROM agent_artifacts WHERE doc_id = ?').run(docId);
    this.db.prepare('DELETE FROM agent_sessions WHERE doc_id = ?').run(docId);
    this.db.prepare('DELETE FROM workspace_documents WHERE doc_id = ?').run(docId);
  }

  // ------------------------------------------------------------- skill prefs

  getSkillPrefs(): Record<string, boolean> {
    const rows = this.db.prepare('SELECT skill_id, enabled FROM agent_skill_prefs').all() as Row[];
    const map: Record<string, boolean> = {};
    for (const r of rows) {
      map[String(r.skill_id)] = Boolean(r.enabled);
    }
    return map;
  }

  setSkillEnabled(skillId: string, enabled: boolean): void {
    this.db
      .prepare(
        `INSERT INTO agent_skill_prefs (skill_id, enabled, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(skill_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(skillId, enabled ? 1 : 0, nowIso());
  }

  // ---------------------------------------------------------------- sessions

  listSessions(docId: string): AgentSession[] {
    const rows = this.db
      .prepare(`
        SELECT s.id, s.doc_id, s.title, s.created_at, s.updated_at,
               (SELECT COUNT(*) FROM agent_messages m WHERE m.session_id = s.id) AS message_count
        FROM agent_sessions s
        WHERE s.doc_id = ?
        ORDER BY s.updated_at DESC
      `)
      .all(docId) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      docId: String(r.doc_id),
      title: String(r.title),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      messageCount: Number(r.message_count ?? 0),
    }));
  }

  getSession(sessionId: string): AgentSession | null {
    const r = this.db
      .prepare(`
        SELECT s.id, s.doc_id, s.title, s.created_at, s.updated_at,
               (SELECT COUNT(*) FROM agent_messages m WHERE m.session_id = s.id) AS message_count
        FROM agent_sessions s
        WHERE s.id = ?
      `)
      .get(sessionId) as Row | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      docId: String(r.doc_id),
      title: String(r.title),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      messageCount: Number(r.message_count ?? 0),
    };
  }

  createSession(docId: string, title = '新对话'): AgentSession {
    const id = `ags-${newId()}`;
    const now = nowIso();
    this.db
      .prepare('INSERT INTO agent_sessions (id, doc_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, docId, title, now, now);
    return { id, docId, title, createdAt: now, updatedAt: now, messageCount: 0 };
  }

  updateSessionTitle(sessionId: string, title: string): void {
    this.db
      .prepare('UPDATE agent_sessions SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, nowIso(), sessionId);
  }

  touchSession(sessionId: string): void {
    this.db.prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?').run(nowIso(), sessionId);
  }

  deleteSession(sessionId: string): void {
    this.db.prepare('DELETE FROM agent_sessions WHERE id = ?').run(sessionId);
  }

  // ---------------------------------------------------------------- messages

  listMessages(sessionId: string): AgentMessage[] {
    const rows = this.db
      .prepare('SELECT id, session_id, role, content, citations, evidence_pages, evidence_sources, attachment_ids, context_stats, subagents, tool_traces, artifact_ids, created_at FROM agent_messages WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      role: (r.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
      content: String(r.content),
      citations: JSON.parse(String(r.citations ?? '[]')) as number[],
      evidencePages: JSON.parse(String(r.evidence_pages ?? '[]')) as PageEvidenceRecord[],
      evidenceSources: JSON.parse(String(r.evidence_sources ?? '[]')) as SourceEvidenceRecord[],
      attachmentIds: JSON.parse(String(r.attachment_ids ?? '[]')) as string[],
      ...(r.context_stats ? { contextStats: JSON.parse(String(r.context_stats)) as AgentContextStats } : {}),
      ...(r.subagents ? { subagents: JSON.parse(String(r.subagents)) as AgentSubagentRun[] } : {}),
      toolTraces: JSON.parse(String(r.tool_traces ?? '[]')) as AgentToolTrace[],
      artifactIds: JSON.parse(String(r.artifact_ids ?? '[]')) as string[],
      createdAt: String(r.created_at),
    }));
  }

  appendMessage(input: {
    sessionId: string;
    role: 'user' | 'assistant';
    content: string;
    citations?: number[];
    evidencePages?: PageEvidenceRecord[];
    evidenceSources?: SourceEvidenceRecord[];
    attachmentIds?: string[];
    contextStats?: AgentContextStats;
    subagents?: AgentSubagentRun[];
    toolTraces?: AgentToolTrace[];
    artifactIds?: string[];
  }): AgentMessage {
    const id = `agm-${newId()}`;
    const createdAt = nowIso();
    const msg: AgentMessage = {
      id,
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      citations: input.citations ?? [],
      evidencePages: input.evidencePages ?? [],
      evidenceSources: input.evidenceSources ?? [],
      attachmentIds: input.attachmentIds ?? [],
      ...(input.contextStats ? { contextStats: input.contextStats } : {}),
      ...(input.subagents?.length ? { subagents: input.subagents } : {}),
      toolTraces: input.toolTraces ?? [],
      artifactIds: input.artifactIds ?? [],
      createdAt,
    };
    this.db
      .prepare(
        'INSERT INTO agent_messages (id, session_id, role, content, citations, evidence_pages, evidence_sources, attachment_ids, context_stats, subagents, tool_traces, artifact_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        msg.id,
        msg.sessionId,
        msg.role,
        msg.content,
        JSON.stringify(msg.citations),
        JSON.stringify(msg.evidencePages ?? []),
        JSON.stringify(msg.evidenceSources ?? []),
        JSON.stringify(msg.attachmentIds ?? []),
        msg.contextStats ? JSON.stringify(msg.contextStats) : null,
        msg.subagents?.length ? JSON.stringify(msg.subagents) : null,
        JSON.stringify(msg.toolTraces),
        JSON.stringify(msg.artifactIds),
        msg.createdAt,
      );
    this.touchSession(msg.sessionId);
    return msg;
  }

  // ------------------------------------------------------------- attachments

  private mapAttachmentRow(r: Row): AgentAttachment {
    return {
      id: String(r.id),
      docId: String(r.doc_id),
      sessionId: r.session_id ? String(r.session_id) : null,
      fileName: String(r.file_name),
      mimeType: String(r.mime_type),
      kind: (r.kind as AttachmentKind) || 'text',
      sizeBytes: Number(r.size_bytes ?? 0),
      filePath: String(r.file_path),
      summary: JSON.parse(String(r.summary ?? '{}')) as AttachmentSummary,
      createdAt: String(r.created_at),
    };
  }

  saveAttachment(input: {
    id?: string;
    docId: string;
    sessionId?: string | null;
    fileName: string;
    mimeType: string;
    kind: AttachmentKind;
    sizeBytes: number;
    filePath: string;
    summary: AttachmentSummary;
  }): AgentAttachment {
    const id = input.id ?? `att-${newId()}`;
    const createdAt = nowIso();
    this.db
      .prepare(
        'INSERT OR REPLACE INTO agent_attachments (id, doc_id, session_id, file_name, mime_type, kind, size_bytes, file_path, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        input.docId,
        input.sessionId ?? null,
        input.fileName,
        input.mimeType,
        input.kind,
        input.sizeBytes,
        input.filePath,
        JSON.stringify(input.summary),
        createdAt,
      );
    return {
      id,
      docId: input.docId,
      sessionId: input.sessionId ?? null,
      fileName: input.fileName,
      mimeType: input.mimeType,
      kind: input.kind,
      sizeBytes: input.sizeBytes,
      filePath: input.filePath,
      summary: input.summary,
      createdAt,
    };
  }

  getAttachment(attachmentId: string): AgentAttachment | null {
    const r = this.db
      .prepare('SELECT id, doc_id, session_id, file_name, mime_type, kind, size_bytes, file_path, summary, created_at FROM agent_attachments WHERE id = ?')
      .get(attachmentId) as Row | undefined;
    return r ? this.mapAttachmentRow(r) : null;
  }

  listAttachments(docId: string, sessionId?: string | null): AgentAttachment[] {
    const rows = sessionId
      ? (this.db
          .prepare(
            'SELECT id, doc_id, session_id, file_name, mime_type, kind, size_bytes, file_path, summary, created_at FROM agent_attachments WHERE doc_id = ? AND (session_id = ? OR session_id IS NULL) ORDER BY created_at ASC',
          )
          .all(docId, sessionId) as Row[])
      : (this.db
          .prepare(
            'SELECT id, doc_id, session_id, file_name, mime_type, kind, size_bytes, file_path, summary, created_at FROM agent_attachments WHERE doc_id = ? ORDER BY created_at DESC',
          )
          .all(docId) as Row[]);
    return rows.map((r) => this.mapAttachmentRow(r));
  }

  deleteAttachment(attachmentId: string): void {
    if (this.docDirForDoc) {
      const existing = this.getAttachment(attachmentId);
      if (existing) {
        const docDir = this.docDirForDoc(existing.docId);
        const full = join(docDir, existing.filePath);
        if (existsSync(full)) rmSync(full, { force: true });
        for (const suffix of ['', '-wal', '-shm']) {
          const idx = join(docDir, 'attachments', `${attachmentId}.search.sqlite${suffix}`);
          if (existsSync(idx)) rmSync(idx, { force: true });
        }
      }
    }
    this.db.prepare('DELETE FROM agent_attachments WHERE id = ?').run(attachmentId);
  }

  // --------------------------------------------------------------- artifacts

  private materializeArtifact(art: AgentArtifact, previousTitle?: string): AgentArtifact {
    if (!this.artifactsDirForDoc) return art;
    const dir = this.artifactsDirForDoc(art.docId);
    mkdirSync(dir, { recursive: true });
    if (previousTitle && previousTitle !== art.title) {
      const oldPath = join(dir, artifactFileName(previousTitle, art.id));
      if (existsSync(oldPath)) rmSync(oldPath, { force: true });
    }
    const name = artifactFileName(art.title, art.id);
    writeFileSync(join(dir, name), formatArtifactDiskMarkdown(art), 'utf8');
    return { ...art, filePath: `artifacts/${name}` };
  }

  private withFilePath(art: AgentArtifact): AgentArtifact {
    if (!this.artifactsDirForDoc) return art;
    return { ...art, filePath: `artifacts/${artifactFileName(art.title, art.id)}` };
  }

  /** Ensures every persisted artifact in SQLite also exists as a readable `.md` file on disk. */
  syncArtifactsToDisk(): number {
    if (!this.artifactsDirForDoc) return 0;
    const rows = this.db
      .prepare('SELECT id, doc_id, session_id, title, kind, markdown, citations, created_at, updated_at FROM agent_artifacts')
      .all() as Row[];
    let written = 0;
    for (const r of rows) {
      const art: AgentArtifact = {
        id: String(r.id),
        docId: String(r.doc_id),
        sessionId: r.session_id ? String(r.session_id) : null,
        title: String(r.title),
        kind: (r.kind as AgentArtifactKind) || 'notes',
        markdown: String(r.markdown),
        citations: JSON.parse(String(r.citations ?? '[]')) as number[],
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      };
      const dir = this.artifactsDirForDoc(art.docId);
      const fullPath = join(dir, artifactFileName(art.title, art.id));
      if (!existsSync(fullPath)) {
        this.materializeArtifact(art);
        written++;
      }
    }
    return written;
  }

  getArtifact(artifactId: string): AgentArtifact | null {
    const r = this.db
      .prepare('SELECT id, doc_id, session_id, title, kind, markdown, citations, created_at, updated_at FROM agent_artifacts WHERE id = ?')
      .get(artifactId) as Row | undefined;
    if (!r) return null;
    return this.withFilePath({
      id: String(r.id),
      docId: String(r.doc_id),
      sessionId: r.session_id ? String(r.session_id) : null,
      title: String(r.title),
      kind: (r.kind as AgentArtifactKind) || 'notes',
      markdown: String(r.markdown),
      citations: JSON.parse(String(r.citations ?? '[]')) as number[],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    });
  }

  listArtifacts(docId: string): AgentArtifact[] {
    const rows = this.db
      .prepare('SELECT id, doc_id, session_id, title, kind, markdown, citations, created_at, updated_at FROM agent_artifacts WHERE doc_id = ? ORDER BY updated_at DESC')
      .all(docId) as Row[];
    return rows.map((r) =>
      this.withFilePath({
        id: String(r.id),
        docId: String(r.doc_id),
        sessionId: r.session_id ? String(r.session_id) : null,
        title: String(r.title),
        kind: (r.kind as AgentArtifactKind) || 'notes',
        markdown: String(r.markdown),
        citations: JSON.parse(String(r.citations ?? '[]')) as number[],
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      }),
    );
  }

  saveArtifact(input: {
    id?: string;
    docId: string;
    sessionId?: string | null;
    title: string;
    kind: AgentArtifactKind;
    markdown: string;
    citations?: number[];
  }): AgentArtifact {
    const now = nowIso();
    const citations = [...new Set((input.citations ?? []).filter((n) => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b);
    if (input.id) {
      const existing = this.db.prepare('SELECT id, title, created_at FROM agent_artifacts WHERE id = ?').get(input.id) as Row | undefined;
      if (existing) {
        this.db
          .prepare('UPDATE agent_artifacts SET title = ?, kind = ?, markdown = ?, citations = ?, updated_at = ? WHERE id = ?')
          .run(input.title, input.kind, input.markdown, JSON.stringify(citations), now, input.id);
        return this.materializeArtifact(
          {
            id: input.id,
            docId: input.docId,
            sessionId: input.sessionId ?? null,
            title: input.title,
            kind: input.kind,
            markdown: input.markdown,
            citations,
            createdAt: String(existing.created_at),
            updatedAt: now,
          },
          String(existing.title),
        );
      }
    }
    const id = `art-${newId()}`;
    this.db
      .prepare(
        'INSERT INTO agent_artifacts (id, doc_id, session_id, title, kind, markdown, citations, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, input.docId, input.sessionId ?? null, input.title, input.kind, input.markdown, JSON.stringify(citations), now, now);
    return this.materializeArtifact({
      id,
      docId: input.docId,
      sessionId: input.sessionId ?? null,
      title: input.title,
      kind: input.kind,
      markdown: input.markdown,
      citations,
      createdAt: now,
      updatedAt: now,
    });
  }

  deleteArtifact(artifactId: string): void {
    if (this.artifactsDirForDoc) {
      const existing = this.db.prepare('SELECT doc_id, title FROM agent_artifacts WHERE id = ?').get(artifactId) as Row | undefined;
      if (existing) {
        const file = join(this.artifactsDirForDoc(String(existing.doc_id)), artifactFileName(String(existing.title), artifactId));
        if (existsSync(file)) rmSync(file, { force: true });
      }
    }
    this.db.prepare('DELETE FROM agent_artifacts WHERE id = ?').run(artifactId);
  }

  // ------------------------------------------------------- global glossary

  listGlobalGlossary(filter?: { query?: string; domain?: string; targetLang?: string }): GlobalGlossaryEntry[] {
    const clauses: string[] = [];
    const params: string[] = [];
    const domain = filter?.domain?.trim();
    if (domain) {
      clauses.push('LOWER(domain) = LOWER(?)');
      params.push(domain);
    }
    const targetLang = filter?.targetLang?.trim();
    if (targetLang && targetLang !== 'all') {
      clauses.push("(target_lang = '' OR LOWER(target_lang) = 'any' OR LOWER(target_lang) = LOWER(?))");
      params.push(targetLang);
    }
    const query = filter?.query?.trim();
    if (query) {
      clauses.push('(LOWER(source) LIKE LOWER(?) OR LOWER(target) LIKE LOWER(?) OR LOWER(note) LIKE LOWER(?) OR LOWER(domain) LIKE LOWER(?))');
      const like = `%${query}%`;
      params.push(like, like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT id, source, target, domain, source_lang, target_lang, note, updated_at
         FROM global_glossary ${where}
         ORDER BY updated_at DESC, LOWER(source) ASC`,
      )
      .all(...params) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      source: String(r.source),
      target: String(r.target),
      ...(r.domain ? { domain: String(r.domain) } : {}),
      ...(r.source_lang && String(r.source_lang) !== 'auto' ? { sourceLang: String(r.source_lang) } : {}),
      ...(r.target_lang ? { targetLang: String(r.target_lang) } : {}),
      ...(r.note ? { note: String(r.note) } : {}),
      updatedAt: String(r.updated_at),
    }));
  }

  listGlobalGlossaryForTarget(targetLang?: string): GlossaryEntry[] {
    return this.listGlobalGlossary({ targetLang: targetLang || undefined }).map((g) => ({
      id: g.id,
      source: g.source,
      target: g.target,
    }));
  }

  listGlossaryDomains(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT domain FROM global_glossary WHERE domain != '' ORDER BY LOWER(domain) ASC")
      .all() as Row[];
    return rows.map((r) => String(r.domain));
  }

  upsertGlobalGlossary(
    input: Omit<GlobalGlossaryEntry, 'id' | 'updatedAt'> & { id?: string },
  ): { entry: GlobalGlossaryEntry; created: boolean } {
    const source = input.source.trim().slice(0, 200);
    const target = input.target.trim().slice(0, 200);
    if (!source || !target) {
      throw new Error('原文术语和固定译法不能为空');
    }
    const domain = (input.domain ?? '').trim().slice(0, 80);
    const sourceLang = (input.sourceLang ?? 'auto').trim().slice(0, 24) || 'auto';
    const targetLang = (input.targetLang ?? '').trim().slice(0, 24);
    const note = (input.note ?? '').trim().slice(0, 300);
    const now = nowIso();

    const existing = (
      input.id
        ? this.db.prepare('SELECT id FROM global_glossary WHERE id = ?').get(input.id)
        : this.db
            .prepare('SELECT id FROM global_glossary WHERE LOWER(source) = LOWER(?) AND LOWER(target_lang) = LOWER(?)')
            .get(source, targetLang)
    ) as Row | undefined;

    if (existing) {
      const id = String(existing.id);
      this.db
        .prepare(
          'UPDATE global_glossary SET source = ?, target = ?, domain = ?, source_lang = ?, target_lang = ?, note = ?, updated_at = ? WHERE id = ?',
        )
        .run(source, target, domain, sourceLang, targetLang, note, now, id);
      return {
        created: false,
        entry: {
          id,
          source,
          target,
          ...(domain ? { domain } : {}),
          ...(sourceLang !== 'auto' ? { sourceLang } : {}),
          ...(targetLang ? { targetLang } : {}),
          ...(note ? { note } : {}),
          updatedAt: now,
        },
      };
    }

    const id = input.id?.trim() || `gg-${newId()}`;
    this.db
      .prepare(
        `INSERT INTO global_glossary (id, source, target, domain, source_lang, target_lang, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, source, target, domain, sourceLang, targetLang, note, now, now);
    return {
      created: true,
      entry: {
        id,
        source,
        target,
        ...(domain ? { domain } : {}),
        ...(sourceLang !== 'auto' ? { sourceLang } : {}),
        ...(targetLang ? { targetLang } : {}),
        ...(note ? { note } : {}),
        updatedAt: now,
      },
    };
  }

  bulkUpsertGlobalGlossary(
    entries: readonly (Omit<GlobalGlossaryEntry, 'id' | 'updatedAt'> & { id?: string })[],
  ): { added: number; updated: number; total: number } {
    let added = 0;
    let updated = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of entries) {
        if (!item.source?.trim() || !item.target?.trim()) continue;
        const res = this.upsertGlobalGlossary(item);
        if (res.created) added++;
        else updated++;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM global_glossary').get() as Row;
    return { added, updated, total: Number(row?.cnt ?? 0) };
  }

  deleteGlobalGlossary(id: string): boolean {
    const res = this.db.prepare('DELETE FROM global_glossary WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }
}
