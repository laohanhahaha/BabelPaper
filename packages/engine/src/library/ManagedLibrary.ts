/**
 * ManagedLibrary: self-contained, commercialization-ready document library.
 *
 * Physical layout:
 *   <rootDir>/
 *   ├── library.sqlite                  (workspace documents, sessions, messages, artifact metadata)
 *   └── docs/
 *       └── <docId>/                    (1 paper / chip manual = 1 self-contained project folder)
 *           ├── source.pdf              (content-deduplicated managed copy; never breaks on external moves)
 *           ├── project.babel           (blocks, on-demand translations, annotations, glossary)
 *           └── artifacts/*.md          (human-readable Markdown files synced with SQLite)
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { AgentStore } from '../agent/AgentStore';
import type { LibraryDocumentStats, LibrarySearchHit, LibrarySearchResult, LibraryStats } from '../agent/types';
import { SearchIndex } from '../index/SearchIndex';
import type { EmbeddingProvider } from '../index/embeddingProvider';
import {
  citationToAcademicMetadata,
  docToCitationRecord,
  formatBibTeX,
  formatRIS,
  parseBibTeX,
  parseRIS,
} from './citationFormats';
import { sha256 } from '../util';

export interface ManagedLibraryOptions {
  /** Legacy flat projects directory (`<docId>.babel` + `agent.sqlite`) to migrate non-destructively once. */
  legacyProjectsDir?: string;
  /** Optional fallback directories used once during migration to backfill missing `source.pdf` copies. */
  fallbackPdfDirs?: string[];
}

function safeFileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function dirSizeBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(full);
    else total += safeFileSize(full);
  }
  return total;
}

export class ManagedLibrary {
  readonly rootDir: string;
  readonly docsDir: string;
  readonly dbPath: string;
  readonly store: AgentStore;

  private constructor(rootDir: string, store: AgentStore) {
    this.rootDir = rootDir;
    this.docsDir = join(rootDir, 'docs');
    this.dbPath = join(rootDir, 'library.sqlite');
    this.store = store;
  }

  static open(rootDir: string, options: ManagedLibraryOptions = {}): ManagedLibrary {
    const absRoot = resolve(rootDir);
    const docsDir = join(absRoot, 'docs');
    const dbPath = join(absRoot, 'library.sqlite');
    mkdirSync(docsDir, { recursive: true });

    // Non-destructive one-time migration from legacy flat `projects-real/` layout.
    if (options.legacyProjectsDir && existsSync(options.legacyProjectsDir)) {
      const legacyAgentDb = join(options.legacyProjectsDir, 'agent.sqlite');
      if (!existsSync(dbPath) && existsSync(legacyAgentDb)) {
        copyFileSync(legacyAgentDb, dbPath);
        for (const suffix of ['-wal', '-shm']) {
          if (existsSync(`${legacyAgentDb}${suffix}`)) copyFileSync(`${legacyAgentDb}${suffix}`, `${dbPath}${suffix}`);
        }
      }
      for (const entry of readdirSync(options.legacyProjectsDir)) {
        if (!entry.endsWith('.babel')) continue;
        const docId = entry.slice(0, -'.babel'.length);
        const targetDir = join(docsDir, docId);
        const targetDb = join(targetDir, 'project.babel');
        if (!existsSync(targetDb)) {
          mkdirSync(targetDir, { recursive: true });
          const src = join(options.legacyProjectsDir, entry);
          copyFileSync(src, targetDb);
          for (const suffix of ['-wal', '-shm']) {
            if (existsSync(`${src}${suffix}`)) copyFileSync(`${src}${suffix}`, `${targetDb}${suffix}`);
          }
        }
      }
    }

    const store = AgentStore.open(dbPath, {
      artifactsDirForDoc: (docId) => join(docsDir, docId, 'artifacts'),
      docDirForDoc: (docId) => join(docsDir, docId),
    });
    const library = new ManagedLibrary(absRoot, store);

    // Backfill `source.pdf` for migrated workspace documents if a copy can be found.
    if (options.fallbackPdfDirs?.length) {
      for (const doc of store.listWorkspaceTree()) {
        if (library.hasSourcePdf(doc.docId)) continue;
        const safeName = basename(doc.fileName);
        for (const dir of options.fallbackPdfDirs) {
          const candidate = join(dir, safeName);
          if (existsSync(candidate)) {
            library.ensureSourcePdf(doc.docId, readFileSync(candidate));
            break;
          }
        }
      }
    }

    // Ensure every persisted artifact in SQLite has a readable `.md` file on disk.
    store.syncArtifactsToDisk();
    return library;
  }

  close(): void {
    this.store.close();
  }

  docDir(docId: string): string {
    return join(this.docsDir, docId);
  }

  sourcePdfPath(docId: string): string {
    return join(this.docDir(docId), 'source.pdf');
  }

  projectDbPath(docId: string): string {
    const dir = this.docDir(docId);
    mkdirSync(dir, { recursive: true });
    return join(dir, 'project.babel');
  }

  searchIndexPath(docId: string): string {
    const dir = this.docDir(docId);
    mkdirSync(dir, { recursive: true });
    return join(dir, 'search.sqlite');
  }

  artifactsDir(docId: string): string {
    return join(this.docDir(docId), 'artifacts');
  }

  /** Directory storing user-authored Progressive Disclosure `*.md` Agent Skills (`<rootDir>/skills/`). */
  skillsDir(): string {
    const dir = join(this.rootDir, 'skills');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  attachmentsDir(docId: string): string {
    const dir = join(this.docDir(docId), 'attachments');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Persists a conversation-uploaded attachment inside `docs/<docId>/attachments/` and returns its relative path. */
  saveAttachmentFile(docId: string, attachmentId: string, fileName: string, bytes: Uint8Array): string {
    const dir = this.attachmentsDir(docId);
    const safeName = basename(fileName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || 'file';
    const storedName = `${attachmentId}-${safeName}`;
    writeFileSync(join(dir, storedName), bytes);
    return `attachments/${storedName}`;
  }

  /** Reads an attachment's raw bytes from `docs/<docId>/<relativePath>` safely (guards against path traversal). */
  readAttachmentFile(docId: string, relativePath: string): Uint8Array | null {
    const baseDir = resolve(this.docDir(docId));
    const full = resolve(baseDir, relativePath);
    if (!full.startsWith(baseDir) || !existsSync(full)) return null;
    return new Uint8Array(readFileSync(full));
  }

  attachmentSearchIndexPath(docId: string, attachmentId: string): string {
    const dir = this.attachmentsDir(docId);
    return join(dir, `${attachmentId}.search.sqlite`);
  }

  hasSourcePdf(docId: string): boolean {
    return existsSync(this.sourcePdfPath(docId));
  }

  /** Computes content-addressed docId and stores `docs/<docId>/source.pdf` with SHA-256 deduplication. */
  importPdfBytes(data: Uint8Array): { docId: string; pdfPath: string; deduplicated: boolean } {
    const docId = `doc-${sha256(data).slice(0, 24)}`;
    const deduplicated = this.ensureSourcePdf(docId, data);
    return { docId, pdfPath: this.sourcePdfPath(docId), deduplicated };
  }

  /** Ensures `docs/<docId>/source.pdf` exists; returns true when already present (deduplicated). */
  ensureSourcePdf(docId: string, data: Uint8Array): boolean {
    const dir = this.docDir(docId);
    mkdirSync(dir, { recursive: true });
    const pdfPath = this.sourcePdfPath(docId);
    if (existsSync(pdfPath) && safeFileSize(pdfPath) === data.byteLength) return true;
    writeFileSync(pdfPath, data);
    return false;
  }

  readSourcePdf(docId: string): Uint8Array | null {
    const pdfPath = this.sourcePdfPath(docId);
    if (!existsSync(pdfPath)) return null;
    return new Uint8Array(readFileSync(pdfPath));
  }

  /** Searches across all indexed managed documents in `library.sqlite` using each document's persisted SQLite FTS5 + symbol index. */
  searchLibrary(
    query: string,
    options: { mode?: 'auto' | 'exact' | 'symbol'; maxResults?: number; maxPerDoc?: number; tag?: string } = {},
  ): LibrarySearchResult {
    const trimmed = query.trim();
    const mode = options.mode ?? 'auto';
    const maxResults = Math.max(1, Math.min(80, Math.trunc(options.maxResults ?? 30)));
    const maxPerDoc = Math.max(1, Math.min(10, Math.trunc(options.maxPerDoc ?? 4)));
    const tagFilter = options.tag?.trim().toLowerCase() || '';

    const allDocs = this.store.listWorkspaceTree().filter((doc) => {
      if (!tagFilter) return true;
      return (doc.tags ?? []).some((t) => t.toLowerCase() === tagFilter);
    });

    if (!trimmed) {
      return { query: trimmed, mode, totalDocs: allDocs.length, indexedDocs: 0, matches: [] };
    }

    let indexedDocs = 0;
    const hits: LibrarySearchHit[] = [];

    for (const doc of allDocs) {
      const idxPath = join(this.docDir(doc.docId), 'search.sqlite');
      if (!existsSync(idxPath)) continue;
      let index: SearchIndex | null = null;
      try {
        index = SearchIndex.open(idxPath);
        if (index.getIndexedPages().size <= 0) continue;
        indexedDocs += 1;
        const found = index.search(trimmed, { mode, maxResults: maxPerDoc });
        for (const match of found) {
          hits.push({
            docId: doc.docId,
            title: doc.title,
            fileName: doc.fileName,
            pageIndex: match.pageIndex,
            heading: match.heading,
            snippet: match.snippet,
            matchCount: match.matchCount,
            score: match.score,
          });
        }
      } catch {
        // Ignore locked or uninitialized index on a sibling document.
      } finally {
        index?.close();
      }
    }

    hits.sort((a, b) => b.score - a.score || b.matchCount - a.matchCount || a.pageIndex - b.pageIndex);
    return {
      query: trimmed,
      mode,
      totalDocs: allDocs.length,
      indexedDocs,
      matches: hits.slice(0, maxResults),
    };
  }

  /**
   * Cross-document hybrid search combining persisted FTS5/symbol hits with
   * dense vector cosine similarity via Reciprocal Rank Fusion (RRF).
   * Falls back cleanly to lexical search when no embedding provider or vectors exist.
   */
  async searchLibraryHybrid(
    query: string,
    options: {
      mode?: 'auto' | 'exact' | 'symbol';
      maxResults?: number;
      maxPerDoc?: number;
      tag?: string;
      docIds?: readonly string[];
      embeddingProvider?: EmbeddingProvider | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<LibrarySearchResult> {
    const trimmed = query.trim();
    const mode = options.mode ?? 'auto';
    const maxResults = Math.max(1, Math.min(80, Math.trunc(options.maxResults ?? 30)));
    const maxPerDoc = Math.max(1, Math.min(10, Math.trunc(options.maxPerDoc ?? 4)));
    const tagFilter = options.tag?.trim().toLowerCase() || '';
    const docIdSet = options.docIds && options.docIds.length > 0 ? new Set(options.docIds) : null;

    const allDocs = this.store.listWorkspaceTree().filter((doc) => {
      if (docIdSet && !docIdSet.has(doc.docId)) return false;
      if (!tagFilter) return true;
      return (doc.tags ?? []).some((t) => t.toLowerCase() === tagFilter);
    });

    if (!trimmed) {
      return { query: trimmed, mode, totalDocs: allDocs.length, indexedDocs: 0, vectorDocs: 0, usedVector: false, matches: [] };
    }

    const provider = mode === 'auto' ? (options.embeddingProvider ?? null) : null;
    let queryVector: Float32Array | null = null;
    if (provider) {
      try {
        queryVector = await provider.embedQuery(trimmed, options.signal);
      } catch {
        queryVector = null;
      }
    }

    let indexedDocs = 0;
    let vectorDocs = 0;
    const lexicalRanked: LibrarySearchHit[] = [];
    const vectorRanked: LibrarySearchHit[] = [];

    for (const doc of allDocs) {
      const idxPath = join(this.docDir(doc.docId), 'search.sqlite');
      if (!existsSync(idxPath)) continue;
      let index: SearchIndex | null = null;
      try {
        index = SearchIndex.open(idxPath);
        if (index.getIndexedPages().size <= 0) continue;
        indexedDocs += 1;

        const lexHits = index.search(trimmed, { mode, maxResults: maxPerDoc });
        for (const match of lexHits) {
          lexicalRanked.push({
            docId: doc.docId,
            title: doc.title,
            fileName: doc.fileName,
            pageIndex: match.pageIndex,
            heading: match.heading,
            snippet: match.snippet,
            matchCount: match.matchCount,
            score: match.score,
            matchedVia: 'lexical',
          });
        }

        if (provider && queryVector && index.embeddedPageCount(provider.model) > 0) {
          vectorDocs += 1;
          const vecHits = index.vectorSearch(queryVector, provider.model, { maxResults: maxPerDoc });
          for (const v of vecHits) {
            vectorRanked.push({
              docId: doc.docId,
              title: doc.title,
              fileName: doc.fileName,
              pageIndex: v.pageIndex,
              heading: v.heading,
              snippet: v.snippet,
              matchCount: 1,
              score: v.score,
              matchedVia: 'vector',
            });
          }
        }
      } catch {
        // Skip locked or unreadable sibling index.
      } finally {
        index?.close();
      }
    }

    if (vectorRanked.length === 0) {
      lexicalRanked.sort((a, b) => b.score - a.score || b.matchCount - a.matchCount || a.pageIndex - b.pageIndex);
      return {
        query: trimmed,
        mode,
        totalDocs: allDocs.length,
        indexedDocs,
        vectorDocs,
        usedVector: false,
        matches: lexicalRanked.slice(0, maxResults),
      };
    }

    lexicalRanked.sort((a, b) => b.score - a.score || b.matchCount - a.matchCount || a.pageIndex - b.pageIndex);
    vectorRanked.sort((a, b) => b.score - a.score || a.pageIndex - b.pageIndex);

    const RRF_K = 60;
    const fused = new Map<string, LibrarySearchHit & { hasLex: boolean; hasVec: boolean }>();

    lexicalRanked.forEach((hit, rank) => {
      const key = `${hit.docId}:${hit.pageIndex}`;
      const rrf = 1.0 / (RRF_K + rank + 1);
      fused.set(key, { ...hit, score: rrf, hasLex: true, hasVec: false });
    });

    vectorRanked.forEach((hit, rank) => {
      const key = `${hit.docId}:${hit.pageIndex}`;
      const rrf = 0.95 / (RRF_K + rank + 1);
      const cur = fused.get(key);
      if (cur) {
        cur.score += rrf;
        cur.hasVec = true;
        cur.matchedVia = 'hybrid';
      } else {
        fused.set(key, { ...hit, score: rrf, hasLex: false, hasVec: true, matchedVia: 'vector' });
      }
    });

    const matches: LibrarySearchHit[] = [...fused.values()]
      .sort((a, b) => b.score - a.score || a.pageIndex - b.pageIndex)
      .slice(0, maxResults)
      .map(({ hasLex: _l, hasVec: _v, ...rest }) => rest);

    return {
      query: trimmed,
      mode,
      totalDocs: allDocs.length,
      indexedDocs,
      vectorDocs,
      usedVector: true,
      matches,
    };
  }

  /** Removes a document from workspace or completely purges its managed folder + SQLite records. */
  removeDocument(docId: string, purgeFiles = false): void {
    if (!purgeFiles) {
      this.store.removeDocument(docId);
      return;
    }
    this.store.purgeDocumentRecords(docId);
    const dir = this.docDir(docId);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }

  /** Builds a portable Markdown knowledge bundle (metadata + glossary + annotations + all Artifacts). */
  buildMarkdownBundle(
    docId: string,
    extras?: {
      glossary?: Array<{ source: string; target: string }>;
      annotations?: Array<{ quote: string; note?: string; pageIndex?: number }>;
    },
  ): { fileName: string; markdown: string } | null {
    const doc = this.store.getDocument(docId);
    if (!doc) return null;
    const artifacts = this.store.listArtifacts(docId);
    const lines: string[] = [
      `# ${doc.title}`,
      '',
      `- **文档 ID**：\`${doc.docId}\``,
      `- **原始文件名**：\`${doc.fileName}\``,
      `- **页数**：${doc.pageCount} 页`,
      `- **导出时间**：${new Date().toISOString()}`,
      `- **托管目录**：\`docs/${doc.docId}/\``,
      '',
    ];

    const glossary = extras?.glossary ?? [];
    if (glossary.length > 0) {
      lines.push('## 术语表', '', '| 原文术语 | 固定译法 |', '|---|---|');
      for (const g of glossary) {
        lines.push(`| ${g.source.replace(/\|/g, '\\|')} | ${g.target.replace(/\|/g, '\\|')} |`);
      }
      lines.push('');
    }

    const annotations = extras?.annotations ?? [];
    if (annotations.length > 0) {
      lines.push('## 批注与高亮', '');
      for (const a of annotations) {
        const pageTag = a.pageIndex !== undefined ? ` [p.${a.pageIndex + 1}]` : '';
        lines.push(`> ${a.quote.replace(/\s+/g, ' ').trim()}${pageTag}`);
        if (a.note) lines.push('', a.note.trim());
        lines.push('');
      }
    }

    if (artifacts.length > 0) {
      lines.push(`## Agent 产物（共 ${artifacts.length} 份）`, '');
      for (const art of artifacts) {
        const cites = art.citations.length > 0 ? ` · 引用页码：${art.citations.map((p) => `p.${p + 1}`).join(', ')}` : '';
        lines.push(`### ${art.title}`, '', `*类型：${art.kind}${cites}*`, '', art.markdown.trim(), '', '---', '');
      }
    } else {
      lines.push('## Agent 产物', '', '_尚未生成产物。_', '');
    }

    const safeSlug = doc.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, '-').slice(0, 48) || doc.docId;
    return {
      fileName: `${safeSlug}-knowledge-pack.md`,
      markdown: lines.join('\n'),
    };
  }

  /** Exports single document, collection, or full library bibliographic records as BibTeX or RIS. */
  exportCitations(
    format: 'bib' | 'ris',
    options: { docId?: string; collectionId?: string } = {},
  ): { fileName: string; content: string; count: number } {
    const docs = this.store.listWorkspaceTree().filter((d) => {
      if (options.docId && d.docId !== options.docId) return false;
      if (options.collectionId && !(d.collectionIds ?? []).includes(options.collectionId)) return false;
      return true;
    });
    const records = docs.map(docToCitationRecord);
    const content = format === 'ris' ? formatRIS(records) : formatBibTeX(records);
    const ext = format === 'ris' ? 'ris' : 'bib';
    const base =
      options.docId && docs[0]
        ? docs[0].title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, '-').slice(0, 48) || options.docId
        : 'babelpaper-library';
    return { fileName: `${base}.${ext}`, content, count: records.length };
  }

  /**
   * Imports BibTeX or RIS bibliographic metadata and enriches matching documents
   * already in the Managed Library (matching by DOI, arXiv ID, or normalized title).
   */
  importCitationMetadata(
    raw: string,
    format?: 'bib' | 'ris',
  ): { parsed: number; matched: number; unmatched: number; updatedDocIds: string[] } {
    const trimmed = raw.trim();
    const isRis = format === 'ris' || (!format && /^TY\s{1,2}-/m.test(trimmed));
    const records = isRis ? parseRIS(trimmed) : parseBibTeX(trimmed);
    const docs = this.store.listWorkspaceTree();
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();

    const updatedDocIds: string[] = [];
    let matched = 0;
    for (const rec of records) {
      const recTitle = norm(rec.title);
      const target = docs.find((d) => {
        if (rec.doi && d.metadata?.doi && d.metadata.doi.toLowerCase() === rec.doi.toLowerCase()) return true;
        if (rec.arxivId && d.metadata?.arxivId && d.metadata.arxivId.toLowerCase() === rec.arxivId.toLowerCase()) return true;
        const dTitle = norm(d.title);
        if (recTitle && dTitle && (dTitle === recTitle || dTitle.includes(recTitle) || recTitle.includes(dTitle))) return true;
        return false;
      });
      if (!target) continue;
      matched++;
      const meta = citationToAcademicMetadata(rec);
      const mergedTags = [...new Set([...(target.tags ?? []), ...(rec.tags ?? [])])];
      this.store.updateDocumentMeta(target.docId, {
        title: rec.title || target.title,
        tags: mergedTags,
        metadata: meta,
      });
      updatedDocIds.push(target.docId);
    }

    return {
      parsed: records.length,
      matched,
      unmatched: Math.max(0, records.length - matched),
      updatedDocIds,
    };
  }

  /** Summarizes managed library path, document count, and real disk usage breakdown. */
  getStats(): LibraryStats {
    const docsList = this.store.listWorkspaceTree();
    let pdfBytes = 0;
    let dbBytes = safeFileSize(this.dbPath) + safeFileSize(`${this.dbPath}-wal`);
    let totalBytes = dbBytes;
    let artifactCount = 0;
    const docs: LibraryDocumentStats[] = [];

    for (const d of docsList) {
      const dirPath = this.docDir(d.docId);
      const pdf = safeFileSize(this.sourcePdfPath(d.docId));
      const babelDb = safeFileSize(join(dirPath, 'project.babel')) + safeFileSize(join(dirPath, 'project.babel-wal'));
      const arts = this.store.listArtifacts(d.docId).length;
      const folderBytes = dirSizeBytes(dirPath);
      pdfBytes += pdf;
      dbBytes += babelDb;
      artifactCount += arts;
      totalBytes += folderBytes;
      docs.push({
        docId: d.docId,
        dirPath,
        hasSourcePdf: pdf > 0,
        pdfBytes: pdf,
        dbBytes: babelDb,
        artifactCount: arts,
        totalBytes: folderBytes,
      });
    }

    return {
      rootDir: this.rootDir,
      documentCount: docsList.length,
      artifactCount,
      pdfBytes,
      dbBytes,
      totalBytes,
      docs,
    };
  }
}
