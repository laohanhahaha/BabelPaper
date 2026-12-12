/**
 * Document state: what the engine has told us about the open PDF.
 * Engine events are buffered and applied once per animation frame so a
 * burst of streamed segments causes a single render.
 */

import { create } from 'zustand';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  isTranslatable,
  type Block,
  type BlockState,
  type DocumentInfo,
  type EngineClient,
  type EngineEvent,
  type ErrorCode,
  type NodeId,
  type OutlineEntry,
  type PageInfo,
  type ReferenceEntry,
  type Segment,
  type UsageTotals,
  type GlossaryEntry,
  targetPlanKey,
  type TargetLayoutPlan,
  type PageQuality,
  type SessionActivity,
  type VisualReviewReport,
} from '@babelpaper/core';
import type { OpenedFile } from '../../../shared/ipc';
import { clearRasterCache, loadPdf } from '../pdf/pdfRender';
import { receiveAnnotations, useAnnotationStore } from './annotationStore';
import { scrollQuietIn } from '../controllers/interaction';

export interface Translation {
  state: BlockState;
  segments: Segment[];
  /** Revision the segments belong to, for engines that version translations. */
  revisionId?: string;
  activeRevisionId?: string;
  candidateRevisionId?: string;
  candidateSegments?: Segment[];
}

export interface EngineNotice {
  id: number;
  code: ErrorCode;
  message: string;
  nodeId?: NodeId;
  /** Blocking notices (auth, quota) pause translation and show a banner. */
  blocking: boolean;
}

export interface DocumentState {
  engine: EngineClient | null;
  file: OpenedFile | null;
  pdf: PDFDocumentProxy | null;
  rasterReadyPages: ReadonlySet<number>;
  doc: DocumentInfo | null;
  pages: PageInfo[];
  /** Blocks per page in reading order; `undefined` until the page is analysed. */
  pageBlocks: (Block[] | undefined)[];
  blocks: Record<NodeId, Block>;
  translations: Record<NodeId, Translation>;
  /** Bumped whenever a page's blocks or translations change; drives layout caches. */
  pageVersions: number[];
  outline: OutlineEntry[];
  references: ReferenceEntry[];
  glossary: GlossaryEntry[];
  targetLayouts: Record<string, TargetLayoutPlan>;
  visualReviews: VisualReviewReport[];
  pageQualities: (PageQuality | null)[];
  analyzed: boolean;
  usage: UsageTotals;
  activity: SessionActivity | null;
  notices: EngineNotice[];
  loading: boolean;
  loadError: string | null;
  passwordPrompt: { file: OpenedFile; wrongPassword: boolean } | null;

  setEngine(engine: EngineClient): void;
  openFile(file: OpenedFile): Promise<string | null>;
  closeFile(): Promise<void>;
  markRasterReady(pdf: PDFDocumentProxy, pageIndex: number): void;
  dismissNotice(id: number): void;
  dismissPasswordPrompt(): void;
}

let pending: EngineEvent[] = [];
let frame = 0;
let noticeId = 1;
let unsubscribe: (() => void) | null = null;
let deferredLayouts = new Map<string, EngineEvent>();
let layoutTimer: ReturnType<typeof setTimeout> | null = null;

function enqueueEvent(event: EngineEvent): void {
  if (event.type === 'targetLayoutReady' && scrollQuietIn() > 0) {
    deferredLayouts.set(targetPlanKey(event.plan.pageIndex, event.plan.mode), event);
    if (!layoutTimer) layoutTimer = setTimeout(releaseLayouts, scrollQuietIn());
    return;
  }
  pending.push(event);
  if (!frame) frame = requestAnimationFrame(flush);
}

function releaseLayouts(): void {
  layoutTimer = null;
  if (scrollQuietIn() > 0) { layoutTimer = setTimeout(releaseLayouts, scrollQuietIn()); return; }
  for (const event of deferredLayouts.values()) enqueueEvent(event);
  deferredLayouts.clear();
}

const BLOCKING: ReadonlySet<ErrorCode> = new Set(['auth', 'quota']);

export const useDocumentStore = create<DocumentState>((set, get) => ({
  engine: null,
  file: null,
  pdf: null,
  rasterReadyPages: new Set(),
  doc: null,
  pages: [],
  pageBlocks: [],
  blocks: {},
  translations: {},
  pageVersions: [],
  outline: [],
  references: [],
  glossary: [],
  targetLayouts: {},
  visualReviews: [],
  pageQualities: [],
  analyzed: false,
  usage: { inputTokens: 0, outputTokens: 0 },
  activity: null,
  notices: [],
  loading: false,
  loadError: null,
  passwordPrompt: null,

  setEngine(engine) {
    unsubscribe?.();
    unsubscribe = engine.subscribe((event) => {
      receiveAnnotations(event, engine);
      if (pending.length >= 2048 && engine.refreshSnapshot && event.type !== 'snapshotRestored') {
        pending = [];
        void engine.refreshSnapshot().catch((error: unknown) => enqueueEvent({ type: 'error', code: 'internal', message: `恢复最新工程状态失败：${String(error)}`, retryable: true }));
        return;
      }
      enqueueEvent(event);
    });
    set({ engine });
  },

  markRasterReady(pdf, pageIndex) {
    if (get().pdf !== pdf || get().rasterReadyPages.has(pageIndex)) return;
    set((s) => ({ rasterReadyPages: new Set([...s.rasterReadyPages, pageIndex]) }));
  },

  async openFile(file) {
    const { engine } = get();
    if (!engine) throw new Error('engine not initialised');
    await get().closeFile();
    set({ loading: true, loadError: null, passwordPrompt: null, file, rasterReadyPages: new Set() });
    try {
      const pdf = await loadPdf(file.url ? { url: file.url } : file.data, file.password);
      set({ pdf });
      // The engine emits `documentOpened` (pages) and then streams page layouts.
      const info = await engine.openDocument({
        path: file.path,
        data: file.data,
        managedDocId: file.managedDocId,
        password: file.password,
      });
      return info.docId;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('PDF_PASSWORD_REQUIRED') || msg.includes('PDF_PASSWORD_INCORRECT')) {
        set({
          loading: false,
          loadError: null,
          file: null,
          pdf: null,
          passwordPrompt: {
            file,
            wrongPassword: msg.includes('PDF_PASSWORD_INCORRECT'),
          },
        });
        return null;
      }
      set({ loading: false, loadError: msg, file: null, pdf: null });
      return null;
    }
  },

  async closeFile() {
    const { engine, doc, pdf } = get();
    if (engine && doc) await engine.closeDocument(doc.docId);
    if (pdf) { clearRasterCache(pdf); void pdf.loadingTask.destroy(); }
    pending = [];
    deferredLayouts.clear();
    if (layoutTimer) clearTimeout(layoutTimer);
    layoutTimer = null;
    useAnnotationStore.getState().load(null);
    set({
      file: null,
      pdf: null,
      rasterReadyPages: new Set(),
      doc: null,
      pages: [],
      pageBlocks: [],
      blocks: {},
      translations: {},
      pageVersions: [],
      outline: [],
      references: [],
      glossary: [],
      targetLayouts: {},
      visualReviews: [],
      pageQualities: [],
      analyzed: false,
      usage: { inputTokens: 0, outputTokens: 0 },
      activity: null,
      notices: [],
      loading: false,
    });
  },

  dismissNotice(id) {
    set((s) => ({ notices: s.notices.filter((n) => n.id !== id) }));
  },

  dismissPasswordPrompt() {
    set({ passwordPrompt: null });
  },
}));

function flush(): void {
  frame = 0;
  // Bound work per frame; never drop committed domain events during a burst.
  const events = pending.splice(0, 96);
  if (events.length === 0) return;
  useDocumentStore.setState((state) => applyEvents(state, events));
  if (pending.length) frame = requestAnimationFrame(flush);
}

/** Pure reducer over a batch of events; exported for tests. */
export function applyEvents(state: DocumentState, events: readonly EngineEvent[]): Partial<DocumentState> {
  let next: Partial<DocumentState> = {};
  const docId = state.doc?.docId;
  let blocks = state.blocks;
  let translations = state.translations;
  let pageBlocks = state.pageBlocks;
  let pageVersions = state.pageVersions;
  let notices = state.notices;
  const touchedPages = new Set<number>();

  const copyTranslations = () => {
    if (translations === state.translations) translations = { ...translations };
  };

  for (const event of events) {
    if (event.type === 'snapshotRestored') {
      const s = event.snapshot;
      next = { ...next, doc: s.doc, pages: s.pages, outline: s.outline, references: s.references, analyzed: s.analyzed,
        usage: s.usage, glossary: s.glossary, targetLayouts: Object.fromEntries(s.targetLayouts.map((p) => [targetPlanKey(p.pageIndex, p.mode), p])),
        pageQualities: s.pageQualities, visualReviews: s.visualReviews ?? [], activity: s.activity ?? null, loading: false };
      pageBlocks = s.pageBlocks.map((b) => b ?? undefined);
      pageVersions = s.pages.map((p) => (state.pageVersions[p.index] ?? 0) + 1);
      blocks = Object.fromEntries(s.pageBlocks.flatMap((b) => b ?? []).map((b) => [b.id, b]));
      translations = s.translations;
      continue;
    }
    if (event.type === 'documentOpened') {
      next = {
        ...next,
        doc: event.doc,
        pages: event.pages,
        pageBlocks: event.pages.map(() => undefined),
        pageVersions: event.pages.map(() => 0),
        loading: false,
        outline: [],
        references: [],
        glossary: [],
        targetLayouts: {},
        visualReviews: [],
        pageQualities: event.pages.map(() => null),
        analyzed: false,
        activity: null,
      };
      pageBlocks = next.pageBlocks!;
      pageVersions = next.pageVersions!;
      blocks = {};
      translations = {};
      continue;
    }
    const currentDoc = next.doc?.docId ?? docId;
    if ('docId' in event && event.docId && event.docId !== currentDoc) continue;

    switch (event.type) {
      case 'sessionActivity':
        next.activity = event.activity;
        if (!event.activity.paused) notices = notices.filter((n) => !n.blocking);
        break;
      case 'pageLayoutReady': {
        if (blocks === state.blocks) blocks = { ...blocks };
        copyTranslations();
        for (const block of event.blocks) {
          blocks[block.id] = block;
          if (isTranslatable(block.kind) && !translations[block.id]) {
            translations[block.id] = { state: 'pending', segments: [] };
          }
        }
        if (pageBlocks === state.pageBlocks) pageBlocks = [...pageBlocks];
        pageBlocks[event.pageIndex] = event.blocks;
        if (event.page) {
          const curPages = next.pages ?? state.pages;
          const prevPage = curPages[event.pageIndex];
          if (!prevPage || prevPage.width !== event.page.width || prevPage.height !== event.page.height) {
            const pagesCopy = [...curPages];
            pagesCopy[event.pageIndex] = event.page;
            next.pages = pagesCopy;
          }
        }
        const qualities = [...(next.pageQualities ?? state.pageQualities)];
        qualities[event.pageIndex] = event.quality ?? null;
        next.pageQualities = qualities;
        touchedPages.add(event.pageIndex);
        break;
      }
      case 'documentAnalyzed':
        next = { ...next, outline: event.outline, references: event.references, analyzed: true };
        break;
      case 'glossaryUpdated':
        next.glossary = event.entries;
        break;
      case 'targetLayoutReady':
        if (Object.entries(event.plan.translationRevisions).some(([id, revision]) => translations[id]?.activeRevisionId !== revision)) break;
        next.targetLayouts = { ...(next.targetLayouts ?? state.targetLayouts), [targetPlanKey(event.plan.pageIndex, event.plan.mode)]: event.plan };
        touchedPages.add(event.plan.pageIndex);
        break;
      case 'visualReviewReady':
        next.visualReviews = [...(next.visualReviews ?? state.visualReviews).filter((r) => r.pageIndex !== event.report.pageIndex || r.mode !== event.report.mode), event.report];
        break;
      case 'blockState': {
        copyTranslations();
        const prev = translations[event.nodeId] ?? { state: 'pending', segments: [] };
        // Engines without revisions restart a block from scratch; the local engine announces
        // what it keeps with `translationStarted` instead.
        const segments = event.state === 'translating' && prev.state !== 'translating' && !prev.revisionId ? [] : prev.segments;
        translations[event.nodeId] = { ...prev, state: event.state, segments };
        break;
      }
      case 'translationStarted': {
        copyTranslations();
        const prev = translations[event.nodeId];
        translations[event.nodeId] = prev?.activeRevisionId ? { ...prev, state: 'translating',
          candidateRevisionId: event.revisionId, candidateSegments: event.segments } : {
          state: 'translating',
          segments: event.segments,
          revisionId: event.revisionId,
        };
        if (!prev?.activeRevisionId) markPage(event.nodeId);
        break;
      }
      case 'segmentCommitted': {
        copyTranslations();
        const prev = translations[event.nodeId] ?? { state: 'translating', segments: [] };
        if (prev.candidateRevisionId && event.revisionId !== prev.candidateRevisionId) break;
        if (prev.activeRevisionId && event.revisionId !== prev.activeRevisionId) {
          const segments = (prev.candidateSegments ?? []).filter((s) => s.index !== event.segment.index);
          segments.push(event.segment);
          segments.sort((a, b) => a.index - b.index);
          translations[event.nodeId] = { ...prev, state: 'translating', candidateSegments: segments };
          break;
        }
        // The first sentence of a new revision replaces the previous revision's text.
        const fresh = event.revisionId !== undefined && prev.revisionId !== event.revisionId;
        const segments = (fresh ? [] : prev.segments).filter((s) => s.index !== event.segment.index);
        segments.push(event.segment);
        segments.sort((a, b) => a.index - b.index);
        translations[event.nodeId] = {
          state: prev.state === 'committed' && !fresh ? 'committed' : 'translating',
          segments,
          revisionId: event.revisionId ?? prev.revisionId,
        };
        markPage(event.nodeId);
        break;
      }
      case 'blockCommitted':
        copyTranslations();
        translations[event.nodeId] = { state: 'committed', segments: event.segments, revisionId: event.revisionId, activeRevisionId: event.revisionId };
        // Plans describe the previous complete revision and must be regenerated.
        if (blocks[event.nodeId]) {
          const page = blocks[event.nodeId]!.pageIndex;
          const plans = { ...(next.targetLayouts ?? state.targetLayouts) };
          delete plans[targetPlanKey(page, 'faithful')]; delete plans[targetPlanKey(page, 'reading')];
          next.targetLayouts = plans;
        }
        markPage(event.nodeId);
        break;
      case 'usage':
        next = {
          ...next,
          usage: { inputTokens: event.inputTokens, outputTokens: event.outputTokens },
        };
        break;
      case 'error': {
        const blocking = BLOCKING.has(event.code);
        // Per-block failures are shown on the block itself; keep only one notice per code.
        notices = [
          ...notices.filter((n) => n.code !== event.code),
          { id: noticeId++, code: event.code, message: event.message, nodeId: event.nodeId, blocking },
        ];
        break;
      }
    }
  }

  function markPage(nodeId: NodeId): void {
    const page = blocks[nodeId]?.pageIndex;
    if (page !== undefined) touchedPages.add(page);
  }

  if (touchedPages.size > 0) {
    if (pageVersions === state.pageVersions) pageVersions = [...pageVersions];
    for (const page of touchedPages) pageVersions[page] = (pageVersions[page] ?? 0) + 1;
  }

  return { ...next, blocks, translations, pageBlocks, pageVersions, notices };
}

/** Translatable blocks in reading order, for progress and bulk requests. */
export function translatableIds(state: Pick<DocumentState, 'pageBlocks'>): NodeId[] {
  return state.pageBlocks.flatMap((blocks) => (blocks ?? []).filter((b) => isTranslatable(b.kind)).map((b) => b.id));
}

/** The engine; available once `setEngine` has run at startup. */
export function useEngine(): EngineClient {
  const engine = useDocumentStore((s) => s.engine);
  if (!engine) throw new Error('engine not initialised');
  return engine;
}
