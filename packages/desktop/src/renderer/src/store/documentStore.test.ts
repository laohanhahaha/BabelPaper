import { describe, expect, it } from 'vitest';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { segmentsText, type Block, type EngineEvent, type Segment } from '@babelpaper/core';
import { applyEvents, useDocumentStore, type DocumentState } from './documentStore';

const block: Block = { id: 'b', kind: 'paragraph', pageIndex: 0, bbox: [0, 0, 100, 40], order: 0,
  sourceText: 'First. Second.', lines: [], fontSize: 10 };
const segment = (index: number, text: string): Segment => ({ index, inlines: [{ type: 'text', text }], sourceRange: [0, 6] });
function apply(state: DocumentState, events: EngineEvent[]): DocumentState { return { ...state, ...applyEvents(state, events) }; }
function opened(): DocumentState {
  return apply(useDocumentStore.getState(), [
    { type: 'documentOpened', doc: { docId: 'd', title: 'Paper', pageCount: 1, sourceLang: 'en', targetLang: 'zh' }, pages: [{ index: 0, width: 600, height: 800 }] },
    { type: 'pageLayoutReady', docId: 'd', pageIndex: 0, blocks: [block] },
    { type: 'blockCommitted', docId: 'd', nodeId: 'b', revisionId: 'old', segments: [segment(0, '旧句一。'), segment(1, '旧句二。')] },
  ]);
}

describe('document events', () => {
  it('keeps runtime activity scoped to the open document and resets it on a new document', () => {
    const activity = { paused: 'user' as const, queued: 4, requests: [], layout: null };
    let state = apply(opened(), [{ type: 'sessionActivity', docId: 'd', activity }]);
    expect(state.activity).toEqual(activity);
    state = apply(state, [{ type: 'sessionActivity', docId: 'old-document', activity: { ...activity, paused: null } }]);
    expect(state.activity?.paused).toBe('user');
    state = apply(state, [{ type: 'documentOpened', doc: { ...state.doc!, docId: 'new-document' }, pages: state.pages }]);
    expect(state.activity).toBeNull();
  });
  it('ignores raster readiness from a closed document and resets readiness on close', async () => {
    const pdf = { loadingTask: { destroy: async () => {} } } as unknown as PDFDocumentProxy;
    const stale = {} as PDFDocumentProxy;
    useDocumentStore.setState({ pdf, rasterReadyPages: new Set() });
    useDocumentStore.getState().markRasterReady(stale, 0);
    expect(useDocumentStore.getState().rasterReadyPages.size).toBe(0);
    useDocumentStore.getState().markRasterReady(pdf, 0);
    expect(useDocumentStore.getState().rasterReadyPages.has(0)).toBe(true);
    await useDocumentStore.getState().closeFile();
    useDocumentStore.getState().markRasterReady(pdf, 0);
    expect(useDocumentStore.getState().rasterReadyPages.size).toBe(0);
  });

  it('keeps the complete active revision while a replacement streams', () => {
    let state = opened(); const version = state.pageVersions[0];
    state = apply(state, [
      { type: 'blockState', docId: 'd', nodeId: 'b', state: 'translating' },
      { type: 'translationStarted', docId: 'd', nodeId: 'b', revisionId: 'new', generation: 1, segments: [] },
      { type: 'segmentCommitted', docId: 'd', nodeId: 'b', revisionId: 'new', segment: segment(0, '新句一。') },
    ]);
    expect(segmentsText(state.translations.b!.segments)).toBe('旧句一。旧句二。');
    expect(state.translations.b!.revisionId).toBe('old');
    expect(state.pageVersions[0]).toBe(version);
    state = apply(state, [{ type: 'blockCommitted', docId: 'd', nodeId: 'b', revisionId: 'new', segments: [segment(0, '新句一。'), segment(1, '新句二。')] }]);
    expect(segmentsText(state.translations.b!.segments)).toBe('新句一。新句二。');
    expect(state.translations.b!.candidateSegments).toBeUndefined();
  });

  it('rejects a plan delayed past a newer translation commit', () => {
    let state = opened();
    state = apply(state, [{ type: 'targetLayoutReady', docId: 'd', plan: { planVersion: 1, docId: 'd', pageIndex: 0, mode: 'faithful',
      sourceRevisionHash: 's', translationRevisionHash: 't', translationRevisions: { b: 'earlier' }, layoutInputHash: 'l',
      provider: 'fake', model: 'fake', rules: [{ nodeId: 'b', gapBefore: 10 }] } }]);
    expect(state.targetLayouts).toEqual({});
  });

  it('streams first translations in bounded batches without losing sentences', () => {
    let state = apply(opened(), [{ type: 'documentOpened', doc: opened().doc!, pages: opened().pages },
      { type: 'pageLayoutReady', docId: 'd', pageIndex: 0, blocks: [block] }]);
    const events: EngineEvent[] = Array.from({ length: 1000 }, (_, i) => ({ type: 'segmentCommitted', docId: 'd', nodeId: 'b', revisionId: 'r', segment: segment(i, `句${i}。`) }));
    for (let i = 0; i < events.length; i += 96) state = apply(state, events.slice(i, i + 96));
    expect(state.translations.b!.segments).toHaveLength(1000);
    expect(state.translations.b!.segments[999]!.index).toBe(999);
  });
});
