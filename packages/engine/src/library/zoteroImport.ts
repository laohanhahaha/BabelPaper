/**
 * Lock-safe, strictly read-only local Zotero library inspector & PDF importer.
 *
 * Copies `<zoteroDir>/zotero.sqlite` (and optional `-wal`/`-shm` sidecars) to
 * an OS temporary snapshot before opening with Node 24's built-in `node:sqlite`
 * in `readOnly` mode so:
 * 1. Live Zotero desktop instances are NEVER locked or modified.
 * 2. Zero external SQLite binaries or Zotero plugins are required.
 */

import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AcademicMetadata } from '../agent/types';
import { pdfLoader } from '../pdf/source';
import { sha256 } from '../util';
import { generateCitationKey } from './citationFormats';
import type { ManagedLibrary } from './ManagedLibrary';

type Row = Record<string, unknown>;

export interface ZoteroCollectionInfo {
  key: string;
  name: string;
  parentKey: string | null;
  itemCount: number;
}

export interface ZoteroPdfItem {
  itemKey: string;
  attachmentKey: string;
  title: string;
  authors: string[];
  year?: number;
  venue?: string;
  doi?: string;
  abstract?: string;
  url?: string;
  tags: string[];
  collectionKeys: string[];
  pdfPath: string;
  fileName: string;
  sizeBytes: number;
}

export interface ZoteroInspectResult {
  zoteroDir: string;
  totalItems: number;
  pdfItems: ZoteroPdfItem[];
  collections: ZoteroCollectionInfo[];
}

export interface ZoteroImportSummary {
  imported: number;
  deduplicated: number;
  skipped: number;
  collectionsCreated: number;
  docIds: string[];
  errors: string[];
}

/** Detects standard local Zotero data directories that contain `zotero.sqlite`. */
export function detectDefaultZoteroDirs(): string[] {
  const home = homedir();
  const candidates = [
    join(home, 'Zotero'),
    join(home, 'Documents', 'Zotero'),
  ];
  const seen = new Set<string>();
  const found: string[] = [];
  for (const dir of candidates) {
    const abs = resolve(dir);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (existsSync(join(abs, 'zotero.sqlite'))) found.push(abs);
  }
  return found;
}

function resolveAttachmentPdfPath(zoteroDir: string, attachmentKey: string, rawPath: string | null): string | null {
  const storageDir = join(zoteroDir, 'storage', attachmentKey);
  if (rawPath) {
    if (rawPath.startsWith('storage:')) {
      const rel = rawPath.slice('storage:'.length).trim();
      const candidate = join(storageDir, rel);
      if (existsSync(candidate) && candidate.toLowerCase().endsWith('.pdf')) return candidate;
    } else if (isAbsolute(rawPath) && existsSync(rawPath) && rawPath.toLowerCase().endsWith('.pdf')) {
      return rawPath;
    }
  }
  if (existsSync(storageDir)) {
    try {
      const files = readdirSync(storageDir);
      const pdf = files.find((f) => f.toLowerCase().endsWith('.pdf'));
      if (pdf) return join(storageDir, pdf);
    } catch {
      // Ignore unreadable storage subdir.
    }
  }
  return null;
}

function openZoteroSnapshot(zoteroDir: string): { db: DatabaseSync; cleanup: () => void } {
  const resolvedDir = resolve(zoteroDir);
  const srcDb = join(resolvedDir, 'zotero.sqlite');
  if (!existsSync(srcDb)) {
    throw new Error(`未在目录中找到 zotero.sqlite：${resolvedDir}`);
  }
  const snapDir = mkdtempSync(join(tmpdir(), 'bp-zotero-snap-'));
  const snapDb = join(snapDir, 'zotero.sqlite');
  copyFileSync(srcDb, snapDb);
  for (const sidecar of ['-wal', '-shm']) {
    const srcSide = `${srcDb}${sidecar}`;
    if (existsSync(srcSide)) {
      try {
        copyFileSync(srcSide, `${snapDb}${sidecar}`);
      } catch {
        // Ignore transient WAL copy race; base sqlite snapshot still opens cleanly.
      }
    }
  }
  const db = new DatabaseSync(snapDb, { readOnly: true });
  return {
    db,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // Ignore double close.
      }
      try {
        rmSync(snapDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
      } catch {
        // Ignore Windows temp handle lag.
      }
    },
  };
}

/**
 * Inspects a local Zotero data directory in strictly read-only mode, returning
 * all collections and all literature items that have a readable local PDF file.
 */
export function inspectZoteroLibrary(zoteroDir: string): ZoteroInspectResult {
  const resolvedDir = resolve(zoteroDir);
  const { db, cleanup } = openZoteroSnapshot(resolvedDir);
  try {
    // 1. Deleted item IDs (if deletedItems table exists in this Zotero version)
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Row[]).map((r) => String(r.name)),
    );
    const deletedIds = new Set<number>();
    if (tables.has('deletedItems')) {
      for (const r of db.prepare('SELECT itemID FROM deletedItems').all() as Row[]) {
        deletedIds.add(Number(r.itemID));
      }
    }

    // 2. Collections
    const collectionById = new Map<number, { key: string; name: string; parentId: number | null }>();
    if (tables.has('collections')) {
      for (const r of db.prepare('SELECT collectionID, collectionName, parentCollectionID, key FROM collections').all() as Row[]) {
        collectionById.set(Number(r.collectionID), {
          key: String(r.key),
          name: String(r.collectionName),
          parentId: r.parentCollectionID !== null && r.parentCollectionID !== undefined ? Number(r.parentCollectionID) : null,
        });
      }
    }

    // 3. Collection membership (itemID -> collection keys)
    const itemCollections = new Map<number, string[]>();
    if (tables.has('collectionItems')) {
      for (const r of db.prepare('SELECT collectionID, itemID FROM collectionItems').all() as Row[]) {
        const col = collectionById.get(Number(r.collectionID));
        if (!col) continue;
        const itemId = Number(r.itemID);
        const list = itemCollections.get(itemId) ?? [];
        list.push(col.key);
        itemCollections.set(itemId, list);
      }
    }

    // 4. Tags (itemID -> tag names)
    const itemTags = new Map<number, string[]>();
    if (tables.has('itemTags') && tables.has('tags')) {
      const rows = db
        .prepare('SELECT it.itemID, t.name FROM itemTags it JOIN tags t ON t.tagID = it.tagID')
        .all() as Row[];
      for (const r of rows) {
        const itemId = Number(r.itemID);
        const name = String(r.name ?? '').trim();
        if (!name) continue;
        const list = itemTags.get(itemId) ?? [];
        if (!list.includes(name)) list.push(name);
        itemTags.set(itemId, list);
      }
    }

    // 5. Creators (itemID -> ordered author strings)
    const itemAuthors = new Map<number, string[]>();
    if (tables.has('itemCreators') && tables.has('creators')) {
      const rows = db
        .prepare(
          `SELECT ic.itemID, c.firstName, c.lastName
           FROM itemCreators ic
           JOIN creators c ON c.creatorID = ic.creatorID
           ORDER BY ic.itemID, ic.orderIndex ASC`,
        )
        .all() as Row[];
      for (const r of rows) {
        const itemId = Number(r.itemID);
        const first = String(r.firstName ?? '').trim();
        const last = String(r.lastName ?? '').trim();
        const full = [first, last].filter(Boolean).join(' ');
        if (!full) continue;
        const list = itemAuthors.get(itemId) ?? [];
        list.push(full);
        itemAuthors.set(itemId, list);
      }
    }

    // 6. Item metadata fields (title, date, DOI, publicationTitle/proceedingsTitle, abstractNote, url)
    const itemFields = new Map<number, Record<string, string>>();
    if (tables.has('itemData') && tables.has('itemDataValues') && tables.has('fields')) {
      const rows = db
        .prepare(
          `SELECT d.itemID, f.fieldName, v.value
           FROM itemData d
           JOIN fields f ON f.fieldID = d.fieldID
           JOIN itemDataValues v ON v.valueID = d.valueID
           WHERE f.fieldName IN ('title', 'date', 'DOI', 'publicationTitle', 'proceedingsTitle', 'conferenceName', 'bookTitle', 'abstractNote', 'url')`,
        )
        .all() as Row[];
      for (const r of rows) {
        const itemId = Number(r.itemID);
        const map = itemFields.get(itemId) ?? {};
        map[String(r.fieldName)] = String(r.value ?? '');
        itemFields.set(itemId, map);
      }
    }

    // 7. PDF attachments (linked to parent bibliographic item OR standalone PDF attachments)
    const itemKeyById = new Map<number, string>();
    for (const r of db.prepare('SELECT itemID, key FROM items').all() as Row[]) {
      itemKeyById.set(Number(r.itemID), String(r.key));
    }

    const pdfItems: ZoteroPdfItem[] = [];
    const collectionPdfCount = new Map<string, number>();

    if (tables.has('itemAttachments')) {
      const attRows = db
        .prepare(
          `SELECT a.itemID AS attID, a.parentItemID, a.contentType, a.path
           FROM itemAttachments a
           WHERE LOWER(COALESCE(a.contentType, '')) = 'application/pdf' OR LOWER(COALESCE(a.path, '')) LIKE '%.pdf'`,
        )
        .all() as Row[];

      const seenPdfPaths = new Set<string>();
      for (const r of attRows) {
        const attId = Number(r.attID);
        const parentId = r.parentItemID !== null && r.parentItemID !== undefined ? Number(r.parentItemID) : null;
        if (deletedIds.has(attId) || (parentId !== null && deletedIds.has(parentId))) continue;
        const attKey = itemKeyById.get(attId);
        if (!attKey) continue;
        const pdfPath = resolveAttachmentPdfPath(resolvedDir, attKey, r.path ? String(r.path) : null);
        if (!pdfPath) continue;
        const normPath = process.platform === 'win32' ? pdfPath.toLowerCase() : pdfPath;
        if (seenPdfPaths.has(normPath)) continue;
        seenPdfPaths.add(normPath);

        const metaId = parentId ?? attId;
        const itemKey = itemKeyById.get(metaId) ?? attKey;
        const fields = itemFields.get(metaId) ?? {};
        const fileName = basename(pdfPath);
        const title = fields.title?.trim() || fileName.replace(/\.pdf$/i, '');
        const yearMatch = /\b(19|20)\d{2}\b/.exec(fields.date ?? '');
        const year = yearMatch ? Number(yearMatch[0]) : undefined;
        const venue =
          fields.publicationTitle ||
          fields.proceedingsTitle ||
          fields.conferenceName ||
          fields.bookTitle ||
          undefined;
        const doi = fields.DOI?.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim() || undefined;
        const collectionKeys = itemCollections.get(metaId) ?? itemCollections.get(attId) ?? [];
        for (const ck of collectionKeys) {
          collectionPdfCount.set(ck, (collectionPdfCount.get(ck) ?? 0) + 1);
        }

        let sizeBytes = 0;
        try {
          sizeBytes = statSync(pdfPath).size;
        } catch {
          continue;
        }

        pdfItems.push({
          itemKey,
          attachmentKey: attKey,
          title,
          authors: itemAuthors.get(metaId) ?? [],
          ...(year ? { year } : {}),
          ...(venue ? { venue } : {}),
          ...(doi ? { doi } : {}),
          ...(fields.abstractNote?.trim() ? { abstract: fields.abstractNote.trim().slice(0, 1200) } : {}),
          ...(fields.url?.trim() ? { url: fields.url.trim() } : {}),
          tags: itemTags.get(metaId) ?? [],
          collectionKeys,
          pdfPath,
          fileName,
          sizeBytes,
        });
      }
    }

    const collections: ZoteroCollectionInfo[] = [...collectionById.values()]
      .map((c) => ({
        key: c.key,
        name: c.name,
        parentKey: c.parentId !== null ? (collectionById.get(c.parentId)?.key ?? null) : null,
        itemCount: collectionPdfCount.get(c.key) ?? 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    pdfItems.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title));
    return {
      zoteroDir: resolvedDir,
      totalItems: itemKeyById.size,
      pdfItems,
      collections,
    };
  } finally {
    cleanup();
  }
}

/**
 * Imports selected (or all) local PDF items from a Zotero directory into BabelPaper's
 * Managed Library with SHA-256 deduplication, academic metadata, tags, and collections.
 */
export async function importFromZotero(
  library: ManagedLibrary,
  zoteroDir: string,
  options: {
    itemKeys?: readonly string[];
    collectionKey?: string;
    preserveCollections?: boolean;
    /** Skip reading PDF page counts (e.g. unit tests with synthetic tiny PDFs). */
    skipPdfProbe?: boolean;
  } = {},
): Promise<ZoteroImportSummary> {
  const inspected = inspectZoteroLibrary(zoteroDir);
  const keyFilter = options.itemKeys && options.itemKeys.length > 0 ? new Set(options.itemKeys) : null;
  const targetItems = inspected.pdfItems.filter((item) => {
    if (keyFilter && !keyFilter.has(item.itemKey)) return false;
    if (options.collectionKey && !item.collectionKeys.includes(options.collectionKey)) return false;
    return true;
  });

  const colKeyToLocalId = new Map<string, string>();
  let collectionsCreated = 0;
  if (options.preserveCollections !== false) {
    const existingCols = library.store.listCollections();
    const byName = new Map(existingCols.map((c) => [c.name.toLowerCase(), c.id]));
    const neededKeys = new Set(targetItems.flatMap((it) => it.collectionKeys));
    for (const zc of inspected.collections) {
      if (!neededKeys.has(zc.key)) continue;
      const existingId = byName.get(zc.name.toLowerCase());
      if (existingId) {
        colKeyToLocalId.set(zc.key, existingId);
      } else {
        const created = library.store.upsertCollection({
          name: zc.name,
          description: '从本机 Zotero 导入',
        });
        colKeyToLocalId.set(zc.key, created.id);
        byName.set(zc.name.toLowerCase(), created.id);
        collectionsCreated++;
      }
    }
  }

  let imported = 0;
  let deduplicated = 0;
  let skipped = 0;
  const docIds: string[] = [];
  const errors: string[] = [];

  for (const item of targetItems) {
    try {
      const bytes = new Uint8Array(readFileSync(item.pdfPath));
      if (bytes.byteLength < 8) {
        skipped++;
        continue;
      }
      const docId = sha256(bytes).slice(0, 16);
      const alreadyExisted = library.ensureSourcePdf(docId, bytes);
      let pageCount = 0;
      if (!options.skipPdfProbe) {
        try {
          const opened = await pdfLoader.load(bytes, item.fileName);
          pageCount = opened.pages.length;
          await opened.close();
        } catch {
          // Keep pageCount = 0 if PDF probe fails; full open will hydrate later.
        }
      }

      library.store.upsertDocument({
        docId,
        fileName: item.fileName,
        title: item.title,
        source: 'upload',
        pageCount,
        sizeBytes: bytes.byteLength,
      });

      const metadata: AcademicMetadata = {
        ...(item.authors.length > 0 ? { authors: item.authors } : {}),
        ...(item.year ? { year: item.year } : {}),
        ...(item.venue ? { venue: item.venue } : {}),
        ...(item.doi ? { doi: item.doi } : {}),
        ...(item.abstract ? { abstract: item.abstract } : {}),
        ...(item.url ? { url: item.url } : {}),
        citationKey: generateCitationKey({ authors: item.authors, year: item.year, title: item.title, fallbackId: docId }),
        zoteroKey: item.itemKey,
      };
      const localColIds = item.collectionKeys
        .map((ck) => colKeyToLocalId.get(ck))
        .filter((id): id is string => Boolean(id));

      const existingDoc = library.store.getDocument(docId);
      const mergedTags = [...new Set([...(existingDoc?.tags ?? []), ...item.tags])];
      const mergedColIds = [...new Set([...(existingDoc?.collectionIds ?? []), ...localColIds])];

      library.store.updateDocumentMeta(docId, {
        title: item.title,
        tags: mergedTags,
        metadata,
        collectionIds: mergedColIds,
      });

      docIds.push(docId);
      if (alreadyExisted) deduplicated++;
      else imported++;
    } catch (err) {
      errors.push(`${item.title}: ${err instanceof Error ? err.message : String(err)}`);
      skipped++;
    }
  }

  return { imported, deduplicated, skipped, collectionsCreated, docIds, errors };
}
