/**
 * Localhost-only, token-authenticated HTTP/SSE bridge inside the Electron engine
 * utilityProcess.
 *
 * Exposes the exact same `/api/web/...` endpoints as `webDevPlugin.ts` (Managed
 * Library CRUD, HTTP 206 byte-range PDF streaming, persistent FTS5 + symbol
 * search, Document Agent SSE runs, multimodal attachment uploads/downloads, and
 * Markdown bundle export) so packaged desktop builds share 100% feature parity
 * with the browser dev server while keeping API keys strictly inside the engine.
 */

import { randomBytes } from 'node:crypto';
import { closeSync, createReadStream, existsSync, openSync, readSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { PROTOCOL_VERSION } from '@babelpaper/core';
import {
  DocumentAgent,
  DocumentHarness,
  ManagedLibrary,
  ProjectStore,
  SearchIndex,
  buildPrintablePagesFromBlocks,
  buildPrintableTranslationHtml,
  detectDefaultZoteroDirs,
  enrichAcademicMetadata,
  exportAnnotatedPdfBytes,
  exportGlossaryToCsv,
  exportGlossaryToJson,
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
  type MemoryLayer,
  type PdfExportMode,
  type PresentationTheme,
  type SaveCustomSkillInput,
  type UpsertMemoryInput,
} from '@babelpaper/engine';

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range, X-Babel-Token',
  'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Length, Content-Disposition',
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** True HTTP 206 byte-range streaming for giant PDFs inside Electron pdf.js. */
function servePdfWithRange(req: IncomingMessage, res: ServerResponse, filePath: string): void {
  const size = statSync(filePath).size;
  const rangeHeader = req.headers.range;
  const baseHeaders: Record<string, string> = {
    ...CORS_HEADERS,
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

export interface LocalApiHandle {
  baseUrl: string;
  token: string;
  close(): Promise<void>;
}

export async function startLocalApiServer(deps: {
  harness: DocumentHarness;
  library: ManagedLibrary;
  agent: DocumentAgent;
}): Promise<LocalApiHandle> {
  const { harness, library, agent } = deps;
  const store = library.store;
  const token = randomBytes(32).toString('hex');

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const providedToken = String(req.headers['x-babel-token'] ?? url.searchParams.get('token') ?? '');
    if (providedToken !== token) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    const path = url.pathname;
    try {
      // ------------------------------------------------ Managed Library APIs

      if (req.method === 'GET' && path === '/api/web/library/stats') {
        sendJson(res, 200, library.getStats());
        return;
      }

      if (req.method === 'GET' && path === '/api/web/library/search') {
        const q = url.searchParams.get('q') ?? '';
        const modeParam = url.searchParams.get('mode');
        const mode = modeParam === 'exact' || modeParam === 'symbol' ? modeParam : 'auto';
        const limit = Math.max(1, Math.min(80, Number(url.searchParams.get('limit') ?? 30)));
        const tag = url.searchParams.get('tag') ?? undefined;
        const result = await library.searchLibraryHybrid(q, {
          mode,
          maxResults: limit,
          tag,
          embeddingProvider: harness.getEmbeddingProvider(),
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && path === '/api/web/library/import') {
        const rawName = basename(url.searchParams.get('name') ?? 'document.pdf') || 'document.pdf';
        const fileName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
        const data = new Uint8Array(await readBody(req));
        if (data.byteLength === 0) {
          sendJson(res, 400, { error: 'Empty PDF payload' });
          return;
        }
        const imported = library.importPdfBytes(data);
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
        return;
      }

      if (req.method === 'GET' && path === '/api/web/workspace') {
        sendJson(res, 200, { projects: store.listWorkspaceTree() });
        return;
      }

      if (path.startsWith('/api/web/workspace/')) {
        const parts = path.slice('/api/web/workspace/'.length).split('/');
        const docId = decodeURIComponent(parts[0] ?? '');
        const sub = parts[1] ?? '';

        if ((req.method === 'GET' || req.method === 'HEAD') && sub === 'pdf') {
          const pdfPath = library.sourcePdfPath(docId);
          if (!existsSync(pdfPath)) {
            sendJson(res, 404, { error: 'Managed PDF not found' });
            return;
          }
          servePdfWithRange(req, res, pdfPath);
          return;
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
          const activeSession = harness.getSession(docId);
          let title = docMeta?.title ?? docId;
          let fileName = docMeta?.fileName ?? `${docId}.pdf`;
          let totalPages = docMeta?.pageCount ?? 0;
          let blocks: import('@babelpaper/core').Block[] = [];
          const segmentsByNodeId = new Map<string, readonly import('@babelpaper/core').Segment[]>();
          const figureImagesByNodeId = new Map<string, string>();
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

            // Embed cropped original figures/tables/formulas (capped at 24 crops for fast responsive PDF printing).
            const pageDims = new Map(snap.pages.map((p) => [p.index, p]));
            let cropped = 0;
            for (const b of blocks) {
              if (cropped >= 24) break;
              if (pageFilter && !pageFilter.has(b.pageIndex)) continue;
              if (b.kind !== 'figure' && b.kind !== 'table' && b.kind !== 'equation') continue;
              const pageInfo = pageDims.get(b.pageIndex);
              if (!pageInfo || pageInfo.width <= 0 || pageInfo.height <= 0) continue;
              const [bx0, by0, bx1, by1] = b.bbox;
              const x0 = Math.max(0, Math.min(1, bx0 / pageInfo.width));
              const y0 = Math.max(0, Math.min(1, by0 / pageInfo.height));
              const x1 = Math.max(x0 + 0.02, Math.min(1, bx1 / pageInfo.width));
              const y1 = Math.max(y0 + 0.02, Math.min(1, by1 / pageInfo.height));
              try {
                const img = await activeSession.previewPageImage(b.pageIndex, [x0, y0, x1, y1]);
                if (img?.data) {
                  figureImagesByNodeId.set(b.id, `data:${img.mimeType || 'image/png'};base64,${img.data}`);
                  cropped++;
                }
              } catch {
                // Skip figure crop failure cleanly.
              }
            }
          } else {
            const dbFile = join(library.docDir(docId), 'project.babel');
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
            figureImagesByNodeId,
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
            ...CORS_HEADERS,
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(html);
          return;
        }

        if (req.method === 'GET' && sub === 'export') {
          let glossary: Array<{ source: string; target: string }> = [];
          let annotations: Array<{ quote: string; note?: string; pageIndex?: number }> = [];
          const activeSession = harness.getSession(docId);
          if (activeSession) {
            const snap = activeSession.snapshot();
            glossary = snap.glossary.map((g) => ({ source: g.source, target: g.target }));
            annotations = snap.annotations.map((a) => ({
              quote: a.quote,
              note: a.note,
              pageIndex: activeSession.getBlock(a.nodeId)?.pageIndex,
            }));
          } else {
            const dbFile = join(library.docDir(docId), 'project.babel');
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
          const bundle = library.buildMarkdownBundle(docId, { glossary, annotations });
          if (!bundle) {
            sendJson(res, 404, { error: 'Document not found in managed library' });
            return;
          }
          res.writeHead(200, {
            ...CORS_HEADERS,
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(bundle.fileName)}`,
            'Cache-Control': 'no-store',
          });
          res.end(bundle.markdown);
          return;
        }

        if (req.method === 'GET' && sub === 'annotated-pdf') {
          const pdfBytes = library.readSourcePdf(docId);
          if (!pdfBytes) {
            sendJson(res, 404, { error: '原 PDF 文件不存在' });
            return;
          }
          const docMeta = store.getDocument(docId);
          let blocksMap: Record<string, import('@babelpaper/core').Block> = {};
          let translationsMap: Record<string, { segments: readonly import('@babelpaper/core').Segment[] }> = {};
          let annotationsList: import('@babelpaper/core').Annotation[] = [];

          const activeSession = harness.getSession(docId);
          if (activeSession) {
            const snap = activeSession.snapshot();
            blocksMap = Object.fromEntries(snap.pageBlocks.flatMap((b) => b ?? []).map((b) => [b.id, b]));
            translationsMap = snap.translations;
            annotationsList = snap.annotations;
          } else {
            const dbFile = library.projectDbPath(docId);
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
            ...CORS_HEADERS,
            'Content-Type': 'application/pdf',
            'Content-Length': String(outBytes.byteLength),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${baseTitle}-annotated.pdf`)}`,
            'Cache-Control': 'no-store',
          });
          res.end(Buffer.from(outBytes));
          return;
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
          return;
        }

        if (req.method === 'POST' && sub === 'enrich-metadata') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as {
            doi?: string;
            arxivId?: string;
            title?: string;
          };
          const docMeta = store.getDocument(docId);
          let leadingText = '';
          const activeSession = harness.getSession(docId);
          if (activeSession) {
            const p0 = await activeSession.getPageText(0).catch(() => '');
            const p1 = activeSession.info.pageCount > 1 ? await activeSession.getPageText(1).catch(() => '') : '';
            leadingText = `${p0}\n${p1}`;
          } else {
            const idxPath = join(library.docDir(docId), 'search.sqlite');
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
              fetch: harness.getSearchConfig()?.fetch,
              semanticScholarApiKey: harness.getSearchConfig()?.apiKeys?.semantic_scholar,
            },
          );
          if (!enriched) {
            sendJson(res, 404, { error: '未在 Crossref / arXiv / OpenAlex 找到匹配文献元数据，请尝试手动填写 DOI 或 arXiv ID' });
            return;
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
          return;
        }

        if (req.method === 'DELETE' && !sub) {
          const purge = url.searchParams.get('purge') === '1';
          if (purge && harness.getSession(docId)) {
            await harness.dispatch(
              { protocolVersion: PROTOCOL_VERSION, requestId: `purge-${Date.now()}`, command: { type: 'closeDocument', docId } },
              { send() {} },
            );
          }
          library.removeDocument(docId, purge);
          sendJson(res, 200, { projects: store.listWorkspaceTree(), purged: purge });
          return;
        }
      }

      // -------------------------------------------- Long-doc on-demand APIs

      if (path.startsWith('/api/web/doc/')) {
        const rest = path.slice('/api/web/doc/'.length).split('/');
        const docId = decodeURIComponent(rest[0] ?? '');
        const action = rest[1] ?? '';
        const session = harness.getSession(docId);
        if (!session) {
          sendJson(res, 404, { error: 'Document session not open' });
          return;
        }
        if (req.method === 'POST' && action === 'prioritize') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { pageIndex?: number };
          const pageIndex = Math.trunc(Number(body.pageIndex ?? 0));
          session.prioritizePage(pageIndex);
          sendJson(res, 200, { ok: true, pageIndex });
          return;
        }
        if (req.method === 'POST' && action === 'translate-pages') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { pages?: number[] };
          const pages = Array.isArray(body.pages) ? body.pages.map((n) => Math.trunc(Number(n))) : [];
          const result = await session.translatePages(pages, 'visible');
          sendJson(res, 200, result);
          return;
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
          return;
        }
        if (req.method === 'GET' && action === 'stats') {
          sendJson(res, 200, session.getStats());
          return;
        }
        if (action === 'vector-index') {
          if (req.method === 'GET') {
            sendJson(res, 200, session.getVectorIndexStatus());
            return;
          }
          if (req.method === 'POST') {
            const body = JSON.parse((await readBody(req)).toString('utf8')) as {
              action?: 'start' | 'rebuild' | 'cancel' | 'clear';
            };
            const act = body.action ?? 'start';
            if (act === 'cancel') {
              sendJson(res, 200, session.cancelVectorIndexing());
            } else if (act === 'clear') {
              sendJson(res, 200, session.clearVectorIndex());
            } else {
              sendJson(res, 200, session.startFullVectorIndexing({ forceRebuild: act === 'rebuild' }));
            }
            return;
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
          return;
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
            ...CORS_HEADERS,
            'Content-Type': rendered.mimeType || 'image/png',
            'Content-Length': String(png.byteLength),
            'Cache-Control': 'private, max-age=300',
          });
          res.end(png);
          return;
        }
      }

      // ------------------------------------------------ Document Agent APIs

      if (path === '/api/web/agent/sessions') {
        if (req.method === 'GET') {
          const docId = url.searchParams.get('docId') ?? '';
          sendJson(res, 200, { sessions: docId ? store.listSessions(docId) : [] });
          return;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { docId?: string; title?: string };
          if (!body.docId) {
            sendJson(res, 400, { error: 'docId required' });
            return;
          }
          const session = store.createSession(body.docId, body.title?.trim() || '新对话');
          sendJson(res, 200, { session });
          return;
        }
      }

      if (path.startsWith('/api/web/agent/sessions/')) {
        const parts = path.slice('/api/web/agent/sessions/'.length).split('/');
        const sessionId = decodeURIComponent(parts[0] ?? '');
        const sub = parts[1] ?? '';

        if (req.method === 'DELETE' && !sub) {
          store.deleteSession(sessionId);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (req.method === 'GET' && sub === 'messages') {
          sendJson(res, 200, { messages: store.listMessages(sessionId) });
          return;
        }
        if (req.method === 'POST' && sub === 'run') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as Omit<AgentRunRequest, 'sessionId'>;
          if (!body.docId || !body.prompt?.trim()) {
            sendJson(res, 400, { error: 'docId and prompt required' });
            return;
          }
          res.writeHead(200, {
            ...CORS_HEADERS,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
          let activeRunId: string | null = null;
          req.on('close', () => {
            if (activeRunId && !res.writableEnded) agent.cancelRun(activeRunId);
          });
          try {
            await agent.run(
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
          return;
        }
      }

      if (req.method === 'POST' && path.startsWith('/api/web/agent/runs/') && path.endsWith('/cancel')) {
        const runId = decodeURIComponent(path.slice('/api/web/agent/runs/'.length, -'/cancel'.length));
        sendJson(res, 200, { cancelled: agent.cancelRun(runId) });
        return;
      }

      if (req.method === 'GET' && path === '/api/web/agent/artifacts') {
        const docId = url.searchParams.get('docId') ?? '';
        sendJson(res, 200, { artifacts: docId ? store.listArtifacts(docId) : [] });
        return;
      }

      if (path.startsWith('/api/web/agent/artifacts/')) {
        const rest = path.slice('/api/web/agent/artifacts/'.length).split('/');
        const artifactId = decodeURIComponent(rest[0] ?? '');
        const sub = rest[1] ?? '';
        if (req.method === 'GET' && sub === 'pptx') {
          const rawTheme = url.searchParams.get('theme');
          const themeOverride: PresentationTheme | undefined =
            rawTheme === 'academic' || rawTheme === 'dark' || rawTheme === 'minimal' ? rawTheme : undefined;
          const exported = await agent.exportArtifactToPptx(artifactId, themeOverride);
          res.writeHead(200, {
            ...CORS_HEADERS,
            'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`,
            'Content-Length': String(exported.buffer.byteLength),
            'Cache-Control': 'no-store',
          });
          res.end(Buffer.from(exported.buffer));
          return;
        }
        if (req.method === 'DELETE' && !sub) {
          store.deleteArtifact(artifactId);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // ------------------------------------------- 3-Layer Memory Engine APIs

      if (path === '/api/web/agent/memories') {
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
          return;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as UpsertMemoryInput;
          const memory = store.memory.upsert({
            ...body,
            source: body.source ?? 'user',
          });
          sendJson(res, 200, { memory });
          return;
        }
      }

      if (path.startsWith('/api/web/agent/memories/')) {
        const memoryId = decodeURIComponent(path.slice('/api/web/agent/memories/'.length));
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
            return;
          }
          sendJson(res, 200, { memory: updated });
          return;
        }
        if (req.method === 'DELETE') {
          sendJson(res, 200, { deleted: store.memory.delete(memoryId) });
          return;
        }
      }

      // -------------------------------------- Progressive Disclosure Skills API

      if (path === '/api/web/agent/skills') {
        if (req.method === 'GET') {
          sendJson(res, 200, { skills: agent.skills.listDefinitions() });
          return;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as SaveCustomSkillInput;
          const skill = agent.skills.saveCustomSkill(body);
          sendJson(res, 200, { skill, skills: agent.skills.listDefinitions() });
          return;
        }
      }

      if (path.startsWith('/api/web/agent/skills/')) {
        const skillId = decodeURIComponent(path.slice('/api/web/agent/skills/'.length));
        if (req.method === 'PATCH') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { enabled?: boolean };
          const updated = agent.skills.setSkillEnabled(skillId, Boolean(body.enabled));
          if (!updated) {
            sendJson(res, 404, { error: 'Skill not found' });
            return;
          }
          sendJson(res, 200, { skill: updated, skills: agent.skills.listDefinitions() });
          return;
        }
        if (req.method === 'DELETE') {
          const deleted = agent.skills.deleteCustomSkill(skillId);
          sendJson(res, 200, { deleted, skills: agent.skills.listDefinitions() });
          return;
        }
      }

      if (path === '/api/web/agent/attachments') {
        if (req.method === 'GET') {
          const docId = url.searchParams.get('docId') ?? '';
          const sessionId = url.searchParams.get('sessionId') ?? undefined;
          sendJson(res, 200, { attachments: docId ? store.listAttachments(docId, sessionId) : [] });
          return;
        }
        if (req.method === 'POST') {
          const docId = url.searchParams.get('docId') ?? '';
          const sessionId = url.searchParams.get('sessionId') || null;
          const fileName = basename(url.searchParams.get('name') ?? `upload-${Date.now()}.bin`);
          const mimeType = String(req.headers['content-type'] ?? 'application/octet-stream');
          if (!docId) {
            sendJson(res, 400, { error: 'docId required' });
            return;
          }
          const raw = await readBody(req);
          if (raw.byteLength === 0) {
            sendJson(res, 400, { error: '上传文件为空' });
            return;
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
          const filePath = library.saveAttachmentFile(docId, attId, fileName, bytes);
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
          return;
        }
      }

      if (path.startsWith('/api/web/agent/attachments/')) {
        const rest = path.slice('/api/web/agent/attachments/'.length).split('/');
        const attachmentId = decodeURIComponent(rest[0] ?? '');
        const sub = rest[1] ?? '';
        if (req.method === 'GET' && sub === 'file') {
          const att = store.getAttachment(attachmentId);
          if (!att) {
            sendJson(res, 404, { error: 'Attachment not found' });
            return;
          }
          const bytes = library.readAttachmentFile(att.docId, att.filePath);
          if (!bytes) {
            sendJson(res, 404, { error: 'Attachment file missing on disk' });
            return;
          }
          res.writeHead(200, {
            ...CORS_HEADERS,
            'Content-Type': att.mimeType || 'application/octet-stream',
            'Content-Length': String(bytes.byteLength),
            'Cache-Control': 'private, max-age=300',
          });
          res.end(Buffer.from(bytes));
          return;
        }
        if (req.method === 'DELETE' && !sub) {
          store.deleteAttachment(attachmentId);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      if (path === '/api/web/glossary/global') {
        if (req.method === 'GET') {
          const query = url.searchParams.get('q') ?? undefined;
          const domain = url.searchParams.get('domain') ?? undefined;
          const targetLang = url.searchParams.get('targetLang') ?? undefined;
          sendJson(res, 200, {
            entries: store.listGlobalGlossary({ query, domain, targetLang }),
            domains: store.listGlossaryDomains(),
          });
          return;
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
            return;
          }
          if (Array.isArray(body.entries)) {
            const merged = store.bulkUpsertGlobalGlossary(body.entries);
            sendJson(res, 200, merged);
            return;
          }
          if (!body.source?.trim() || !body.target?.trim()) {
            sendJson(res, 400, { error: '原文术语和固定译法不能为空' });
            return;
          }
          const result = store.upsertGlobalGlossary({
            id: body.id,
            source: body.source,
            target: body.target,
            domain: body.domain,
            sourceLang: body.sourceLang,
            targetLang: body.targetLang,
            note: body.note,
          });
          sendJson(res, 200, result);
          return;
        }
      }

      if (req.method === 'GET' && path === '/api/web/glossary/global/export') {
        const format = url.searchParams.get('format') === 'json' ? 'json' : 'csv';
        const domain = url.searchParams.get('domain') ?? undefined;
        const entries = store.listGlobalGlossary({ domain });
        const content = format === 'json' ? exportGlossaryToJson(entries) : exportGlossaryToCsv(entries);
        res.writeHead(200, {
          ...CORS_HEADERS,
          'Content-Type': format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="babelpaper-glossary.${format}"`,
          'Cache-Control': 'no-store',
        });
        res.end(content);
        return;
      }

      if (path.startsWith('/api/web/glossary/global/')) {
        const entryId = decodeURIComponent(path.slice('/api/web/glossary/global/'.length));
        if (req.method === 'DELETE' && entryId) {
          const deleted = store.deleteGlobalGlossary(entryId);
          sendJson(res, 200, { ok: true, deleted });
          return;
        }
      }

      // ------------------------------ Collections, BibTeX/RIS & Local Zotero

      if (path === '/api/web/research-workspaces') {
        if (req.method === 'GET') {
          sendJson(res, 200, { workspaces: store.listResearchWorkspaces() });
          return;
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
          return;
        }
      }

      if (path.startsWith('/api/web/research-workspaces/')) {
        const wsId = decodeURIComponent(path.slice('/api/web/research-workspaces/'.length));
        if (req.method === 'DELETE' && wsId) {
          const deleted = store.deleteResearchWorkspace(wsId);
          sendJson(res, 200, { ok: true, deleted, workspaces: store.listResearchWorkspaces() });
          return;
        }
      }

      if (path === '/api/web/library/collections') {
        if (req.method === 'GET') {
          sendJson(res, 200, { collections: store.listCollections() });
          return;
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
          return;
        }
      }

      if (path.startsWith('/api/web/library/collections/')) {
        const colId = decodeURIComponent(path.slice('/api/web/library/collections/'.length));
        if (req.method === 'DELETE' && colId) {
          const deleted = store.deleteCollection(colId);
          sendJson(res, 200, { ok: true, deleted, collections: store.listCollections(), projects: store.listWorkspaceTree() });
          return;
        }
      }

      if (req.method === 'GET' && path === '/api/web/library/citations/export') {
        const format = url.searchParams.get('format') === 'ris' ? 'ris' : 'bib';
        const docId = url.searchParams.get('docId') ?? undefined;
        const collectionId = url.searchParams.get('collectionId') ?? undefined;
        const exported = library.exportCitations(format, { docId, collectionId });
        res.writeHead(200, {
          ...CORS_HEADERS,
          'Content-Type': format === 'ris' ? 'application/x-research-info-systems; charset=utf-8' : 'application/x-bibtex; charset=utf-8',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`,
          'Cache-Control': 'no-store',
        });
        res.end(exported.content);
        return;
      }

      if (req.method === 'POST' && path === '/api/web/library/citations/import') {
        const body = JSON.parse((await readBody(req)).toString('utf8')) as {
          content?: string;
          format?: 'bib' | 'ris' | 'xml';
          pdfBaseDir?: string;
          importAttachedPdfs?: boolean;
          collectionName?: string;
        };
        const result = await importCitationLibrary(library, {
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
        return;
      }

      if (req.method === 'POST' && path === '/api/web/library/folder/inspect') {
        const body = JSON.parse((await readBody(req)).toString('utf8')) as { folderDir?: string };
        if (!body.folderDir?.trim()) {
          sendJson(res, 400, { error: '请提供本地文献目录路径' });
          return;
        }
        sendJson(res, 200, inspectLocalPdfFolder(body.folderDir.trim()));
        return;
      }

      if (req.method === 'POST' && path === '/api/web/library/folder/import') {
        const body = JSON.parse((await readBody(req)).toString('utf8')) as {
          folderDir?: string;
          relPaths?: string[];
          preserveSubfolders?: boolean;
          collectionName?: string;
          enrichFromSiblingCitations?: boolean;
        };
        if (!body.folderDir?.trim()) {
          sendJson(res, 400, { error: '请提供本地文献目录路径' });
          return;
        }
        const summary = await importLocalPdfFolder(library, {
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
        return;
      }

      if (req.method === 'GET' && path === '/api/web/library/zotero/detect') {
        sendJson(res, 200, { dirs: detectDefaultZoteroDirs() });
        return;
      }

      if (req.method === 'POST' && path === '/api/web/library/zotero/inspect') {
        const body = JSON.parse((await readBody(req)).toString('utf8')) as { zoteroDir?: string };
        if (!body.zoteroDir?.trim()) {
          sendJson(res, 400, { error: '请提供本机 Zotero 数据目录路径' });
          return;
        }
        sendJson(res, 200, inspectZoteroLibrary(body.zoteroDir.trim()));
        return;
      }

      if (req.method === 'POST' && path === '/api/web/library/zotero/import') {
        const body = JSON.parse((await readBody(req)).toString('utf8')) as {
          zoteroDir?: string;
          itemKeys?: string[];
          collectionKey?: string;
          preserveCollections?: boolean;
        };
        if (!body.zoteroDir?.trim()) {
          sendJson(res, 400, { error: '请提供本机 Zotero 数据目录路径' });
          return;
        }
        const summary = await importFromZotero(library, body.zoteroDir.trim(), {
          itemKeys: body.itemKeys,
          collectionKey: body.collectionKey,
          preserveCollections: body.preserveCollections,
        });
        sendJson(res, 200, {
          ...summary,
          projects: store.listWorkspaceTree(),
          collections: store.listCollections(),
        });
        return;
      }

      sendJson(res, 404, { error: `Unknown local API route: ${path}` });
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  };

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
