/**
 * Access to the Electron preload API, with a browser fallback so the UI can
 * also run in a plain browser (vite dev server) for quick iteration.
 */

import {
  DEFAULT_SETTINGS,
  type ApiKeyStatus,
  type AppSettings,
  type BabelApi,
  type EngineApiInfo,
  type OpenedFile,
  type ProviderId,
} from '../../shared/ipc';
import type { GlobalGlossaryEntry } from '@babelpaper/core';
import type {
  AcademicMetadata,
  AgentAttachment,
  CitationLibraryImportResult,
  LibrarySearchResult,
  LibraryStats,
  LocalFolderImportSummary,
  LocalFolderInspectResult,
  MemoryLayer,
  MemoryRecord,
  PresentationTheme,
  ResearchWorkspace,
  SaveCustomSkillInput,
  SkillDefinition,
  UpsertMemoryInput,
  VectorIndexStatus,
  WorkspaceCollection,
  WorkspaceDocument,
  ZoteroImportSummary,
  ZoteroInspectResult,
} from '@babelpaper/engine';

/** True when running inside the local Vite web dev server (`pnpm web`) without Electron. */
export const isWebDevServer =
  typeof window !== 'undefined' && !window.babel && import.meta.env.VITE_WEB_MODE === '1';

/** True whenever the local Node/SQLite Engine API is available (both Electron desktop and `pnpm web`). */
export const hasEngineApi =
  isWebDevServer || (typeof window !== 'undefined' && typeof window.babel?.getEngineApi === 'function');

let cachedEngineApi: EngineApiInfo | null = null;
let engineApiPromise: Promise<EngineApiInfo | null> | null = null;
let restartBound = false;

/** Clears cached engine API endpoint info (e.g. immediately after relocating library & restarting engine). */
export function resetEngineApiCache(): void {
  cachedEngineApi = null;
  engineApiPromise = null;
}

/** Initializes the localhost-only token-authenticated Engine API endpoint in Electron desktop mode. */
export async function initEngineApi(): Promise<EngineApiInfo | null> {
  if (isWebDevServer) return null;
  if (typeof window === 'undefined' || !window.babel?.getEngineApi) return null;
  if (!restartBound && window.babel.onEngineRestart) {
    restartBound = true;
    window.babel.onEngineRestart(() => {
      cachedEngineApi = null;
      engineApiPromise = null;
      void initEngineApi();
    });
  }
  if (cachedEngineApi) return cachedEngineApi;
  engineApiPromise ??= window.babel
    .getEngineApi()
    .then((info) => {
      cachedEngineApi = info;
      if (!info) engineApiPromise = null;
      return info;
    })
    .catch(() => {
      engineApiPromise = null;
      return null;
    });
  return engineApiPromise;
}

/** Resolves an Engine API URL (with `?token=...` when used by `<img src>`, `<a href>`, or pdf.js Range requests). */
export function engineApiUrl(path: string, includeTokenInQuery = false): string {
  if (isWebDevServer || !cachedEngineApi) return path;
  const full = `${cachedEngineApi.baseUrl}${path}`;
  if (!includeTokenInQuery) return full;
  const sep = full.includes('?') ? '&' : '?';
  return `${full}${sep}token=${encodeURIComponent(cachedEngineApi.token)}`;
}

/** Authenticated fetch against the local Engine API (works identically in Electron desktop and `pnpm web`). */
export async function engineApiFetch(path: string, init?: RequestInit): Promise<Response> {
  if (isWebDevServer) return fetch(path, init);
  const info = cachedEngineApi ?? (await initEngineApi());
  if (!info) throw new Error('本地文档引擎 API 尚未就绪');
  const headers = new Headers(init?.headers);
  headers.set('X-Babel-Token', info.token);
  return fetch(`${info.baseUrl}${path}`, { ...init, headers });
}

export interface WebPaperEntry {
  name: string;
  size: number;
  source?: 'upload' | 'sample';
}

export type WebSearchMode = 'auto' | 'exact' | 'symbol';

export interface WebSearchMatch {
  pageIndex: number;
  heading?: string;
  snippet: string;
  matchCount: number;
  score?: number;
}

export interface WebSearchResult {
  query: string;
  mode?: WebSearchMode;
  scannedPages: number;
  totalPages: number;
  truncated: boolean;
  ftsIndexed?: number;
  usedVector?: boolean;
  matches: WebSearchMatch[];
}

export interface WebDocStats {
  pageCount: number;
  analyzedPages: number;
  indexedPages: number;
  cachedTextPages: number;
  translatableBlocks: number;
  translatedBlocks: number;
  translatingBlocks: number;
  queuedJobs: number;
  paused: boolean;
}

export async function listWebPapers(): Promise<WebPaperEntry[]> {
  if (!isWebDevServer) return [];
  const res = await fetch('/api/web/papers');
  if (!res.ok) return [];
  const payload = (await res.json()) as { papers?: WebPaperEntry[] };
  return payload.papers ?? [];
}

export async function uploadWebPaper(name: string, data: Uint8Array): Promise<void> {
  if (!isWebDevServer) return;
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  await fetch(`/api/web/papers/upload?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf' },
    body: copy.buffer,
  }).catch(() => undefined);
}

/** Imports a PDF directly into the local Managed Library without opening it as the active tab. */
export async function importManagedPdf(
  name: string,
  data: Uint8Array,
): Promise<{ docId: string; title: string; pageCount: number; deduplicated: boolean } | null> {
  if (!hasEngineApi || data.byteLength === 0) return null;
  if (!isWebDevServer) await initEngineApi();
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const res = await engineApiFetch(`/api/web/library/import?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf' },
    body: copy.buffer,
  });
  if (!res.ok) return null;
  return (await res.json()) as { docId: string; title: string; pageCount: number; deduplicated: boolean };
}

export async function fetchWebPaper(name: string): Promise<OpenedFile> {
  const url = `/api/web/papers/${encodeURIComponent(name)}`;
  if (isWebDevServer) {
    // Stream via HTTP 206 Range requests in pdf.js & open directly from disk in the Node engine (zero full-PDF RAM copy).
    const head = await fetch(url, { method: 'HEAD' });
    if (!head.ok) throw new Error(`无法加载文档：${name}`);
    return { path: name, name, data: new Uint8Array(0), url };
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`无法加载文档：${name}`);
  const buffer = await res.arrayBuffer();
  return { path: name, name, data: new Uint8Array(buffer) };
}

/** Opens a managed document using HTTP 206 byte-range streaming for pdf.js and zero-upload disk open in Node. */
export async function fetchManagedDocPdf(docId: string, fileName: string): Promise<OpenedFile> {
  if (hasEngineApi) {
    if (!isWebDevServer) await initEngineApi();
    const apiPath = `/api/web/workspace/${encodeURIComponent(docId)}/pdf`;
    const head = await engineApiFetch(apiPath, { method: 'HEAD' });
    if (head.ok) {
      return {
        path: fileName,
        name: fileName,
        data: new Uint8Array(0),
        url: engineApiUrl(apiPath, true),
        managedDocId: docId,
      };
    }
  }
  return fetchWebPaper(fileName);
}

export async function fetchDocStats(docId: string): Promise<WebDocStats | null> {
  if (!hasEngineApi) return null;
  const res = await engineApiFetch(`/api/web/doc/${encodeURIComponent(docId)}/stats`);
  if (!res.ok) return null;
  return (await res.json()) as WebDocStats;
}

export async function fetchLibraryStats(): Promise<LibraryStats | null> {
  if (!hasEngineApi) return null;
  const res = await engineApiFetch('/api/web/library/stats');
  if (!res.ok) return null;
  return (await res.json()) as LibraryStats;
}

export function exportManagedDocUrl(docId: string): string {
  return engineApiUrl(`/api/web/workspace/${encodeURIComponent(docId)}/export`, true);
}

/** Downloads a copy of the original PDF with BabelPaper highlights & notes written as standard ISO PDF annotations. */
export function exportAnnotatedPdfUrl(docId: string): string {
  return engineApiUrl(`/api/web/workspace/${encodeURIComponent(docId)}/annotated-pdf`, true);
}

/** Exports translated or bilingual PDF via Electron native `printToPDF` (or opens printable view in browser dev mode). */
export async function exportDocumentPdf(
  input: import('../../shared/ipc').PdfExportRequest,
): Promise<import('../../shared/ipc').PdfExportResult> {
  if (babel.exportTranslatedPdf) {
    return babel.exportTranslatedPdf(input);
  }
  const qs = new URLSearchParams({
    mode: input.mode,
    onlyTranslated: input.onlyTranslated === false ? '0' : '1',
    autoprint: '1',
  });
  if (input.pages && input.pages.length > 0) qs.set('pages', input.pages.join(','));
  const url = engineApiUrl(`/api/web/workspace/${encodeURIComponent(input.docId)}/print-html?${qs.toString()}`, true);
  window.open(url, '_blank', 'noopener,noreferrer');
  return { saved: true };
}

export function attachmentFileUrl(attachmentId: string): string {
  return engineApiUrl(`/api/web/agent/attachments/${encodeURIComponent(attachmentId)}/file`, true);
}

/** High-DPI cropped PNG preview of a specific PDF page / normalized region `[x0, y0, x1, y1]`. */
export function docFigureCropUrl(
  docId: string,
  pageIndex: number,
  region?: [number, number, number, number],
): string {
  const params = new URLSearchParams({ page: String(pageIndex) });
  if (region) params.set('region', region.map((n) => Number(n).toFixed(4)).join(','));
  return engineApiUrl(`/api/web/doc/${encodeURIComponent(docId)}/crop?${params.toString()}`, true);
}

/** Downloads a real 16:9 `.pptx` presentation (from a `presentation` or `walkthrough` artifact). */
export function artifactPptxDownloadUrl(artifactId: string, theme?: PresentationTheme): string {
  const qs = theme ? `?theme=${encodeURIComponent(theme)}` : '';
  return engineApiUrl(`/api/web/agent/artifacts/${encodeURIComponent(artifactId)}/pptx${qs}`, true);
}

export interface AgentBehaviorStat {
  metricKey: string;
  count: number;
  lastValue: string | null;
  updatedAt: string;
}

export async function listAgentMemories(params: {
  docId?: string;
  layer?: MemoryLayer;
  q?: string;
  includeGlobal?: boolean;
} = {}): Promise<{ memories: MemoryRecord[]; behaviorStats: AgentBehaviorStat[] }> {
  if (!hasEngineApi) return { memories: [], behaviorStats: [] };
  const qs = new URLSearchParams();
  if (params.docId) qs.set('docId', params.docId);
  if (params.layer) qs.set('layer', params.layer);
  if (params.q?.trim()) qs.set('q', params.q.trim());
  if (params.includeGlobal === false) qs.set('includeGlobal', '0');
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await engineApiFetch(`/api/web/agent/memories${suffix}`);
  if (!res.ok) return { memories: [], behaviorStats: [] };
  const data = (await res.json()) as { memories?: MemoryRecord[]; behaviorStats?: AgentBehaviorStat[] };
  return { memories: data.memories ?? [], behaviorStats: data.behaviorStats ?? [] };
}

export async function saveAgentMemory(input: UpsertMemoryInput): Promise<MemoryRecord> {
  const res = await engineApiFetch('/api/web/agent/memories', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error((await res.text().catch(() => '')) || `保存记忆失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { memory: MemoryRecord };
  return data.memory;
}

export async function updateAgentMemory(
  id: string,
  patch: { content?: string; category?: string; tags?: string[]; pinned?: boolean; confidence?: number },
): Promise<MemoryRecord> {
  const res = await engineApiFetch(`/api/web/agent/memories/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`更新记忆失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { memory: MemoryRecord };
  return data.memory;
}

export async function deleteAgentMemory(id: string): Promise<void> {
  if (!hasEngineApi) return;
  await engineApiFetch(`/api/web/agent/memories/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
}

// -------------------------------------------------------- global glossary

export async function listGlobalGlossary(params: {
  q?: string;
  domain?: string;
  targetLang?: string;
} = {}): Promise<{ entries: GlobalGlossaryEntry[]; domains: string[] }> {
  if (!hasEngineApi) return { entries: [], domains: [] };
  const qs = new URLSearchParams();
  if (params.q?.trim()) qs.set('q', params.q.trim());
  if (params.domain?.trim()) qs.set('domain', params.domain.trim());
  if (params.targetLang?.trim()) qs.set('targetLang', params.targetLang.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await engineApiFetch(`/api/web/glossary/global${suffix}`);
  if (!res.ok) return { entries: [], domains: [] };
  const data = (await res.json()) as { entries?: GlobalGlossaryEntry[]; domains?: string[] };
  return { entries: data.entries ?? [], domains: data.domains ?? [] };
}

export async function upsertGlobalGlossary(input: {
  id?: string;
  source: string;
  target: string;
  domain?: string;
  sourceLang?: string;
  targetLang?: string;
  note?: string;
}): Promise<{ entry: GlobalGlossaryEntry; created: boolean }> {
  const res = await engineApiFetch('/api/web/glossary/global', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error(msg || `保存全局术语失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as { entry: GlobalGlossaryEntry; created: boolean };
}

export async function importGlobalGlossaryText(input: {
  importText: string;
  format?: 'json' | 'csv' | 'tsv';
  domain?: string;
  targetLang?: string;
}): Promise<{ added: number; updated: number; total: number; skipped: number; format: string }> {
  const res = await engineApiFetch('/api/web/glossary/global', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error(msg || `导入术语失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as { added: number; updated: number; total: number; skipped: number; format: string };
}

export async function deleteGlobalGlossaryEntry(id: string): Promise<void> {
  if (!hasEngineApi) return;
  await engineApiFetch(`/api/web/glossary/global/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
}

export function exportGlobalGlossaryUrl(format: 'csv' | 'json' = 'csv', domain?: string): string {
  const qs = new URLSearchParams({ format });
  if (domain?.trim()) qs.set('domain', domain.trim());
  return engineApiUrl(`/api/web/glossary/global/export?${qs.toString()}`, true);
}

// --------------------------------------------------- full vector indexing

export async function fetchVectorIndexStatus(docId: string): Promise<VectorIndexStatus | null> {
  if (!hasEngineApi) return null;
  const res = await engineApiFetch(`/api/web/doc/${encodeURIComponent(docId)}/vector-index`);
  if (!res.ok) return null;
  return (await res.json()) as VectorIndexStatus;
}

export async function controlVectorIndex(
  docId: string,
  action: 'start' | 'rebuild' | 'cancel' | 'clear',
): Promise<VectorIndexStatus> {
  const res = await engineApiFetch(`/api/web/doc/${encodeURIComponent(docId)}/vector-index`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
    throw new Error(err.error || `向量索引操作失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as VectorIndexStatus;
}

/** Lightweight BYOK VLM on-demand transcription for a scanned or broken-glyph PDF page. */
export async function transcribeDocPage(
  docId: string,
  pageIndex: number,
  options: { autoTranslate?: boolean; reason?: string } = {},
): Promise<{ pageIndex: number; blockCount: number; translatedQueued: number }> {
  const res = await engineApiFetch(`/api/web/doc/${encodeURIComponent(docId)}/transcribe-page`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageIndex, autoTranslate: options.autoTranslate, reason: options.reason }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
    throw new Error(err.error || `扫描页视觉转录失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as { pageIndex: number; blockCount: number; translatedQueued: number };
}

// ------------------------- Collections, Academic Metadata, BibTeX & Zotero

export async function listLibraryCollections(): Promise<WorkspaceCollection[]> {
  if (!hasEngineApi) return [];
  const res = await engineApiFetch('/api/web/library/collections');
  if (!res.ok) return [];
  const data = (await res.json()) as { collections?: WorkspaceCollection[] };
  return data.collections ?? [];
}

export async function saveLibraryCollection(input: {
  id?: string;
  name: string;
  parentId?: string | null;
  description?: string;
}): Promise<{ collection: WorkspaceCollection; collections: WorkspaceCollection[] }> {
  const res = await engineApiFetch('/api/web/library/collections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
    throw new Error(err.error || `保存合集失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as { collection: WorkspaceCollection; collections: WorkspaceCollection[] };
}

export async function deleteLibraryCollection(collectionId: string): Promise<{ collections: WorkspaceCollection[]; projects: WorkspaceDocument[] }> {
  const res = await engineApiFetch(`/api/web/library/collections/${encodeURIComponent(collectionId)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`删除合集失败（HTTP ${res.status}）`);
  return (await res.json()) as { collections: WorkspaceCollection[]; projects: WorkspaceDocument[] };
}

export async function updateWorkspaceDocMeta(
  docId: string,
  patch: {
    title?: string;
    pinned?: boolean;
    tags?: string[];
    lastPage?: number;
    metadata?: Partial<AcademicMetadata>;
    collectionIds?: string[];
  },
): Promise<WorkspaceDocument[]> {
  const res = await engineApiFetch(`/api/web/workspace/${encodeURIComponent(docId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`更新文档元数据失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { projects?: WorkspaceDocument[] };
  return data.projects ?? [];
}

export async function enrichWorkspaceDocMetadata(
  docId: string,
  input: { doi?: string; arxivId?: string; title?: string } = {},
): Promise<{ document: WorkspaceDocument | null; projects: WorkspaceDocument[] }> {
  const res = await engineApiFetch(`/api/web/workspace/${encodeURIComponent(docId)}/enrich-metadata`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
    throw new Error(err.error || `自动补全元数据失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as { document: WorkspaceDocument | null; projects: WorkspaceDocument[] };
}

export function exportCitationsUrl(
  format: 'bib' | 'ris' = 'bib',
  options: { docId?: string; collectionId?: string } = {},
): string {
  const qs = new URLSearchParams({ format });
  if (options.docId) qs.set('docId', options.docId);
  if (options.collectionId) qs.set('collectionId', options.collectionId);
  return engineApiUrl(`/api/web/library/citations/export?${qs.toString()}`, true);
}

export async function importCitationsText(
  content: string,
  format?: 'bib' | 'ris' | 'xml',
  options?: {
    pdfBaseDir?: string;
    importAttachedPdfs?: boolean;
    collectionName?: string;
  },
): Promise<CitationLibraryImportResult & { projects: WorkspaceDocument[]; collections: WorkspaceCollection[] }> {
  const res = await engineApiFetch('/api/web/library/citations/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content,
      format,
      pdfBaseDir: options?.pdfBaseDir,
      importAttachedPdfs: options?.importAttachedPdfs,
      collectionName: options?.collectionName,
    }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { error?: string };
    throw new Error(err.error || `导入文献库文件失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as CitationLibraryImportResult & {
    projects: WorkspaceDocument[];
    collections: WorkspaceCollection[];
  };
}

export async function inspectLocalFolder(folderDir: string): Promise<LocalFolderInspectResult> {
  const res = await engineApiFetch('/api/web/library/folder/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folderDir }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { error?: string };
    throw new Error(err.error || `扫描本地文献目录失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as LocalFolderInspectResult;
}

export async function importLocalFolder(input: {
  folderDir: string;
  relPaths?: string[];
  preserveSubfolders?: boolean;
  collectionName?: string;
  enrichFromSiblingCitations?: boolean;
}): Promise<LocalFolderImportSummary & { projects: WorkspaceDocument[]; collections: WorkspaceCollection[] }> {
  const res = await engineApiFetch('/api/web/library/folder/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { error?: string };
    throw new Error(err.error || `批量导入本地文献失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as LocalFolderImportSummary & {
    projects: WorkspaceDocument[];
    collections: WorkspaceCollection[];
  };
}

export async function detectLocalZoteroDirs(): Promise<string[]> {
  if (!hasEngineApi) return [];
  const res = await engineApiFetch('/api/web/library/zotero/detect');
  if (!res.ok) return [];
  const data = (await res.json()) as { dirs?: string[] };
  return data.dirs ?? [];
}

export async function inspectLocalZotero(zoteroDir: string): Promise<ZoteroInspectResult> {
  const res = await engineApiFetch('/api/web/library/zotero/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ zoteroDir }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
    throw new Error(err.error || `读取 Zotero 目录失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as ZoteroInspectResult;
}

export async function importLocalZotero(input: {
  zoteroDir: string;
  itemKeys?: string[];
  collectionKey?: string;
  preserveCollections?: boolean;
}): Promise<ZoteroImportSummary & { projects: WorkspaceDocument[]; collections: WorkspaceCollection[] }> {
  const res = await engineApiFetch('/api/web/library/zotero/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
    throw new Error(err.error || `从 Zotero 导入失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as ZoteroImportSummary & { projects: WorkspaceDocument[]; collections: WorkspaceCollection[] };
}

// ------------------------------------------------ Multi-paper Research Workspaces

export async function listResearchWorkspaces(): Promise<ResearchWorkspace[]> {
  if (!hasEngineApi) return [];
  const res = await engineApiFetch('/api/web/research-workspaces');
  if (!res.ok) return [];
  const data = (await res.json()) as { workspaces?: ResearchWorkspace[] };
  return data.workspaces ?? [];
}

export async function saveResearchWorkspace(input: {
  id?: string;
  title: string;
  researchQuestion?: string;
  docIds: string[];
}): Promise<{ workspace: ResearchWorkspace; workspaces: ResearchWorkspace[] }> {
  const res = await engineApiFetch('/api/web/research-workspaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
    throw new Error(err.error || `保存研究专题失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as { workspace: ResearchWorkspace; workspaces: ResearchWorkspace[] };
}

export async function deleteResearchWorkspace(id: string): Promise<ResearchWorkspace[]> {
  const res = await engineApiFetch(`/api/web/research-workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`删除研究专题失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { workspaces?: ResearchWorkspace[] };
  return data.workspaces ?? [];
}

export async function listAgentSkills(): Promise<SkillDefinition[]> {
  if (!hasEngineApi) return [];
  const res = await engineApiFetch('/api/web/agent/skills');
  if (!res.ok) return [];
  const data = (await res.json()) as { skills?: SkillDefinition[] };
  return data.skills ?? [];
}

export async function saveCustomAgentSkill(input: SaveCustomSkillInput): Promise<SkillDefinition[]> {
  const res = await engineApiFetch('/api/web/agent/skills', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error((await res.text().catch(() => '')) || `保存自定义技能失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { skills?: SkillDefinition[] };
  return data.skills ?? [];
}

export async function setAgentSkillEnabled(skillId: string, enabled: boolean): Promise<SkillDefinition[]> {
  const res = await engineApiFetch(`/api/web/agent/skills/${encodeURIComponent(skillId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw new Error(`切换技能状态失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { skills?: SkillDefinition[] };
  return data.skills ?? [];
}

export async function deleteCustomAgentSkill(skillId: string): Promise<SkillDefinition[]> {
  const res = await engineApiFetch(`/api/web/agent/skills/${encodeURIComponent(skillId)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`删除自定义技能失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { skills?: SkillDefinition[] };
  return data.skills ?? [];
}

export async function listAgentAttachments(docId: string, sessionId?: string | null): Promise<AgentAttachment[]> {
  if (!hasEngineApi || !docId) return [];
  const params = new URLSearchParams({ docId });
  if (sessionId) params.set('sessionId', sessionId);
  const res = await engineApiFetch(`/api/web/agent/attachments?${params.toString()}`);
  if (!res.ok) return [];
  const data = (await res.json()) as { attachments?: AgentAttachment[] };
  return data.attachments ?? [];
}

export async function uploadAgentAttachment(
  docId: string,
  sessionId: string | null,
  file: File,
): Promise<AgentAttachment> {
  const params = new URLSearchParams({ docId, name: file.name });
  if (sessionId) params.set('sessionId', sessionId);
  const bytes = await file.arrayBuffer();
  const res = await engineApiFetch(`/api/web/agent/attachments?${params.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: bytes,
  });
  if (!res.ok) {
    const err = await res.text().catch(() => '');
    throw new Error(err || `上传附件失败（HTTP ${res.status}）`);
  }
  const data = (await res.json()) as { attachment: AgentAttachment };
  return data.attachment;
}

export async function deleteAgentAttachment(attachmentId: string): Promise<void> {
  if (!hasEngineApi) return;
  await engineApiFetch(`/api/web/agent/attachments/${encodeURIComponent(attachmentId)}`, { method: 'DELETE' }).catch(() => undefined);
}

export async function resetWebEngineCache(): Promise<void> {
  if (!isWebDevServer) return;
  const res = await fetch('/api/web/reset-cache', { method: 'POST' });
  if (!res.ok) throw new Error('清空开发缓存失败');
}

export async function prioritizeDocPage(docId: string, pageIndex: number): Promise<void> {
  if (!hasEngineApi) return;
  await engineApiFetch(`/api/web/doc/${encodeURIComponent(docId)}/prioritize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageIndex }),
  }).catch(() => undefined);
}

export async function translateDocPages(
  docId: string,
  pages: number[],
): Promise<{ queued: number; alreadyTranslated: number; pageIndices: number[] }> {
  if (!hasEngineApi) return { queued: 0, alreadyTranslated: 0, pageIndices: [] };
  const res = await engineApiFetch(`/api/web/doc/${encodeURIComponent(docId)}/translate-pages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pages }),
  });
  if (!res.ok) throw new Error('触发页面翻译失败');
  return (await res.json()) as { queued: number; alreadyTranslated: number; pageIndices: number[] };
}

export async function searchDocText(
  docId: string,
  query: string,
  options: number | { mode?: WebSearchMode; limit?: number; startPage?: number; endPage?: number } = 25,
): Promise<WebSearchResult> {
  const opts = typeof options === 'number' ? { limit: options } : options;
  if (!hasEngineApi) return { query, mode: opts.mode ?? 'auto', scannedPages: 0, totalPages: 0, truncated: false, matches: [] };
  const params = new URLSearchParams({
    q: query,
    limit: String(opts.limit ?? 30),
    mode: opts.mode ?? 'auto',
  });
  if (opts.startPage !== undefined) params.set('startPage', String(opts.startPage));
  if (opts.endPage !== undefined) params.set('endPage', String(opts.endPage));
  const res = await engineApiFetch(`/api/web/doc/${encodeURIComponent(docId)}/search?${params.toString()}`);
  if (!res.ok) throw new Error('全文搜索失败');
  return (await res.json()) as WebSearchResult;
}

/** Searches across all indexed documents in the local Managed Library. */
export async function searchManagedLibrary(
  query: string,
  options: { limit?: number; mode?: WebSearchMode; tag?: string } = {},
): Promise<LibrarySearchResult> {
  const mode = options.mode ?? 'auto';
  if (!hasEngineApi) return { query, mode, totalDocs: 0, indexedDocs: 0, matches: [] };
  const params = new URLSearchParams({
    q: query,
    limit: String(options.limit ?? 30),
    mode,
  });
  if (options.tag?.trim()) params.set('tag', options.tag.trim());
  const res = await engineApiFetch(`/api/web/library/search?${params.toString()}`);
  if (!res.ok) throw new Error('全库检索失败');
  return (await res.json()) as LibrarySearchResult;
}

function pickFileInBrowser(): Promise<OpenedFile | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/pdf,.pdf';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      resolve({ path: file.name, name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
    };
    input.click();
  });
}

function pickFilesInBrowser(): Promise<OpenedFile[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = 'application/pdf,.pdf';
    input.onchange = async () => {
      const files = Array.from(input.files ?? []);
      if (files.length === 0) return resolve([]);
      const opened: OpenedFile[] = [];
      for (const file of files) {
        opened.push({ path: file.name, name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
      }
      resolve(opened);
    };
    input.click();
  });
}

const noKey: ApiKeyStatus = { configured: false, hint: '', encryptionAvailable: false };

const PAPER_ALIASES: Record<string, RegExp> = {
  safmn: /Spatially-Adaptive_Feature_Modulation/i,
  starnet: /Rewrite_the_Stars/i,
  hdnet: /HDNet/i,
};

async function initialWebFile(): Promise<OpenedFile | null> {
  if (!isWebDevServer || typeof location === 'undefined') return null;
  const query = new URLSearchParams(location.search).get('paper')?.trim();
  if (!query) return null;
  const q = query.toLowerCase();
  const aliasRe = PAPER_ALIASES[q];

  // Prefer opening directly from the Managed Library (zero upload + HTTP 206 streaming).
  const ws = await fetch('/api/web/workspace')
    .then((r) => (r.ok ? (r.json() as Promise<{ projects?: Array<{ docId: string; fileName: string; title: string }> }>) : null))
    .catch(() => null);
  const managedList = ws?.projects ?? [];
  const managedHit =
    managedList.find((p) => p.fileName.toLowerCase() === q || p.docId === query) ??
    managedList.find((p) => p.fileName.toLowerCase().includes(q) || p.title.toLowerCase().includes(q)) ??
    (aliasRe ? managedList.find((p) => aliasRe.test(p.fileName) || aliasRe.test(p.title)) : undefined);
  if (managedHit) {
    return fetchManagedDocPdf(managedHit.docId, managedHit.fileName);
  }

  const papers = await listWebPapers();
  const hit =
    papers.find((p) => p.name.toLowerCase() === q) ??
    papers.find((p) => p.name.toLowerCase().includes(q)) ??
    (aliasRe ? papers.find((p) => aliasRe.test(p.name)) : undefined);
  if (!hit) return null;
  return fetchWebPaper(hit.name);
}

const webDevApi: BabelApi = {
  platform: 'web',
  openPdfDialog: pickFileInBrowser,
  openPdfsDialog: pickFilesInBrowser,
  getInitialFile: initialWebFile,
  getSettings: async () => {
    const res = await fetch('/api/web/settings');
    if (!res.ok) return DEFAULT_SETTINGS;
    return (await res.json()) as AppSettings;
  },
  saveSettings: async (settings) => {
    const res = await fetch('/api/web/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings),
    });
    if (!res.ok) throw new Error('保存浏览器开发设置失败');
  },
  getApiKeyStatus: async (scope: string) => {
    const res = await fetch(`/api/web/apikey/${encodeURIComponent(scope)}`);
    if (!res.ok) return noKey;
    return (await res.json()) as ApiKeyStatus;
  },
  setApiKey: async (scope: string, key: string) => {
    const res = await fetch(`/api/web/apikey/${encodeURIComponent(scope)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    if (!res.ok) throw new Error('保存开发 API Key 失败');
    return (await res.json()) as ApiKeyStatus;
  },
  clearApiKey: async (scope: string) => {
    const res = await fetch(`/api/web/apikey/${encodeURIComponent(scope)}`, { method: 'DELETE' });
    if (!res.ok) return noKey;
    return (await res.json()) as ApiKeyStatus;
  },
  fetchRemoteModels: async (input) => {
    const res = await fetch('/api/web/models/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error || `获取模型列表失败（HTTP ${res.status}）`);
    }
    const payload = (await res.json()) as { models?: import('../../shared/ipc').RemoteModelInfo[] };
    return payload.models ?? [];
  },
  testEmbeddingConnection: async (input) => {
    const res = await fetch('/api/web/embedding/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error || `Embedding 连接测试失败（HTTP ${res.status}）`);
    }
    return (await res.json()) as import('../../shared/ipc').EmbeddingTestResult;
  },
  getUpdateStatus: async () => ({ phase: 'disabled', currentVersion: 'Web 开发版' }),
  checkForUpdates: async () => ({ phase: 'disabled', currentVersion: 'Web 开发版' }),
  downloadUpdate: async () => ({ phase: 'disabled', currentVersion: 'Web 开发版' }),
  installUpdate: async () => {},
  onUpdateStatus: () => () => {},
  getPathForFile: (file) => file.name,
};

const browserFallback: BabelApi = {
  platform: 'web',
  openPdfDialog: pickFileInBrowser,
  openPdfsDialog: pickFilesInBrowser,
  getInitialFile: async () => null,
  getSettings: async () => {
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('babelpaper:settings') ?? '{}') } as AppSettings;
    } catch {
      return DEFAULT_SETTINGS;
    }
  },
  saveSettings: async (settings) => localStorage.setItem('babelpaper:settings', JSON.stringify(settings)),
  // A browser has no OS keychain; keys are never stored there.
  getApiKeyStatus: async () => noKey,
  setApiKey: async () => {
    throw new Error('浏览器预览模式无法安全保存 API Key，请使用桌面应用');
  },
  clearApiKey: async () => noKey,
  getUpdateStatus: async () => ({ phase: 'disabled', currentVersion: '预览' }),
  checkForUpdates: async () => ({ phase: 'disabled', currentVersion: '预览' }),
  downloadUpdate: async () => ({ phase: 'disabled', currentVersion: '预览' }),
  installUpdate: async () => {},
  onUpdateStatus: () => () => {},
  getPathForFile: (file) => file.name,
};

export const babel: BabelApi =
  typeof window !== 'undefined' && window.babel
    ? window.babel
    : isWebDevServer
      ? webDevApi
      : browserFallback;

export const isMac = babel.platform === 'darwin';
export const isWeb = babel.platform === 'web';

/** Reads a dropped file into the same shape the open dialog returns. */
export async function readDroppedFile(file: File): Promise<OpenedFile> {
  return {
    path: babel.getPathForFile(file) || file.name,
    name: file.name,
    data: new Uint8Array(await file.arrayBuffer()),
  };
}
