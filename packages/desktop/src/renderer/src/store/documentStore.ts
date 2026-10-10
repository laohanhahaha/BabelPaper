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
} from '@babelpaper/core';
import type { OpenedFile } from '../../../shared/ipc';
import { loadPdf } from '../pdf/pdfRender';

export interface Translation {
  state: BlockState;
  segments: Segment[];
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
  analyzed: boolean;
  usage: { inputTokens: number; outputTokens: number; cost: number };
  notices: EngineNotice[];
  loading: boolean;
  loadError: string | null;

  setEngine(engine: EngineClient): void;
  openFile(file: OpenedFile): Promise<void>;
  closeFile(): Promise<void>;
  dismissNotice(id: number): void;
}

let pending: EngineEvent[] = [];
let frame = 0;
let noticeId = 1;
let unsubscribe: (() => void) | null = null;

const BLOCKING: ReadonlySet<ErrorCode> = new Set(['auth', 'quota']);

export const useDocumentStore = create<DocumentState>((set, get) => ({
  engine: null,
  file: null,
  pdf: null,
  doc: null,
  pages: [],
  pageBlocks: [],
  blocks: {},
  translations: {},
  pageVersions: [],
  outline: [],
  references: [],
  analyzed: false,
  usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
  notices: [],
  loading: false,
  loadError: null,

  setEngine(engine) {
    unsubscribe?.();
    unsubscribe = engine.subscribe((event) => {
      pending.push(event);
      if (!frame) frame = requestAnimationFrame(flush);
    });
    set({ engine });
  },

  async openFile(file) {
    const { engine } = get();
    if (!engine) throw new Error('engine not initialised');
    await get().closeFile();
    set({ loading: true, loadError: null, file });
    try {
      const pdf = await loadPdf(file.data);
      set({ pdf });
      // The engine emits `documentOpened` (pages) and then streams page layouts.
      await engine.openDocument({ path: file.path, data: file.data });
    } catch (error) {
      set({ loading: false, loadError: error instanceof Error ? error.message : String(error), file: null, pdf: null });
    }
  },

  async closeFile() {
    const { engine, doc, pdf } = get();
    if (engine && doc) await engine.closeDocument(doc.docId);
    if (pdf) void pdf.loadingTask.destroy();
    pending = [];
    set({
      file: null,
      pdf: null,
      doc: null,
      pages: [],
      pageBlocks: [],
      blocks: {},
      translations: {},
      pageVersions: [],
      outline: [],
      references: [],
      analyzed: false,
      usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
      notices: [],
      loading: false,
    });
  },

  dismissNotice(id) {
    set((s) => ({ notices: s.notices.filter((n) => n.id !== id) }));
  },
}));

function flush(): void {
  frame = 0;
  const events = pending;
  pending = [];
  if (events.length === 0) return;
  useDocumentStore.setState((state) => applyEvents(state, events));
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
    if (event.type === 'documentOpened') {
      next = {
        ...next,
        doc: event.doc,
        pages: event.pages,
        pageBlocks: event.pages.map(() => undefined),
        pageVersions: event.pages.map(() => 0),
        loading: false,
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
        touchedPages.add(event.pageIndex);
        break;
      }
      case 'documentAnalyzed':
        next = { ...next, outline: event.outline, references: event.references, analyzed: true };
        break;
      case 'blockState': {
        copyTranslations();
        const prev = translations[event.nodeId] ?? { state: 'pending', segments: [] };
        // A restart discards partial output from the failed attempt.
        const segments = event.state === 'translating' && prev.state !== 'translating' ? [] : prev.segments;
        translations[event.nodeId] = { state: event.state, segments };
        markPage(event.nodeId);
        break;
      }
      case 'segmentCommitted': {
        copyTranslations();
        const prev = translations[event.nodeId] ?? { state: 'translating', segments: [] };
        const segments = prev.segments.filter((s) => s.index !== event.segment.index);
        segments.push(event.segment);
        segments.sort((a, b) => a.index - b.index);
        translations[event.nodeId] = { state: prev.state === 'committed' ? 'committed' : 'translating', segments };
        markPage(event.nodeId);
        break;
      }
      case 'blockCommitted':
        copyTranslations();
        translations[event.nodeId] = { state: 'committed', segments: event.segments };
        markPage(event.nodeId);
        break;
      case 'usage':
        next = { ...next, usage: { inputTokens: event.inputTokens, outputTokens: event.outputTokens, cost: event.cost } };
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
