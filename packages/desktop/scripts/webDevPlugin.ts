/**
 * Vite dev-server middleware that runs the real `@babelpaper/engine`
 * (`DocumentHarness` + SQLite + PDF v4 parser) inside Node for the browser
 * development version (`pnpm web`).
 *
 * Localhost-only development aid: keeps dev settings and optional dev API keys
 * under `scratch/web-dev-data/` (gitignored) and never sends plaintext keys to
 * the browser.
 */

import { randomBytes } from 'node:crypto';
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join, resolve } from 'node:path';
import type { Plugin, ViteDevServer } from 'vite';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  PROTOCOL_VERSION,
  normalizeContextWindowTokens,
  normalizeModelExecutionLimits,
  normalizeTranslationConfig,
  type CommandEnvelope,
  type EngineMessage,
} from '@babelpaper/core';
import {
  DocumentAgent,
  DocumentHarness,
  FakeModelDriver,
  HttpEmbeddingProvider,
  LocalOnnxEmbeddingProvider,
  ManagedLibrary,
  PiModelDriver,
  ProjectStore,
  SearchIndex,
  buildPrintablePagesFromBlocks,
  buildPrintableTranslationHtml,
  detectDefaultZoteroDirs,
  enrichAcademicMetadata,
  exportAnnotatedPdfBytes,
  exportGlossaryToCsv,
  exportGlossaryToJson,
  fetchProviderModels,
  importCitationLibrary,
  importFromZotero,
  importLocalPdfFolder,
  inspectLocalPdfFolder,
  inspectZoteroLibrary,
  parseGlossaryImport,
  pdfLoader,
  summarizeAttachmentBytes,
  type AcademicMetadata,
  type AgentRunRequest,
  type EngineConfig,
  type HarnessClient,
  type MemoryLayer,
  type ModelProfile,
  type PdfExportMode,
  type PresentationTheme,
  type SaveCustomSkillInput,
  type UpsertMemoryInput,
} from '@babelpaper/engine';
import {
  DEFAULT_EMBEDDING_SETTINGS,
  DEFAULT_SEARCH_SETTINGS,
  DEFAULT_SETTINGS,
  type ApiKeyStatus,
  type AppSettings,
  type EmbeddingSettings,
  type ProviderId,
} from '../src/shared/ipc';
import {
  isValidKeyScope,
  normalizeEmbeddingSettings,
  resolveActiveModelConfig,
  resolveEmbeddingRuntimeConfig,
} from '../src/shared/providerResolution';

const PROVIDERS = new Set<ProviderId>(['anthropic', 'openai', 'gemini', 'openai-compatible', 'deepseek', 'stepfun']);

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8');
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

/** Serves a PDF file with true HTTP 206 Partial Content byte-range streaming (so 150MB+ manuals stream in 64KB chunks). */
function servePdfWithRange(req: IncomingMessage, res: ServerResponse, filePath: string): void {
  const size = statSync(filePath).size;
  const rangeHeader = req.headers.range;
  const baseHeaders: Record<string, string> = {
    'Content-Type': 'application/pdf',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  if (req.method === 'HEAD') {
    res.writeHead(200, { ...baseHeaders, 'Content-Length': String(size) });
    res.end();
    return;
  }
  if (rangeHeader && rangeHeader.startsWith('bytes=')) {
    const spec = rangeHeader.slice(6).split(',')[0]?.trim() ?? '';
    const [rawStart, rawEnd] = spec.split('-');
    let start = rawStart ? Number(rawStart) : NaN;
    let end = rawEnd ? Number(rawEnd) : size - 1;
    if (Number.isNaN(start) && rawEnd) {
      const suffix = Number(rawEnd);
      start = Math.max(0, size - suffix);
      end = size - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    end = Math.min(end, size - 1);
    const chunkLen = end - start + 1;
    const buf = Buffer.allocUnsafe(chunkLen);
    const fd = openSync(filePath, 'r');
    try {
      let offset = 0;
      while (offset < chunkLen) {
        const read = readSync(fd, buf, offset, chunkLen - offset, start + offset);
        if (read <= 0) break;
        offset += read;
      }
      const slice = offset === chunkLen ? buf : buf.subarray(0, offset);
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${start + slice.byteLength - 1}/${size}`,
        'Content-Length': String(slice.byteLength),
      });
      res.end(slice);
    } finally {
      closeSync(fd);
    }
    return;
  }
  res.writeHead(200, { ...baseHeaders, 'Content-Length': String(size) });
  const stream = createReadStream(filePath);
  req.on('close', () => stream.destroy());
  stream.on('error', () => {
    if (!res.writableEnded) res.end();
  });
  stream.pipe(res);
}

export function webDevPlugin(repoRoot: string): Plugin {
  const dataDir = resolve(repoRoot, 'scratch/web-dev-data');
  const uploadsDir = join(dataDir, 'uploads');
  const papersDir = resolve(repoRoot, '参考论文');
  const settingsPath = join(dataDir, 'settings.json');
  const secretsPath = join(dataDir, 'dev-secrets.json');
  const forceFake = process.env.BABEL_FAKE_MODEL === '1';

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(uploadsDir, { recursive: true });

  const loadSettings = (): AppSettings => {
    const stored = readJson<Partial<AppSettings>>(settingsPath, {});
    const mergedModel = { ...DEFAULT_SETTINGS.model, ...stored.model };
    mergedModel.executionLimits = normalizeModelExecutionLimits(mergedModel.executionLimits);
    mergedModel.contextWindowTokens = normalizeContextWindowTokens(mergedModel.contextWindowTokens);
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      model: mergedModel,
      translation: normalizeTranslationConfig(stored.translation),
      search: { ...DEFAULT_SEARCH_SETTINGS, ...stored.search },
      embedding: normalizeEmbeddingSettings(stored.embedding ?? DEFAULT_EMBEDDING_SETTINGS),
    };
  };

  const loadSecrets = (): Record<string, string> => readJson(secretsPath, {});

  const apiKeyStatus = (scope: string): ApiKeyStatus => {
    const key = isValidKeyScope(scope) ? loadSecrets()[scope] : undefined;
    return { configured: !!key, hint: key ? key.slice(-4) : '', encryptionAvailable: true };
  };

  const isSimulated = (): boolean => {
    if (forceFake) return true;
    const settings = loadSettings();
    const resolved = resolveActiveModelConfig(settings.model);
    return !loadSecrets()[resolved.keyScope];
  };

  const buildEngineConfig = (): EngineConfig => {
    const { model, translation, search, embedding } = loadSettings();
    const resolved = resolveActiveModelConfig(model);
    const secrets = loadSecrets();
    const apiKey = forceFake ? undefined : secrets[resolved.keyScope];
    const mergedSearch = { ...DEFAULT_SEARCH_SETTINGS, ...search };
    const searchApiKeys: NonNullable<NonNullable<EngineConfig['searchConfig']>['apiKeys']> = {};
    for (const name of ['tavily', 'exa', 'brave', 'serper', 'bocha', 'semantic_scholar'] as const) {
      const key = secrets[`search:${name}`];
      if (key) searchApiKeys[name] = key;
    }
    const resolvedEmbedding = forceFake
      ? null
      : resolveEmbeddingRuntimeConfig(embedding, model, (scope) => secrets[scope] ?? null);
    const onnxCacheDir = join(dataDir, 'models', 'onnx');
    const embeddingProvider = resolvedEmbedding
      ? resolvedEmbedding.protocol === 'local-onnx'
        ? new LocalOnnxEmbeddingProvider({
            model: resolvedEmbedding.model,
            cacheDir: onnxCacheDir,
            remoteHost: resolvedEmbedding.remoteHost,
          })
        : new HttpEmbeddingProvider({
            protocol: resolvedEmbedding.protocol,
            baseUrl: resolvedEmbedding.baseUrl,
            model: resolvedEmbedding.model,
            apiKey: resolvedEmbedding.apiKey,
          })
      : null;
    const profile: ModelProfile | null = apiKey
      ? {
          provider: resolved.provider,
          model: resolved.translationModel,
          baseUrl: resolved.baseUrl,
          apiKey,
          contextWindowTokens: resolved.contextWindowTokens,
          executionLimits: model.executionLimits,
          effortPreset: resolved.effortPreset,
          serviceTier: resolved.serviceTier,
        }
      : null;
    const layoutProfile: ModelProfile | null = apiKey
      ? {
          provider: resolved.provider,
          model: resolved.layoutModel,
          baseUrl: resolved.baseUrl,
          apiKey,
          contextWindowTokens: resolved.contextWindowTokens,
          executionLimits: model.executionLimits,
          effortPreset: resolved.effortPreset,
          serviceTier: resolved.serviceTier,
        }
      : null;
    return {
      profile,
      layoutProfile,
      layoutEnabled: model.modelLayout ?? true,
      sourceRepairEnabled: !!model.sourceLayoutRepair,
      visualReviewEnabled: false,
      concurrency: model.concurrency,
      translationConfig: normalizeTranslationConfig(translation),
      embeddingProvider,
      searchConfig: {
        webProvider: mergedSearch.webProvider,
        literatureSources: mergedSearch.literatureSources,
        maxResults: mergedSearch.maxResults,
        apiKeys: searchApiKeys,
      },
    };
  };

  const fakeDriver = new FakeModelDriver({
    charsPerSecond: Number(process.env.BABEL_FAKE_SPEED ?? 600),
    latencyMs: Number(process.env.BABEL_FAKE_LATENCY_MS ?? 40),
  });

  let currentSimulated = isSimulated();
  let harness: DocumentHarness | null = null;
  let library: ManagedLibrary | null = null;
  let agent: DocumentAgent | null = null;
  const clients = new Map<string, { res: ServerResponse; client: HarnessClient; heartbeat: ReturnType<typeof setInterval> }>();

  const legacyProjectsDirFor = (simulated: boolean) => join(dataDir, simulated ? 'projects-fake' : 'projects-real');
  const libraryDirFor = (simulated: boolean) => join(dataDir, simulated ? 'library-fake' : 'library');

  const ensureHarness = (): DocumentHarness => {
    if (!harness) {
      currentSimulated = isSimulated();
      const libDir = libraryDirFor(currentSimulated);
      library?.close();
      library = ManagedLibrary.open(libDir, {
        legacyProjectsDir: legacyProjectsDirFor(currentSimulated),
        fallbackPdfDirs: [uploadsDir, papersDir],
      });
      const activeLib = library;
      harness = new DocumentHarness({
        projectsDir: activeLib.docsDir,
        resolveProjectPath: (docId) => activeLib.projectDbPath(docId),
        resolveSearchIndexPath: (docId) => activeLib.searchIndexPath(docId),
        getGlobalGlossary: (targetLang) => activeLib.store.listGlobalGlossaryForTarget(targetLang),
        driverFactory: async (profile) => {
          if (currentSimulated || !profile) return fakeDriver;
          return PiModelDriver.create(profile);
        },
      });
      harness.configure(buildEngineConfig());
      agent = new DocumentAgent(harness, activeLib.store, { library: activeLib });
    }
    return harness;
  };

  const ensureAgent = (): { harness: DocumentHarness; library: ManagedLibrary; store: ManagedLibrary['store']; agent: DocumentAgent } => {
    const h = ensureHarness();
    return { harness: h, library: library!, store: library!.store, agent: agent! };
  };

  const notifyRestart = () => {
    for (const entry of clients.values()) {
      try {
        entry.res.write(`event: restart\ndata: ${JSON.stringify({ simulated: currentSimulated })}\n\n`);
      } catch {
        // Closed client will be removed by its close listener.
      }
    }
  };

  const reconfigure = async () => {
    const nextSimulated = isSimulated();
    if (harness && nextSimulated !== currentSimulated) {
      const old = harness;
      harness = null;
      agent = null;
      await old.close().catch(() => undefined);
      library?.close();
      library = null;
      ensureHarness();
      notifyRestart();
      return;
    }
    ensureHarness().configure(buildEngineConfig());
  };

  const listPapers = (): Array<{ name: string; size: number; source: 'upload' | 'sample' }> => {
    const collect = (dir: string, source: 'upload' | 'sample') => {
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => name.toLowerCase().endsWith('.pdf'))
        .map((name) => {
          try {
            return { name, size: statSync(join(dir, name)).size, source };
          } catch {
            return null;
          }
        })
        .filter((x): x is { name: string; size: number; source: 'upload' | 'sample' } => x !== null);
    };
    const uploads = collect(uploadsDir, 'upload').sort((a, b) => a.name.localeCompare(b.name));
    const uploadNames = new Set(uploads.map((u) => u.name.toLowerCase()));
    const samples = collect(papersDir, 'sample').filter((s) => !uploadNames.has(s.name.toLowerCase()));
    const priority = (name: string) =>
      /SAFMN|Spatially-Adaptive_Feature_Modulation/i.test(name) ? 0
      : /HDNet/i.test(name) ? 1
      : /Rewrite_the_Stars|StarNet/i.test(name) ? 2
      : 3;
    samples.sort((a, b) => priority(a.name) - priority(b.name) || a.name.localeCompare(b.name));
    return [...uploads, ...samples];
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    if (!path.startsWith('/api/web/')) return false;

    try {
      if (req.method === 'GET' && path === '/api/web/info') {
        ensureHarness();
        sendJson(res, 200, { simulated: currentSimulated, forceFake, papersDir, papersCount: listPapers().length });
        return true;
      }

      if (req.method === 'GET' && path === '/api/web/library/stats') {
        const { library: lib } = ensureAgent();
        sendJson(res, 200, lib.getStats());
        return true;
      }

      if (req.method === 'GET' && path === '/api/web/library/search') {
        const { library: lib, harness: h } = ensureAgent();
        const q = url.searchParams.get('q') ?? '';
        const modeParam = url.searchParams.get('mode');
        const mode = modeParam === 'exact' || modeParam === 'symbol' ? modeParam : 'auto';
        const limit = Math.max(1, Math.min(80, Number(url.searchParams.get('limit') ?? 30)));
        const tag = url.searchParams.get('tag') ?? undefined;
        const result = await lib.searchLibraryHybrid(q, {
          mode,
          maxResults: limit,
          tag,
          embeddingProvider: h.getEmbeddingProvider(),
        });
        sendJson(res, 200, result);
        return true;
      }

      if (req.method === 'GET' && path === '/api/web/workspace') {
        const { store } = ensureAgent();
        sendJson(res, 200, { projects: store.listWorkspaceTree() });
        return true;
      }

      if (path.startsWith('/api/web/workspace/')) {
        const parts = path.slice('/api/web/workspace/'.length).split('/');
        const docId = decodeURIComponent(parts[0] ?? '');
        const sub = parts[1] ?? '';
        const { harness: h, library: lib, store } = ensureAgent();

        if ((req.method === 'GET' || req.method === 'HEAD') && sub === 'pdf') {
          let pdfPath = lib.sourcePdfPath(docId);
          if (!existsSync(pdfPath)) {
            const doc = store.getDocument(docId);
            if (doc) {
              const safeName = basename(doc.fileName);
              for (const dir of [uploadsDir, papersDir]) {
                const candidate = join(dir, safeName);
                if (existsSync(candidate)) {
                  lib.ensureSourcePdf(docId, readFileSync(candidate));
                  break;
                }
              }
            }
          }
          if (!existsSync(pdfPath)) {
            sendJson(res, 404, { error: 'Managed PDF not found' });
            return true;
          }
          servePdfWithRange(req, res, pdfPath);
          return true;
        }

        if (req.method === 'GET' && sub === 'print-html') {
          const modeParam = url.searchParams.get('mode');
          const mode: PdfExportMode = modeParam === 'bilingual' ? 'bilingual' : 'target';
          const onlyTranslated = url.searchParams.get('onlyTranslated') !== '0';
          const autoPrint = url.searchParams.get('autoprint') === '1';
          const pagesParam = url.searchParams.get('pages');
          const pageFilter = pagesParam
            ? new Set(
                pagesParam
                  .split(',')
                  .map((s) => Math.trunc(Number(s.trim())))
                  .filter((n) => Number.isInteger(n) && n >= 0),
              )
            : undefined;

          const docMeta = store.getDocument(docId);
          const activeSession = h.getSession(docId);
          let title = docMeta?.title ?? docId;
          let fileName = docMeta?.fileName ?? `${docId}.pdf`;
          let totalPages = docMeta?.pageCount ?? 0;
          let blocks: import('@babelpaper/core').Block[] = [];
          const segmentsByNodeId = new Map<string, readonly import('@babelpaper/core').Segment[]>();
          let glossary: Array<{ source: string; target: string }> = [];
          let annotations: Array<{ quote: string; note?: string; pageIndex?: number }> = [];

          if (activeSession) {
            const snap = activeSession.snapshot();
            title = docMeta?.title || snap.doc.title || title;
            totalPages = snap.pages.length || totalPages;
            blocks = snap.pageBlocks.flatMap((pb) => pb ?? []);
            for (const [nodeId, tr] of Object.entries(snap.translations)) {
              if (tr.segments.length > 0) segmentsByNodeId.set(nodeId, tr.segments);
            }
            glossary = snap.glossary.map((g) => ({ source: g.source, target: g.target }));
            annotations = snap.annotations.map((a) => ({
              quote: a.quote,
              note: a.note,
              pageIndex: activeSession.getBlock(a.nodeId)?.pageIndex,
            }));
          } else {
            const dbFile = join(lib.docDir(docId), 'project.babel');
            if (existsSync(dbFile)) {
              const ps = ProjectStore.open(dbFile);
              try {
                const proj = ps.getProject();
                if (proj) {
                  title = docMeta?.title || proj.title || title;
                  fileName = docMeta?.fileName || proj.fileName || fileName;
                  totalPages = proj.pageCount || totalPages;
                }
                blocks = ps.getBlocks();
                for (const [nodeId, segs] of ps.getActiveSegmentsByNode()) {
                  segmentsByNodeId.set(nodeId, segs);
                }
                glossary = ps.getGlossary().map((g) => ({ source: g.source, target: g.target }));
                const blocksById = new Map(blocks.map((b) => [b.id, b]));
                annotations = ps.getAnnotations().map((a) => ({
                  quote: a.quote,
                  note: a.note,
                  pageIndex: blocksById.get(a.nodeId)?.pageIndex,
                }));
              } finally {
                ps.close();
              }
            }
          }

          const printablePages = buildPrintablePagesFromBlocks({
            blocks,
            segmentsByNodeId,
            onlyTranslated,
            pageFilter: pageFilter && pageFilter.size > 0 ? pageFilter : undefined,
          });
          const html = buildPrintableTranslationHtml({
            title,
            fileName,
            mode,
            totalPages: Math.max(totalPages, printablePages.length),
            onlyTranslated,
            pages: printablePages,
            glossary,
            annotations,
            autoPrint,
          });
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(html);
          return true;
        }

        if (req.method === 'GET' && sub === 'export') {
          let glossary: Array<{ source: string; target: string }> = [];
          let annotations: Array<{ quote: string; note?: string; pageIndex?: number }> = [];
          const activeSession = h.getSession(docId);
          if (activeSession) {
            const snap = activeSession.snapshot();
            glossary = snap.glossary.map((g) => ({ source: g.source, target: g.target }));
            annotations = snap.annotations.map((a) => ({
              quote: a.quote,
              note: a.note,
              pageIndex: activeSession.getBlock(a.nodeId)?.pageIndex,
            }));
          } else {
            const dbFile = join(lib.docDir(docId), 'project.babel');
            if (existsSync(dbFile)) {
              try {
                const ps = ProjectStore.open(dbFile);
                try {
                  glossary = ps.getGlossary().map((g) => ({ source: g.source, target: g.target }));
                  const blocksById = new Map(ps.getBlocks().map((b) => [b.id, b]));
                  annotations = ps.getAnnotations().map((a) => ({
                    quote: a.quote,
                    note: a.note,
                    pageIndex: blocksById.get(a.nodeId)?.pageIndex,
                  }));
                } finally {
                  ps.close();
                }
              } catch {
                // Ignore if busy; still export artifacts cleanly.
              }
            }
          }
          const bundle = lib.buildMarkdownBundle(docId, { glossary, annotations });
          if (!bundle) {
            sendJson(res, 404, { error: 'Document not found in managed library' });
            return true;
          }
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(bundle.fileName)}`,
            'Cache-Control': 'no-store',
          });
          res.end(bundle.markdown);
          return true;
        }

        if (req.method === 'GET' && sub === 'annotated-pdf') {
          const pdfBytes = lib.readSourcePdf(docId);
          if (!pdfBytes) {
            sendJson(res, 404, { error: '原 PDF 文件不存在' });
            return true;
          }
          const docMeta = store.getDocument(docId);
          let blocksMap: Record<string, import('@babelpaper/core').Block> = {};
          let translationsMap: Record<string, { segments: readonly import('@babelpaper/core').Segment[] }> = {};
          let annotationsList: import('@babelpaper/core').Annotation[] = [];

          const activeSession = h.getSession(docId);
          if (activeSession) {
            const snap = activeSession.snapshot();
            blocksMap = Object.fromEntries(snap.pageBlocks.flatMap((b) => b ?? []).map((b) => [b.id, b]));
            translationsMap = snap.translations;
            annotationsList = snap.annotations;
          } else {
            const dbFile = lib.projectDbPath(docId);
            if (existsSync(dbFile)) {
              const ps = ProjectStore.open(dbFile);
              try {
                blocksMap = Object.fromEntries(ps.getBlocks().map((b) => [b.id, b]));
                annotationsList = ps.getAnnotations();
              } finally {
                ps.close();
              }
            }
          }

          const { pdfBytes: outBytes } = await exportAnnotatedPdfBytes({
            pdfBytes,
            annotations: annotationsList,
            blocks: blocksMap,
            translations: translationsMap,
          });
          const baseTitle = (docMeta?.title || docId)
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
            .replace(/\s+/g, '-')
            .slice(0, 60) || docId;
          res.writeHead(200, {
            'Content-Type': 'application/pdf',
            'Content-Length': String(outBytes.byteLength),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${baseTitle}-annotated.pdf`)}`,
            'Cache-Control': 'no-store',
          });
          res.end(Buffer.from(outBytes));
          return true;
        }

        if (req.method === 'PATCH' && !sub) {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as {
            title?: string;
            pinned?: boolean;
            tags?: string[];
            lastPage?: number;
            metadata?: Partial<AcademicMetadata>;
            collectionIds?: string[];
          };
          store.updateDocumentMeta(docId, body);
          sendJson(res, 200, { projects: store.listWorkspaceTree() });
          return true;
        }

        if (req.method === 'POST' && sub === 'enrich-metadata') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as {
            doi?: string;
            arxivId?: string;
            title?: string;
          };
          const docMeta = store.getDocument(docId);
          let leadingText = '';
          const activeSession = h.getSession(docId);
          if (activeSession) {
            const p0 = await activeSession.getPageText(0).catch(() => '');
            const p1 = activeSession.info.pageCount > 1 ? await activeSession.getPageText(1).catch(() => '') : '';
            leadingText = `${p0}\n${p1}`;
          } else {
            const idxPath = join(lib.docDir(docId), 'search.sqlite');
            if (existsSync(idxPath)) {
              const idx = SearchIndex.open(idxPath);
              try {
                leadingText = `${idx.getPageContent(0) ?? ''}\n${idx.getPageContent(1) ?? ''}`;
              } finally {
                idx.close();
              }
            }
          }
          const enriched = await enrichAcademicMetadata(
            {
              doi: body.doi ?? docMeta?.metadata?.doi,
              arxivId: body.arxivId ?? docMeta?.metadata?.arxivId,
              title: body.title ?? docMeta?.title,
              leadingText,
            },
            {
              semanticScholarApiKey: h.getSearchConfig()?.apiKeys?.semantic_scholar,
            },
          );
          if (!enriched) {
            sendJson(res, 404, { error: '未在 Crossref / arXiv / OpenAlex 找到匹配文献元数据，请尝试手动填写 DOI 或 arXiv ID' });
            return true;
          }
          const updated = store.updateDocumentMeta(docId, {
            title: enriched.title || docMeta?.title,
            metadata: enriched.metadata,
          });
          sendJson(res, 200, {
            document: updated,
            enriched,
            projects: store.listWorkspaceTree(),
          });
          return true;
        }

        if (req.method === 'DELETE' && !sub) {
          const purge = url.searchParams.get('purge') === '1';
          if (purge && h.getSession(docId)) {
            await h.dispatch(
              { protocolVersion: PROTOCOL_VERSION, requestId: `purge-${Date.now()}`, command: { type: 'closeDocument', docId } },
              { send() {} },
            );
          }
          lib.removeDocument(docId, purge);
          sendJson(res, 200, { projects: store.listWorkspaceTree(), purged: purge });
          return true;
        }
      }

      if (req.method === 'GET' && path === '/api/web/papers') {
        sendJson(res, 200, { papers: listPapers() });
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/papers/upload') {
        const rawName = url.searchParams.get('name') ?? `document-${Date.now()}.pdf`;
        const safeName = basename(rawName).replace(/[<>:"/\\|?*]/g, '_');
        const finalName = safeName.toLowerCase().endsWith('.pdf') ? safeName : `${safeName}.pdf`;
        const bytes = await readBody(req);
        if (bytes.byteLength === 0) {
          sendJson(res, 400, { error: 'Empty PDF upload' });
          return true;
        }
        writeFileSync(join(uploadsDir, finalName), bytes);
        sendJson(res, 200, { ok: true, name: finalName, size: bytes.byteLength });
        return true;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && path.startsWith('/api/web/papers/')) {
        const rawName = decodeURIComponent(path.slice('/api/web/papers/'.length));
        const safeName = basename(rawName);
        const uploadPath = resolve(uploadsDir, safeName);
        const samplePath = resolve(papersDir, safeName);
        const full =
          uploadPath.startsWith(uploadsDir) && existsSync(uploadPath)
            ? uploadPath
            : samplePath.startsWith(papersDir) && existsSync(samplePath)
              ? samplePath
              : null;
        if (!full) {
          sendJson(res, 404, { error: 'PDF not found' });
          return true;
        }
        servePdfWithRange(req, res, full);
        return true;
      }

      // -------------------------------------------- long-doc on-demand APIs

      if (path.startsWith('/api/web/doc/')) {
        const rest = path.slice('/api/web/doc/'.length).split('/');
        const docId = decodeURIComponent(rest[0] ?? '');
        const action = rest[1] ?? '';
        const session = ensureHarness().getSession(docId);
        if (!session) {
          sendJson(res, 404, { error: 'Document session not open' });
          return true;
        }
        if (req.method === 'POST' && action === 'prioritize') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { pageIndex?: number };
          const pageIndex = Math.trunc(Number(body.pageIndex ?? 0));
          session.prioritizePage(pageIndex);
          sendJson(res, 200, { ok: true, pageIndex });
          return true;
        }
        if (req.method === 'POST' && action === 'translate-pages') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { pages?: number[] };
          const pages = Array.isArray(body.pages) ? body.pages.map((n) => Math.trunc(Number(n))) : [];
          const result = await session.translatePages(pages, 'visible');
          sendJson(res, 200, result);
          return true;
        }
        if (req.method === 'GET' && action === 'search') {
          const q = url.searchParams.get('q') ?? '';
          const modeParam = url.searchParams.get('mode');
          const mode = modeParam === 'exact' || modeParam === 'symbol' ? modeParam : 'auto';
          const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit') ?? 25)));
          const startPage = url.searchParams.has('startPage') ? Math.max(0, Number(url.searchParams.get('startPage'))) : undefined;
          const endPage = url.searchParams.has('endPage') ? Math.max(0, Number(url.searchParams.get('endPage'))) : undefined;
          const result = await session.searchDocument(q, { mode, maxResults: limit, startPage, endPage });
          sendJson(res, 200, result);
          return true;
        }
        if (req.method === 'GET' && action === 'stats') {
          sendJson(res, 200, session.getStats());
          return true;
        }
        if (action === 'vector-index') {
          if (req.method === 'GET') {
            sendJson(res, 200, session.getVectorIndexStatus());
            return true;
          }
          if (req.method === 'POST') {
            const body = JSON.parse((await readBody(req)).toString('utf8')) as {
              action?: 'start' | 'rebuild' | 'cancel' | 'clear';
            };
            const act = body.action ?? 'start';
            if (act === 'cancel') sendJson(res, 200, session.cancelVectorIndexing());
            else if (act === 'clear') sendJson(res, 200, session.clearVectorIndex());
            else sendJson(res, 200, session.startFullVectorIndexing({ forceRebuild: act === 'rebuild' }));
            return true;
          }
        }
        if (req.method === 'POST' && action === 'transcribe-page') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as {
            pageIndex?: number;
            autoTranslate?: boolean;
            reason?: string;
          };
          const pageIndex = Math.trunc(Number(body.pageIndex ?? 0));
          const resData = await session.transcribePageWithVlm(pageIndex, {
            autoTranslate: Boolean(body.autoTranslate),
            reason: body.reason,
          });
          sendJson(res, 200, {
            pageIndex: resData.pageIndex,
            blockCount: resData.blocks.length,
            quality: resData.quality,
            translatedQueued: resData.translatedQueued,
          });
          return true;
        }
        if (req.method === 'GET' && action === 'crop') {
          const pageIndex = Math.max(0, Math.min(Math.max(0, session.info.pageCount - 1), Math.trunc(Number(url.searchParams.get('page') ?? 0))));
          const regionParam = url.searchParams.get('region');
          let region: [number, number, number, number] | undefined;
          if (regionParam) {
            const parts = regionParam.split(',').map((s) => Number(s.trim()));
            if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
              region = [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
            }
          }
          const rendered = await session.previewPageImage(pageIndex, region);
          const png = Buffer.from(rendered.data, 'base64');
          res.writeHead(200, {
            'Content-Type': rendered.mimeType || 'image/png',
            'Content-Length': String(png.byteLength),
            'Cache-Control': 'private, max-age=300',
          });
          res.end(png);
          return true;
        }
      }

      // ------------------------------------------------ Document Agent APIs

      if (path === '/api/web/agent/sessions') {
        const { store } = ensureAgent();
        if (req.method === 'GET') {
          const docId = url.searchParams.get('docId') ?? '';
          sendJson(res, 200, { sessions: docId ? store.listSessions(docId) : [] });
          return true;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { docId?: string; title?: string };
          if (!body.docId) {
            sendJson(res, 400, { error: 'docId required' });
            return true;
          }
          const session = store.createSession(body.docId, body.title?.trim() || '新对话');
          sendJson(res, 200, { session });
          return true;
        }
      }

      if (path.startsWith('/api/web/agent/sessions/')) {
        const { store, agent: docAgent } = ensureAgent();
        const parts = path.slice('/api/web/agent/sessions/'.length).split('/');
        const sessionId = decodeURIComponent(parts[0] ?? '');
        const sub = parts[1] ?? '';

        if (req.method === 'DELETE' && !sub) {
          store.deleteSession(sessionId);
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (req.method === 'GET' && sub === 'messages') {
          sendJson(res, 200, { messages: store.listMessages(sessionId) });
          return true;
        }
        if (req.method === 'POST' && sub === 'run') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as Omit<AgentRunRequest, 'sessionId'>;
          if (!body.docId || !body.prompt?.trim()) {
            sendJson(res, 400, { error: 'docId and prompt required' });
            return true;
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
          let activeRunId: string | null = null;
          req.on('close', () => {
            if (activeRunId && !res.writableEnded) docAgent.cancelRun(activeRunId);
          });
          try {
            await docAgent.run(
              {
                sessionId,
                docId: body.docId,
                prompt: body.prompt.trim(),
                currentPage: body.currentPage,
                selection: body.selection,
                attachmentIds: body.attachmentIds,
                reasoningEffort: body.reasoningEffort,
                webSearch: Boolean(body.webSearch),
                ...(body.multiAgentMode === 'off' || body.multiAgentMode === 'auto'
                  ? { multiAgentMode: body.multiAgentMode }
                  : {}),
                ...(body.skillId ? { skillId: body.skillId } : {}),
                ...(body.workspaceId ? { workspaceId: body.workspaceId } : {}),
              },
              (event) => {
                if (event.type === 'run_start') activeRunId = event.runId;
                if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
              },
            );
          } catch {
            // `run_error` was already emitted to the SSE stream by DocumentAgent.
          } finally {
            if (!res.writableEnded) res.end();
          }
          return true;
        }
      }

      if (req.method === 'POST' && path.startsWith('/api/web/agent/runs/') && path.endsWith('/cancel')) {
        const runId = decodeURIComponent(path.slice('/api/web/agent/runs/'.length, -'/cancel'.length));
        const { agent: docAgent } = ensureAgent();
        sendJson(res, 200, { cancelled: docAgent.cancelRun(runId) });
        return true;
      }

      if (req.method === 'GET' && path === '/api/web/agent/artifacts') {
        const docId = url.searchParams.get('docId') ?? '';
        const { store } = ensureAgent();
        sendJson(res, 200, { artifacts: docId ? store.listArtifacts(docId) : [] });
        return true;
      }

      if (path.startsWith('/api/web/agent/artifacts/')) {
        const rest = path.slice('/api/web/agent/artifacts/'.length).split('/');
        const artifactId = decodeURIComponent(rest[0] ?? '');
        const sub = rest[1] ?? '';
        const { store, agent: docAgent } = ensureAgent();
        if (req.method === 'GET' && sub === 'pptx') {
          const rawTheme = url.searchParams.get('theme');
          const themeOverride: PresentationTheme | undefined =
            rawTheme === 'academic' || rawTheme === 'dark' || rawTheme === 'minimal' ? rawTheme : undefined;
          const exported = await docAgent.exportArtifactToPptx(artifactId, themeOverride);
          res.writeHead(200, {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`,
            'Content-Length': String(exported.buffer.byteLength),
            'Cache-Control': 'no-store',
          });
          res.end(Buffer.from(exported.buffer));
          return true;
        }
        if (req.method === 'DELETE' && !sub) {
          store.deleteArtifact(artifactId);
          sendJson(res, 200, { ok: true });
          return true;
        }
      }

      if (path === '/api/web/agent/memories') {
        const { store } = ensureAgent();
        if (req.method === 'GET') {
          const docId = url.searchParams.get('docId') || undefined;
          const rawLayer = url.searchParams.get('layer');
          const layer: MemoryLayer | undefined =
            rawLayer === 'profile' || rawLayer === 'episodic' || rawLayer === 'document' ? rawLayer : undefined;
          const q = (url.searchParams.get('q') ?? '').trim();
          const includeGlobal = url.searchParams.get('includeGlobal') !== '0';
          const memories = q
            ? store.memory.recall(q, { docId: docId ?? null, layers: layer ? [layer] : undefined, limit: 40 })
            : store.memory.list({ docId, layer, includeGlobal, limit: 120 });
          sendJson(res, 200, {
            memories,
            behaviorStats: store.memory.listBehaviorStats(12),
          });
          return true;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as UpsertMemoryInput;
          const memory = store.memory.upsert({ ...body, source: body.source ?? 'user' });
          sendJson(res, 200, { memory });
          return true;
        }
      }

      if (path.startsWith('/api/web/agent/memories/')) {
        const memoryId = decodeURIComponent(path.slice('/api/web/agent/memories/'.length));
        const { store } = ensureAgent();
        if (req.method === 'PATCH') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as Record<string, unknown>;
          const updated = store.memory.update(memoryId, {
            ...(typeof body.content === 'string' ? { content: body.content } : {}),
            ...(typeof body.category === 'string' ? { category: body.category } : {}),
            ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
            ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
            ...(typeof body.confidence === 'number' ? { confidence: body.confidence } : {}),
          });
          if (!updated) {
            sendJson(res, 404, { error: 'Memory not found' });
            return true;
          }
          sendJson(res, 200, { memory: updated });
          return true;
        }
        if (req.method === 'DELETE') {
          sendJson(res, 200, { deleted: store.memory.delete(memoryId) });
          return true;
        }
      }

      if (path === '/api/web/agent/skills') {
        const { agent: docAgent } = ensureAgent();
        if (req.method === 'GET') {
          sendJson(res, 200, { skills: docAgent.skills.listDefinitions() });
          return true;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as SaveCustomSkillInput;
          const skill = docAgent.skills.saveCustomSkill(body);
          sendJson(res, 200, { skill, skills: docAgent.skills.listDefinitions() });
          return true;
        }
      }

      if (path.startsWith('/api/web/agent/skills/')) {
        const skillId = decodeURIComponent(path.slice('/api/web/agent/skills/'.length));
        const { agent: docAgent } = ensureAgent();
        if (req.method === 'PATCH') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { enabled?: boolean };
          const updated = docAgent.skills.setSkillEnabled(skillId, Boolean(body.enabled));
          if (!updated) {
            sendJson(res, 404, { error: 'Skill not found' });
            return true;
          }
          sendJson(res, 200, { skill: updated, skills: docAgent.skills.listDefinitions() });
          return true;
        }
        if (req.method === 'DELETE') {
          const deleted = docAgent.skills.deleteCustomSkill(skillId);
          sendJson(res, 200, { deleted, skills: docAgent.skills.listDefinitions() });
          return true;
        }
      }

      if (path === '/api/web/agent/attachments') {
        const { library: lib, store } = ensureAgent();
        if (req.method === 'GET') {
          const docId = url.searchParams.get('docId') ?? '';
          const sessionId = url.searchParams.get('sessionId') ?? undefined;
          sendJson(res, 200, { attachments: docId ? store.listAttachments(docId, sessionId) : [] });
          return true;
        }
        if (req.method === 'POST') {
          const docId = url.searchParams.get('docId') ?? '';
          const sessionId = url.searchParams.get('sessionId') || null;
          const fileName = basename(url.searchParams.get('name') ?? `upload-${Date.now()}.bin`);
          const mimeType = String(req.headers['content-type'] ?? 'application/octet-stream');
          if (!docId) {
            sendJson(res, 400, { error: 'docId required' });
            return true;
          }
          const raw = await readBody(req);
          if (raw.byteLength === 0) {
            sendJson(res, 400, { error: '上传文件为空' });
            return true;
          }
          const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
          let pdfPageCount: number | undefined;
          if (fileName.toLowerCase().endsWith('.pdf') || mimeType.includes('application/pdf')) {
            try {
              const opened = await pdfLoader.load(bytes, fileName);
              pdfPageCount = opened.pages.length;
              await opened.close();
            } catch {
              // Keep upload resilient even if PDF metadata fails to probe.
            }
          }
          const analyzed = summarizeAttachmentBytes(fileName, mimeType, bytes, { pdfPageCount });
          const attId = `att-${randomBytes(8).toString('hex')}`;
          const filePath = lib.saveAttachmentFile(docId, attId, fileName, bytes);
          const attachment = store.saveAttachment({
            id: attId,
            docId,
            sessionId,
            fileName,
            mimeType: analyzed.mimeType,
            kind: analyzed.kind,
            sizeBytes: bytes.byteLength,
            filePath,
            summary: analyzed.summary,
          });
          sendJson(res, 200, { attachment });
          return true;
        }
      }

      if (path.startsWith('/api/web/agent/attachments/')) {
        const rest = path.slice('/api/web/agent/attachments/'.length).split('/');
        const attachmentId = decodeURIComponent(rest[0] ?? '');
        const sub = rest[1] ?? '';
        const { library: lib, store } = ensureAgent();
        if (req.method === 'GET' && sub === 'file') {
          const att = store.getAttachment(attachmentId);
          if (!att) {
            sendJson(res, 404, { error: 'Attachment not found' });
            return true;
          }
          const bytes = lib.readAttachmentFile(att.docId, att.filePath);
          if (!bytes) {
            sendJson(res, 404, { error: 'Attachment file missing on disk' });
            return true;
          }
          res.writeHead(200, {
            'Content-Type': att.mimeType || 'application/octet-stream',
            'Content-Length': String(bytes.byteLength),
            'Cache-Control': 'private, max-age=300',
          });
          res.end(Buffer.from(bytes));
          return true;
        }
        if (req.method === 'DELETE' && !sub) {
          store.deleteAttachment(attachmentId);
          sendJson(res, 200, { ok: true });
          return true;
        }
      }

      if (req.method === 'GET' && path === '/api/web/settings') {
        sendJson(res, 200, loadSettings());
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/settings') {
        const body = JSON.parse((await readBody(req)).toString('utf8')) as AppSettings;
        writeJson(settingsPath, body);
        await reconfigure();
        sendJson(res, 200, { ok: true, simulated: currentSimulated });
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/library/import') {
        ensureHarness();
        const lib = library!;
        const store = lib.store;
        const rawName = basename(url.searchParams.get('name') ?? 'document.pdf') || 'document.pdf';
        const fileName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
        const data = new Uint8Array(await readBody(req));
        if (data.byteLength === 0) {
          sendJson(res, 400, { error: 'Empty PDF payload' });
          return true;
        }
        const imported = lib.importPdfBytes(data);
        const existing = store.getDocument(imported.docId);
        let pageCount = existing?.pageCount ?? 0;
        let title = existing?.title || fileName.replace(/\.pdf$/i, '');
        if (!existing || pageCount <= 0) {
          try {
            const loaded = await pdfLoader.load(data, fileName);
            pageCount = loaded.pages.length;
            if (!existing?.title && loaded.title?.trim()) title = loaded.title.trim();
          } catch {
            // Keep imported PDF persisted even if metadata sniffing fails.
          }
        }
        store.upsertDocument({
          docId: imported.docId,
          fileName: existing?.fileName || fileName,
          title,
          source: existing?.source ?? 'upload',
          pageCount,
          sizeBytes: data.byteLength,
        });
        sendJson(res, 200, {
          docId: imported.docId,
          title,
          pageCount,
          deduplicated: imported.deduplicated,
          projects: store.listWorkspaceTree(),
        });
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/embedding/test') {
        const body = JSON.parse((await readBody(req)).toString('utf8')) as Partial<EmbeddingSettings>;
        const settings = loadSettings();
        const secrets = loadSecrets();
        const runtime = resolveEmbeddingRuntimeConfig(body, settings.model, (scope) => secrets[scope] ?? null, {
          requireEnabled: false,
        });
        if (!runtime) {
          sendJson(res, 400, { error: '请填写完整的 Embedding 地址、模型名及所需 API Key' });
          return true;
        }
        try {
          const startedAt = Date.now();
          const provider =
            runtime.protocol === 'local-onnx'
              ? new LocalOnnxEmbeddingProvider({
                  model: runtime.model,
                  cacheDir: join(dataDir, 'models', 'onnx'),
                  remoteHost: runtime.remoteHost,
                })
              : new HttpEmbeddingProvider({
                  protocol: runtime.protocol,
                  baseUrl: runtime.baseUrl,
                  model: runtime.model,
                  apiKey: runtime.apiKey,
                });
          const vec = await provider.embedQuery('BabelPaper vector retrieval health check');
          sendJson(res, 200, {
            ok: true,
            dims: vec.length,
            latencyMs: Date.now() - startedAt,
            model: runtime.model,
          });
        } catch (error) {
          sendJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
        }
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/models/fetch') {
        const body = JSON.parse((await readBody(req)).toString('utf8')) as {
          provider?: ProviderId;
          baseUrl?: string;
          keyScope?: string;
        };
        const provider = body.provider;
        if (!provider || !PROVIDERS.has(provider)) {
          sendJson(res, 400, { error: '未知的协议类型' });
          return true;
        }
        const scope = body.keyScope && isValidKeyScope(body.keyScope) ? body.keyScope : provider;
        const apiKey = loadSecrets()[scope];
        if (!apiKey) {
          sendJson(res, 400, { error: '请先保存当前提供商的 API Key 再获取模型列表' });
          return true;
        }
        try {
          const models = await fetchProviderModels({
            provider,
            baseUrl: body.baseUrl?.trim() ?? '',
            apiKey,
          });
          sendJson(res, 200, { models });
        } catch (error) {
          sendJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
        }
        return true;
      }

      if (path.startsWith('/api/web/apikey/')) {
        const scope = decodeURIComponent(path.slice('/api/web/apikey/'.length));
        if (!isValidKeyScope(scope)) {
          sendJson(res, 400, { error: 'Invalid API key scope' });
          return true;
        }
        if (req.method === 'GET') {
          sendJson(res, 200, apiKeyStatus(scope));
          return true;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { key?: string };
          const key = body.key?.trim();
          if (!key) {
            sendJson(res, 400, { error: 'Empty key' });
            return true;
          }
          const secrets = loadSecrets();
          secrets[scope] = key;
          writeJson(secretsPath, secrets);
          await reconfigure();
          sendJson(res, 200, apiKeyStatus(scope));
          return true;
        }
        if (req.method === 'DELETE') {
          const secrets = loadSecrets();
          delete secrets[scope];
          writeJson(secretsPath, secrets);
          await reconfigure();
          sendJson(res, 200, apiKeyStatus(scope));
          return true;
        }
      }

      if (req.method === 'POST' && path === '/api/web/reset-cache') {
        if (harness) {
          const old = harness;
          harness = null;
          agent = null;
          await old.close().catch(() => undefined);
          library?.close();
          library = null;
        }
        // Only reset parsed `.babel` caches inside the managed library; keep managed PDFs, sessions, and Artifacts intact!
        const docsRoot = join(libraryDirFor(currentSimulated), 'docs');
        if (existsSync(docsRoot)) {
          for (const d of readdirSync(docsRoot)) {
            for (const suffix of ['', '-wal', '-shm']) {
              rmSync(join(docsRoot, d, `project.babel${suffix}`), { force: true });
            }
          }
        }
        ensureHarness();
        notifyRestart();
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (req.method === 'GET' && path === '/api/web/engine/events') {
        const clientId = url.searchParams.get('clientId');
        if (!clientId) {
          sendJson(res, 400, { error: 'clientId required' });
          return true;
        }
        const h = ensureHarness();
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const client: HarnessClient = {
          send: (message: EngineMessage) => {
            if (res.writableEnded) return;
            res.write(`data: ${JSON.stringify(message)}\n\n`);
          },
        };
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n');
        }, 25_000);
        const existing = clients.get(clientId);
        if (existing) {
          clearInterval(existing.heartbeat);
          h.disconnect(existing.client);
          existing.res.end();
        }
        clients.set(clientId, { res, client, heartbeat });
        res.write(`event: ready\ndata: ${JSON.stringify({ simulated: currentSimulated })}\n\n`);
        req.on('close', () => {
          clearInterval(heartbeat);
          const current = clients.get(clientId);
          if (current?.res === res) {
            clients.delete(clientId);
            harness?.disconnect(client);
          }
        });
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/engine/open-managed') {
        const clientId = url.searchParams.get('clientId') ?? '';
        const requestId = url.searchParams.get('requestId') ?? 'open-managed';
        const docId = url.searchParams.get('docId') ?? '';
        const entry = clients.get(clientId);
        if (!entry) {
          sendJson(res, 409, { error: 'Engine event stream not connected' });
          return true;
        }
        const { library: lib, store } = ensureAgent();
        const doc = store.getDocument(docId);
        let bytes = lib.readSourcePdf(docId);
        if (doc && !bytes) {
          const safeName = basename(doc.fileName);
          for (const dir of [uploadsDir, papersDir]) {
            const candidate = join(dir, safeName);
            if (existsSync(candidate)) {
              const diskBytes = readFileSync(candidate);
              lib.ensureSourcePdf(docId, diskBytes);
              bytes = diskBytes;
              break;
            }
          }
        }
        if (!doc || !bytes) {
          sendJson(res, 404, { error: 'Managed document not found on disk' });
          return true;
        }
        const envelope: CommandEnvelope = {
          protocolVersion: PROTOCOL_VERSION,
          requestId,
          command: { type: 'openDocument', name: doc.fileName, data: bytes },
        };
        const result = await ensureHarness().dispatch(envelope, entry.client);
        if (result.ok && result.value?.type === 'opened') {
          store.upsertDocument({
            docId: result.value.doc.docId,
            fileName: doc.fileName,
            title: doc.title,
            source: doc.source,
            pageCount: result.value.doc.pageCount,
            sizeBytes: bytes.byteLength,
          });
        }
        sendJson(res, 200, { kind: 'result', result } satisfies EngineMessage);
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/engine/open-paper') {
        const clientId = url.searchParams.get('clientId') ?? '';
        const requestId = url.searchParams.get('requestId') ?? 'open-paper';
        const rawName = url.searchParams.get('name') ?? '';
        const entry = clients.get(clientId);
        if (!entry) {
          sendJson(res, 409, { error: 'Engine event stream not connected' });
          return true;
        }
        const safeName = basename(rawName);
        const uploadPath = resolve(uploadsDir, safeName);
        const samplePath = resolve(papersDir, safeName);
        const full =
          uploadPath.startsWith(uploadsDir) && existsSync(uploadPath)
            ? uploadPath
            : samplePath.startsWith(papersDir) && existsSync(samplePath)
              ? samplePath
              : null;
        if (!full) {
          sendJson(res, 404, { error: `PDF not found: ${safeName}` });
          return true;
        }
        const bytes = readFileSync(full);
        const envelope: CommandEnvelope = {
          protocolVersion: PROTOCOL_VERSION,
          requestId,
          command: { type: 'openDocument', name: safeName, data: bytes },
        };
        const result = await ensureHarness().dispatch(envelope, entry.client);
        if (result.ok && result.value?.type === 'opened') {
          const { library: lib, store } = ensureAgent();
          lib.ensureSourcePdf(result.value.doc.docId, bytes);
          const source = uploadPath === full ? 'upload' : 'sample';
          store.upsertDocument({
            docId: result.value.doc.docId,
            fileName: safeName,
            title: result.value.doc.title || safeName.replace(/\.pdf$/i, ''),
            source,
            pageCount: result.value.doc.pageCount,
            sizeBytes: bytes.byteLength,
          });
        }
        sendJson(res, 200, { kind: 'result', result } satisfies EngineMessage);
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/engine/open') {
        const clientId = url.searchParams.get('clientId') ?? '';
        const requestId = url.searchParams.get('requestId') ?? 'open';
        const name = url.searchParams.get('name') ?? 'document.pdf';
        const entry = clients.get(clientId);
        if (!entry) {
          sendJson(res, 409, { error: 'Engine event stream not connected' });
          return true;
        }
        const bytes = await readBody(req);
        const envelope: CommandEnvelope = {
          protocolVersion: PROTOCOL_VERSION,
          requestId,
          command: { type: 'openDocument', name, data: new Uint8Array(bytes) },
        };
        const result = await ensureHarness().dispatch(envelope, entry.client);
        if (result.ok && result.value?.type === 'opened') {
          const opened = result.value.doc;
          const safeName = basename(name);
          const { library: lib, store } = ensureAgent();
          lib.ensureSourcePdf(opened.docId, new Uint8Array(bytes));
          const isSample = existsSync(join(papersDir, safeName)) && !existsSync(join(uploadsDir, safeName));
          store.upsertDocument({
            docId: opened.docId,
            fileName: safeName,
            title: opened.title,
            source: isSample ? 'sample' : 'upload',
            pageCount: opened.pageCount,
            sizeBytes: bytes.byteLength,
          });
        }
        sendJson(res, 200, { kind: 'result', result } satisfies EngineMessage);
        return true;
      }

      if (path === '/api/web/glossary/global') {
        const { store } = ensureAgent();
        if (req.method === 'GET') {
          const query = url.searchParams.get('q') ?? undefined;
          const domain = url.searchParams.get('domain') ?? undefined;
          const targetLang = url.searchParams.get('targetLang') ?? undefined;
          sendJson(res, 200, {
            entries: store.listGlobalGlossary({ query, domain, targetLang }),
            domains: store.listGlossaryDomains(),
          });
          return true;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as {
            source?: string;
            target?: string;
            domain?: string;
            sourceLang?: string;
            targetLang?: string;
            note?: string;
            id?: string;
            importText?: string;
            format?: 'json' | 'csv' | 'tsv';
            entries?: Array<{
              source: string;
              target: string;
              domain?: string;
              sourceLang?: string;
              targetLang?: string;
              note?: string;
            }>;
          };
          if (typeof body.importText === 'string') {
            const parsed = parseGlossaryImport(body.importText, body.format);
            const merged = store.bulkUpsertGlobalGlossary(
              parsed.entries.map((e) => ({
                ...e,
                domain: e.domain || body.domain || undefined,
                targetLang: e.targetLang || body.targetLang || undefined,
              })),
            );
            sendJson(res, 200, { ...merged, skipped: parsed.skipped, format: parsed.format });
            return true;
          }
          if (Array.isArray(body.entries)) {
            const merged = store.bulkUpsertGlobalGlossary(body.entries);
            sendJson(res, 200, merged);
            return true;
          }
          if (!body.source?.trim() || !body.target?.trim()) {
            sendJson(res, 400, { error: '原文术语和固定译法不能为空' });
            return true;
          }
          sendJson(res, 200, store.upsertGlobalGlossary({
            id: body.id,
            source: body.source,
            target: body.target,
            domain: body.domain,
            sourceLang: body.sourceLang,
            targetLang: body.targetLang,
            note: body.note,
          }));
          return true;
        }
      }

      if (req.method === 'GET' && path === '/api/web/glossary/global/export') {
        const { store } = ensureAgent();
        const format = url.searchParams.get('format') === 'json' ? 'json' : 'csv';
        const domain = url.searchParams.get('domain') ?? undefined;
        const entries = store.listGlobalGlossary({ domain });
        const content = format === 'json' ? exportGlossaryToJson(entries) : exportGlossaryToCsv(entries);
        res.writeHead(200, {
          'Content-Type': format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="babelpaper-glossary.${format}"`,
          'Cache-Control': 'no-store',
        });
        res.end(content);
        return true;
      }

      if (path.startsWith('/api/web/glossary/global/')) {
        const entryId = decodeURIComponent(path.slice('/api/web/glossary/global/'.length));
        if (req.method === 'DELETE' && entryId) {
          const deleted = ensureAgent().store.deleteGlobalGlossary(entryId);
          sendJson(res, 200, { ok: true, deleted });
          return true;
        }
      }

      if (path === '/api/web/research-workspaces') {
        const { store } = ensureAgent();
        if (req.method === 'GET') {
          sendJson(res, 200, { workspaces: store.listResearchWorkspaces() });
          return true;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as {
            id?: string;
            title?: string;
            researchQuestion?: string;
            docIds?: string[];
          };
          const workspace = store.upsertResearchWorkspace({
            id: body.id,
            title: body.title ?? '',
            researchQuestion: body.researchQuestion,
            docIds: Array.isArray(body.docIds) ? body.docIds : [],
          });
          sendJson(res, 200, { workspace, workspaces: store.listResearchWorkspaces() });
          return true;
        }
      }

      if (path.startsWith('/api/web/research-workspaces/')) {
        const wsId = decodeURIComponent(path.slice('/api/web/research-workspaces/'.length));
        if (req.method === 'DELETE' && wsId) {
          const { store } = ensureAgent();
          const deleted = store.deleteResearchWorkspace(wsId);
          sendJson(res, 200, { ok: true, deleted, workspaces: store.listResearchWorkspaces() });
          return true;
        }
      }

      if (path === '/api/web/library/collections') {
        const { store } = ensureAgent();
        if (req.method === 'GET') {
          sendJson(res, 200, { collections: store.listCollections() });
          return true;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as {
            id?: string;
            name?: string;
            parentId?: string | null;
            description?: string;
          };
          const collection = store.upsertCollection({
            id: body.id,
            name: body.name ?? '',
            parentId: body.parentId ?? null,
            description: body.description,
          });
          sendJson(res, 200, { collection, collections: store.listCollections() });
          return true;
        }
      }

      if (path.startsWith('/api/web/library/collections/')) {
        const colId = decodeURIComponent(path.slice('/api/web/library/collections/'.length));
        if (req.method === 'DELETE' && colId) {
          const { store } = ensureAgent();
          const deleted = store.deleteCollection(colId);
          sendJson(res, 200, { ok: true, deleted, collections: store.listCollections(), projects: store.listWorkspaceTree() });
          return true;
        }
      }

      if (req.method === 'GET' && path === '/api/web/library/citations/export') {
        const { library: lib } = ensureAgent();
        const format = url.searchParams.get('format') === 'ris' ? 'ris' : 'bib';
        const docId = url.searchParams.get('docId') ?? undefined;
        const collectionId = url.searchParams.get('collectionId') ?? undefined;
        const exported = lib.exportCitations(format, { docId, collectionId });
        res.writeHead(200, {
          'Content-Type': format === 'ris' ? 'application/x-research-info-systems; charset=utf-8' : 'application/x-bibtex; charset=utf-8',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`,
          'Cache-Control': 'no-store',
        });
        res.end(exported.content);
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/library/citations/import') {
        const { library: lib, store } = ensureAgent();
        const body = JSON.parse((await readBody(req)).toString('utf8')) as {
          content?: string;
          format?: 'bib' | 'ris' | 'xml';
          pdfBaseDir?: string;
          importAttachedPdfs?: boolean;
          collectionName?: string;
        };
        const result = await importCitationLibrary(lib, {
          content: body.content ?? '',
          format: body.format,
          pdfBaseDir: body.pdfBaseDir,
          importAttachedPdfs: body.importAttachedPdfs,
          collectionName: body.collectionName,
        });
        sendJson(res, 200, {
          ...result,
          projects: store.listWorkspaceTree(),
          collections: store.listCollections(),
        });
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/library/folder/inspect') {
        const body = JSON.parse((await readBody(req)).toString('utf8')) as { folderDir?: string };
        if (!body.folderDir?.trim()) {
          sendJson(res, 400, { error: '请提供本地文献目录路径' });
          return true;
        }
        sendJson(res, 200, inspectLocalPdfFolder(body.folderDir.trim()));
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/library/folder/import') {
        const { library: lib, store } = ensureAgent();
        const body = JSON.parse((await readBody(req)).toString('utf8')) as {
          folderDir?: string;
          relPaths?: string[];
          preserveSubfolders?: boolean;
          collectionName?: string;
          enrichFromSiblingCitations?: boolean;
        };
        if (!body.folderDir?.trim()) {
          sendJson(res, 400, { error: '请提供本地文献目录路径' });
          return true;
        }
        const summary = await importLocalPdfFolder(lib, {
          folderDir: body.folderDir.trim(),
          relPaths: body.relPaths,
          preserveSubfolders: body.preserveSubfolders,
          collectionName: body.collectionName,
          enrichFromSiblingCitations: body.enrichFromSiblingCitations,
        });
        sendJson(res, 200, {
          ...summary,
          projects: store.listWorkspaceTree(),
          collections: store.listCollections(),
        });
        return true;
      }

      if (req.method === 'GET' && path === '/api/web/library/zotero/detect') {
        sendJson(res, 200, { dirs: detectDefaultZoteroDirs() });
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/library/zotero/inspect') {
        const body = JSON.parse((await readBody(req)).toString('utf8')) as { zoteroDir?: string };
        if (!body.zoteroDir?.trim()) {
          sendJson(res, 400, { error: '请提供本机 Zotero 数据目录路径' });
          return true;
        }
        sendJson(res, 200, inspectZoteroLibrary(body.zoteroDir.trim()));
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/library/zotero/import') {
        const { library: lib, store } = ensureAgent();
        const body = JSON.parse((await readBody(req)).toString('utf8')) as {
          zoteroDir?: string;
          itemKeys?: string[];
          collectionKey?: string;
          preserveCollections?: boolean;
        };
        if (!body.zoteroDir?.trim()) {
          sendJson(res, 400, { error: '请提供本机 Zotero 数据目录路径' });
          return true;
        }
        const summary = await importFromZotero(lib, body.zoteroDir.trim(), {
          itemKeys: body.itemKeys,
          collectionKey: body.collectionKey,
          preserveCollections: body.preserveCollections,
        });
        sendJson(res, 200, {
          ...summary,
          projects: store.listWorkspaceTree(),
          collections: store.listCollections(),
        });
        return true;
      }

      if (req.method === 'POST' && path === '/api/web/engine/command') {
        const clientId = url.searchParams.get('clientId') ?? '';
        const entry = clients.get(clientId);
        if (!entry) {
          sendJson(res, 409, { error: 'Engine event stream not connected' });
          return true;
        }
        const envelope = JSON.parse((await readBody(req)).toString('utf8')) as CommandEnvelope;
        const result = await ensureHarness().dispatch(envelope, entry.client);
        sendJson(res, 200, { kind: 'result', result } satisfies EngineMessage);
        return true;
      }

      sendJson(res, 404, { error: 'Unknown web API endpoint' });
      return true;
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      return true;
    }
  };

  return {
    name: 'babelpaper-web-dev-engine',
    configureServer(server: ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        void handleRequest(req, res).then((handled) => {
          if (!handled) next();
        });
      });
      server.httpServer?.once('close', () => {
        for (const entry of clients.values()) {
          clearInterval(entry.heartbeat);
          entry.res.end();
        }
        clients.clear();
        agent = null;
        void harness?.close().catch(() => undefined).finally(() => {
          library?.close();
          library = null;
        });
      });
    },
  };
}
