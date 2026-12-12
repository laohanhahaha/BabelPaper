/**
 * Multi-manager external literature importer for BabelPaper:
 * 1. BibTeX / RIS / EndNote XML import with optional local PDF attachment resolution
 *    (supports EndNote, Mendeley, JabRef, NoteExpress, Papers, ReadCube, Citavi, Zotero BBT).
 * 2. Local PDF folder scanner & batch importer (supports EndNote `.Data/PDF`, Calibre,
 *    Mendeley local directories, or user-organized paper folders) with subfolder-to-collection
 *    mapping and optional sibling `.bib`/`.ris`/`.xml` metadata enrichment.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pdfLoader } from '../pdf/source';
import { sha256 } from '../util';
import {
  citationToAcademicMetadata,
  generateCitationKey,
  parseCitationRecords,
  type CitationRecord,
} from './citationFormats';
import type { ManagedLibrary } from './ManagedLibrary';

export interface LocalFolderPdfItem {
  relPath: string;
  absPath: string;
  fileName: string;
  /** First-level subfolder relative to the scanned root (empty when directly inside root). */
  subfolder: string;
  sizeBytes: number;
}

export interface LocalFolderInspectResult {
  folderDir: string;
  pdfItems: LocalFolderPdfItem[];
  subfolders: Array<{ name: string; count: number }>;
  citationFiles: string[];
  truncated: boolean;
}

export interface LocalFolderImportSummary {
  imported: number;
  deduplicated: number;
  skipped: number;
  collectionsCreated: number;
  metadataEnriched: number;
  docIds: string[];
  errors: string[];
}

export interface CitationLibraryImportResult {
  parsed: number;
  matched: number;
  unmatched: number;
  importedPdfs: number;
  deduplicatedPdfs: number;
  missingAttachments: number;
  collectionsCreated: number;
  updatedDocIds: string[];
  importedDocIds: string[];
  errors: string[];
}

const IGNORED_DIRS = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '__macosx',
  '$recycle.bin',
  'system volume information',
]);

function walkDirectory(
  rootDir: string,
  options: { maxPdfs?: number; maxDepth?: number } = {},
): { pdfs: LocalFolderPdfItem[]; citationFiles: string[]; truncated: boolean } {
  const maxPdfs = Math.max(1, Math.min(options.maxPdfs ?? 500, 2000));
  const maxDepth = Math.max(1, Math.min(options.maxDepth ?? 6, 12));
  const pdfs: LocalFolderPdfItem[] = [];
  const citationFiles: string[] = [];
  let truncated = false;

  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
        visit(fullPath, depth + 1);
        if (truncated) return;
        continue;
      }
      if (!entry.isFile()) continue;

      const ext = extname(entry.name).toLowerCase();
      if (ext === '.pdf') {
        if (pdfs.length >= maxPdfs) {
          truncated = true;
          return;
        }
        let sizeBytes = 0;
        try {
          sizeBytes = statSync(fullPath).size;
        } catch {
          continue;
        }
        if (sizeBytes < 8) continue;
        const rel = relative(rootDir, fullPath);
        const parts = rel.split(sep);
        const subfolder = parts.length > 1 ? parts[0]! : '';
        pdfs.push({
          relPath: rel.split(sep).join('/'),
          absPath: fullPath,
          fileName: entry.name,
          subfolder,
          sizeBytes,
        });
      } else if (depth <= 2 && (ext === '.bib' || ext === '.ris' || ext === '.xml')) {
        citationFiles.push(fullPath);
      }
    }
  };

  visit(rootDir, 0);
  pdfs.sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh-CN'));
  return { pdfs, citationFiles, truncated };
}

/**
 * Recursively scans a local directory for PDF files (and optional sibling `.bib`/`.ris`/`.xml`
 * citation exports) in strict read-only mode.
 */
export function inspectLocalPdfFolder(
  folderDir: string,
  options: { maxPdfs?: number; maxDepth?: number } = {},
): LocalFolderInspectResult {
  const resolvedDir = resolve(folderDir);
  if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
    throw new Error(`目录不存在或无法读取：${resolvedDir}`);
  }
  const { pdfs, citationFiles, truncated } = walkDirectory(resolvedDir, options);
  const subCounts = new Map<string, number>();
  for (const item of pdfs) {
    if (!item.subfolder) continue;
    subCounts.set(item.subfolder, (subCounts.get(item.subfolder) ?? 0) + 1);
  }
  const subfolders = [...subCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

  return {
    folderDir: resolvedDir,
    pdfItems: pdfs,
    subfolders,
    citationFiles,
    truncated,
  };
}

/**
 * Imports selected PDFs from any local literature folder (EndNote `.Data/PDF`, Calibre,
 * Mendeley local folders, or self-organized directories) into the Managed Library.
 */
export async function importLocalPdfFolder(
  library: ManagedLibrary,
  input: {
    folderDir: string;
    relPaths?: string[];
    preserveSubfolders?: boolean;
    collectionName?: string;
    enrichFromSiblingCitations?: boolean;
    skipPdfProbe?: boolean;
  },
): Promise<LocalFolderImportSummary> {
  const inspected = inspectLocalPdfFolder(input.folderDir);
  const relSet = input.relPaths && input.relPaths.length > 0 ? new Set(input.relPaths) : null;
  const targets = relSet ? inspected.pdfItems.filter((it) => relSet.has(it.relPath)) : inspected.pdfItems;

  const existingCols = library.store.listCollections();
  const colByName = new Map(existingCols.map((c) => [c.name.toLowerCase(), c.id]));
  let collectionsCreated = 0;

  const ensureCollection = (name: string): string => {
    const clean = name.trim();
    const existing = colByName.get(clean.toLowerCase());
    if (existing) return existing;
    const created = library.store.upsertCollection({
      name: clean,
      description: '从外部本地文献目录导入',
    });
    colByName.set(clean.toLowerCase(), created.id);
    collectionsCreated++;
    return created.id;
  };

  const explicitColId = input.collectionName?.trim() ? ensureCollection(input.collectionName) : null;

  let imported = 0;
  let deduplicated = 0;
  let skipped = 0;
  const docIds: string[] = [];
  const errors: string[] = [];

  for (const item of targets) {
    try {
      const bytes = new Uint8Array(readFileSync(item.absPath));
      if (bytes.byteLength < 8) {
        skipped++;
        continue;
      }
      const docId = sha256(bytes).slice(0, 16);
      const alreadyExisted = library.ensureSourcePdf(docId, bytes);
      let pageCount = 0;
      if (!input.skipPdfProbe) {
        try {
          const opened = await pdfLoader.load(bytes, item.fileName);
          pageCount = opened.pages.length;
          await opened.close();
        } catch {
          // Keep pageCount = 0 if PDF probe fails; full open will hydrate later.
        }
      }

      const defaultTitle = item.fileName.replace(/\.pdf$/i, '').trim() || item.fileName;
      const existingDoc = library.store.getDocument(docId);
      library.store.upsertDocument({
        docId,
        fileName: item.fileName,
        title: existingDoc?.title || defaultTitle,
        source: 'upload',
        pageCount: pageCount || existingDoc?.pageCount || 0,
        sizeBytes: bytes.byteLength,
      });

      const colIds = new Set<string>(existingDoc?.collectionIds ?? []);
      if (explicitColId) colIds.add(explicitColId);
      if (input.preserveSubfolders !== false && item.subfolder) {
        colIds.add(ensureCollection(item.subfolder));
      }
      if (colIds.size > 0) {
        library.store.updateDocumentMeta(docId, {
          collectionIds: [...colIds],
        });
      }

      docIds.push(docId);
      if (alreadyExisted) deduplicated++;
      else imported++;
    } catch (err) {
      errors.push(`${item.fileName}: ${err instanceof Error ? err.message : String(err)}`);
      skipped++;
    }
  }

  let metadataEnriched = 0;
  if (input.enrichFromSiblingCitations !== false && inspected.citationFiles.length > 0 && docIds.length > 0) {
    for (const citPath of inspected.citationFiles.slice(0, 6)) {
      try {
        const raw = readFileSync(citPath, 'utf8');
        const ext = extname(citPath).toLowerCase();
        const fmt = ext === '.ris' ? 'ris' : ext === '.xml' ? 'xml' : 'bib';
        const res = await importCitationLibrary(library, {
          content: raw,
          format: fmt,
          importAttachedPdfs: false,
          skipPdfProbe: input.skipPdfProbe,
        });
        metadataEnriched += res.matched;
      } catch {
        // Ignore malformed sibling citation files.
      }
    }
  }

  return {
    imported,
    deduplicated,
    skipped,
    collectionsCreated,
    metadataEnriched,
    docIds,
    errors,
  };
}

function buildBasenameIndex(baseDir: string): Map<string, string> {
  const index = new Map<string, string>();
  if (!existsSync(baseDir)) return index;
  try {
    const { pdfs } = walkDirectory(baseDir, { maxPdfs: 2000, maxDepth: 8 });
    for (const p of pdfs) {
      const key = p.fileName.toLowerCase();
      if (!index.has(key)) index.set(key, p.absPath);
    }
  } catch {
    // Ignore indexing errors.
  }
  return index;
}

/**
 * Resolves a citation record attachment string (absolute path, `file:///...`,
 * EndNote `internal-pdf://...`, or relative path) to an existing local `.pdf` file.
 */
export function resolveCitationPdfPath(
  rawPath: string,
  pdfBaseDir?: string,
  basenameIndex?: Map<string, string>,
): string | null {
  let clean = rawPath.trim().replace(/^["']|["']$/g, '');
  if (!clean) return null;

  // 1. Standard file:// URI
  if (/^file:/i.test(clean)) {
    try {
      const converted = fileURLToPath(clean);
      if (existsSync(converted) && converted.toLowerCase().endsWith('.pdf')) return converted;
    } catch {
      const stripped = decodeURIComponent(clean.replace(/^file:\/{2,3}/i, ''));
      if (existsSync(stripped) && stripped.toLowerCase().endsWith('.pdf')) return stripped;
    }
  }

  // 2. EndNote internal-pdf://sub/file.pdf
  if (/^internal-pdf:\/\//i.test(clean)) {
    const rel = decodeURIComponent(clean.replace(/^internal-pdf:\/\//i, '')).replace(/^\/+/, '');
    if (pdfBaseDir) {
      const direct = resolve(pdfBaseDir, rel);
      if (existsSync(direct) && direct.toLowerCase().endsWith('.pdf')) return direct;
      const inPdfSub = resolve(pdfBaseDir, 'PDF', rel);
      if (existsSync(inPdfSub) && inPdfSub.toLowerCase().endsWith('.pdf')) return inPdfSub;
      const baseName = basename(rel).toLowerCase();
      const byName = basenameIndex?.get(baseName);
      if (byName && existsSync(byName)) return byName;
    }
    return null;
  }

  // 3. Direct absolute path (also handles JabRef missing leading slash or escaped backslashes)
  if (isAbsolute(clean) && existsSync(clean) && clean.toLowerCase().endsWith('.pdf')) {
    return clean;
  }

  // 4. Relative path against optional pdfBaseDir
  if (pdfBaseDir) {
    const candidate = resolve(pdfBaseDir, clean);
    if (existsSync(candidate) && candidate.toLowerCase().endsWith('.pdf')) return candidate;
    const inPdfSub = resolve(pdfBaseDir, 'PDF', clean);
    if (existsSync(inPdfSub) && inPdfSub.toLowerCase().endsWith('.pdf')) return inPdfSub;
    const baseName = basename(clean).toLowerCase();
    const byName = basenameIndex?.get(baseName);
    if (byName && existsSync(byName)) return byName;
  }

  return null;
}

function findMatchingDoc(
  docs: ReturnType<ManagedLibrary['store']['listWorkspaceTree']>,
  rec: CitationRecord,
) {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
      .trim();
  const recTitle = norm(rec.title);
  const attachBases = new Set(
    (rec.attachmentPaths ?? []).map((p) => basename(p.replace(/^internal-pdf:\/\//i, '')).toLowerCase()),
  );
  return docs.find((d) => {
    if (rec.doi && d.metadata?.doi && d.metadata.doi.toLowerCase() === rec.doi.toLowerCase()) return true;
    if (rec.arxivId && d.metadata?.arxivId && d.metadata.arxivId.toLowerCase() === rec.arxivId.toLowerCase()) return true;
    if (attachBases.size > 0 && attachBases.has(d.fileName.toLowerCase())) return true;
    const docTitle = norm(d.title);
    const docFile = norm(d.fileName.replace(/\.pdf$/i, ''));
    if (recTitle.length >= 10 && (docTitle === recTitle || docTitle.includes(recTitle) || recTitle.includes(docTitle))) {
      return true;
    }
    if (recTitle.length >= 10 && docFile.length >= 10 && (docFile.includes(recTitle) || recTitle.includes(docFile))) {
      return true;
    }
    return false;
  });
}

/**
 * Imports a BibTeX (`.bib`), RIS (`.ris`), or EndNote XML (`.xml`) library export.
 *
 * - When `importAttachedPdfs` is enabled (default `true`), resolves local PDF paths
 *   referenced by BibTeX `file`/`localfile`, RIS `L1/L2`, or EndNote XML `<pdf-urls>`
 *   (optionally assisted by `pdfBaseDir`, e.g., EndNote `*.Data/PDF` or JabRef PDF root)
 *   and imports those PDFs with full metadata, tags, and SHA-256 deduplication.
 * - Also enriches existing documents in the library that match by DOI, arXiv ID,
 *   filename, or title.
 */
export async function importCitationLibrary(
  library: ManagedLibrary,
  input: {
    content: string;
    format?: 'bib' | 'ris' | 'xml';
    pdfBaseDir?: string;
    importAttachedPdfs?: boolean;
    collectionName?: string;
    skipPdfProbe?: boolean;
  },
): Promise<CitationLibraryImportResult> {
  const records = parseCitationRecords(input.content, input.format);
  const importPdfs = input.importAttachedPdfs !== false;
  const pdfBaseDir = input.pdfBaseDir?.trim() ? resolve(input.pdfBaseDir.trim()) : undefined;
  const basenameIndex = importPdfs && pdfBaseDir ? buildBasenameIndex(pdfBaseDir) : undefined;

  let explicitColId: string | null = null;
  let collectionsCreated = 0;
  if (input.collectionName?.trim()) {
    const clean = input.collectionName.trim();
    const existing = library.store
      .listCollections()
      .find((c) => c.name.toLowerCase() === clean.toLowerCase());
    if (existing) {
      explicitColId = existing.id;
    } else {
      const created = library.store.upsertCollection({
        name: clean,
        description: '从外部文献库文件导入',
      });
      explicitColId = created.id;
      collectionsCreated++;
    }
  }

  let matched = 0;
  let importedPdfs = 0;
  let deduplicatedPdfs = 0;
  let missingAttachments = 0;
  const updatedDocIds: string[] = [];
  const importedDocIds: string[] = [];
  const errors: string[] = [];

  for (const rec of records) {
    let handledByPdfImport = false;

    if (importPdfs && rec.attachmentPaths && rec.attachmentPaths.length > 0) {
      let resolvedPdf: string | null = null;
      for (const rawPath of rec.attachmentPaths) {
        resolvedPdf = resolveCitationPdfPath(rawPath, pdfBaseDir, basenameIndex);
        if (resolvedPdf) break;
      }

      if (resolvedPdf) {
        try {
          const bytes = new Uint8Array(readFileSync(resolvedPdf));
          if (bytes.byteLength >= 8) {
            const docId = sha256(bytes).slice(0, 16);
            const fileName = basename(resolvedPdf);
            const alreadyExisted = library.ensureSourcePdf(docId, bytes);
            let pageCount = 0;
            if (!input.skipPdfProbe) {
              try {
                const opened = await pdfLoader.load(bytes, fileName);
                pageCount = opened.pages.length;
                await opened.close();
              } catch {
                // Keep pageCount = 0; hydrated on open.
              }
            }
            const existingDoc = library.store.getDocument(docId);
            library.store.upsertDocument({
              docId,
              fileName,
              title: rec.title,
              source: 'upload',
              pageCount: pageCount || existingDoc?.pageCount || 0,
              sizeBytes: bytes.byteLength,
            });
            const meta = citationToAcademicMetadata(rec);
            if (!meta.citationKey) {
              meta.citationKey = generateCitationKey({
                authors: rec.authors,
                year: rec.year,
                title: rec.title,
                fallbackId: docId,
              });
            }
            const mergedTags = [...new Set([...(existingDoc?.tags ?? []), ...(rec.tags ?? [])])];
            const mergedColIds = explicitColId
              ? [...new Set([...(existingDoc?.collectionIds ?? []), explicitColId])]
              : existingDoc?.collectionIds;

            library.store.updateDocumentMeta(docId, {
              title: rec.title,
              tags: mergedTags,
              metadata: { ...(existingDoc?.metadata ?? {}), ...meta },
              ...(mergedColIds ? { collectionIds: mergedColIds } : {}),
            });

            importedDocIds.push(docId);
            if (alreadyExisted) deduplicatedPdfs++;
            else importedPdfs++;
            matched++;
            handledByPdfImport = true;
          }
        } catch (err) {
          errors.push(`${rec.title}: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        missingAttachments++;
      }
    }

    if (handledByPdfImport) continue;

    // Fallback: match & enrich an already-imported document in the library.
    const docs = library.store.listWorkspaceTree();
    const target = findMatchingDoc(docs, rec);
    if (!target) continue;

    const mergedMeta = {
      ...(target.metadata ?? {}),
      ...citationToAcademicMetadata(rec),
    };
    const mergedTags = [...new Set([...(target.tags ?? []), ...(rec.tags ?? [])])];
    const mergedColIds = explicitColId
      ? [...new Set([...(target.collectionIds ?? []), explicitColId])]
      : undefined;

    library.store.updateDocumentMeta(target.docId, {
      title: rec.title || target.title,
      tags: mergedTags,
      metadata: mergedMeta,
      ...(mergedColIds ? { collectionIds: mergedColIds } : {}),
    });
    matched++;
    updatedDocIds.push(target.docId);
  }

  return {
    parsed: records.length,
    matched,
    unmatched: Math.max(0, records.length - matched),
    importedPdfs,
    deduplicatedPdfs,
    missingAttachments,
    collectionsCreated,
    updatedDocIds,
    importedDocIds,
    errors,
  };
}
