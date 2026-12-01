import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Annotation, EngineClient } from '@babelpaper/core';
import { receiveAnnotations, useAnnotationStore } from './annotationStore';

let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) });
  useAnnotationStore.getState().load(null);
});
afterEach(() => { useAnnotationStore.getState().load(null); vi.unstubAllGlobals(); });

function client(save: (a: Annotation) => Promise<void>): EngineClient {
  return { name: 'test', simulated: true, openDocument: async () => { throw new Error('unused'); }, closeDocument: async () => {},
    requestTranslation: async () => {}, reprioritize: async () => {}, retranslate: async () => {},
    cancel: async () => {}, subscribe: () => () => {},
    saveAnnotation: async (_doc, a) => save(a), deleteAnnotation: async () => {} };
}
function connect(engine: EngineClient) {
  receiveAnnotations({ type: 'documentOpened', doc: { docId: 'doc', title: 'Paper', pageCount: 1, sourceLang: 'en', targetLang: 'zh' }, pages: [] }, engine);
  receiveAnnotations({ type: 'annotationsLoaded', docId: 'doc', annotations: [] }, engine);
}
const input = { kind: 'note' as const, color: 'yellow' as const, side: 'source' as const, nodeId: 'b', span: [0, 3] as const, quote: 'abc' };

describe('annotation persistence', () => {
  it('keeps newer optimistic edits while earlier acknowledgements arrive', async () => {
    let release!: () => void; const barrier = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const engine = client(async (a) => {
      if (++calls === 1) await barrier;
      receiveAnnotations({ type: 'annotationSaved', docId: 'doc', annotation: a }, engine);
    });
    connect(engine);
    const a = useAnnotationStore.getState().add(input);
    useAnnotationStore.getState().update(a.id, { note: 'newer' });
    release();
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(useAnnotationStore.getState().annotations[0]!.note).toBe('newer');
    expect(JSON.parse(storage.get('babelpaper:annotations:doc:pending')!)).toEqual([]);
  });
  it('replays an unacknowledged write after reconnect without losing its note', async () => {
    const failing = client(async () => { throw new Error('engine stopped'); });
    connect(failing);
    const a = useAnnotationStore.getState().add({ ...input, note: 'keep me' });
    await vi.waitFor(() => expect(useAnnotationStore.getState().saveError).toContain('engine stopped'));
    expect(useAnnotationStore.getState().annotations[0]!.note).toBe('keep me');
    let saved: Annotation | null = null;
    const restored = client(async (annotation) => {
      saved = annotation;
      receiveAnnotations({ type: 'annotationSaved', docId: 'doc', annotation }, restored);
    });
    connect(restored);
    await vi.waitFor(() => expect(saved).toMatchObject({ id: a.id, note: 'keep me' }));
    expect(useAnnotationStore.getState().saveError).toBeNull();
  });
});
