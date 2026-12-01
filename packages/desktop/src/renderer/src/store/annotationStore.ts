/**
 * Immediate UI updates, with serialized writes to the engine project.
 * localStorage is a recovery copy and the browser preview's store.
 */

import { create } from 'zustand';
import type { Annotation, AnnotationColor, AnnotationKind, EngineClient, EngineEvent, NodeId, Side, Span } from '@babelpaper/core';

export interface NewAnnotation {
  kind: AnnotationKind;
  color: AnnotationColor;
  side: Side;
  nodeId: NodeId;
  span: Span | null;
  quote: string;
  note?: string;
  revisionId?: string;
}

export interface AnnotationState {
  /** Storage key of the open document; null when nothing is open. */
  key: string | null;
  annotations: Annotation[];
  /** Annotation whose note editor is open. */
  editing: string | null;
  saveError: string | null;

  load(key: string | null): void;
  add(input: NewAnnotation): Annotation;
  update(id: string, patch: Partial<Pick<Annotation, 'color' | 'kind' | 'note'>>): void;
  remove(id: string): void;
  setEditing(id: string | null): void;
  retrySave(): void;
}

const STORAGE_PREFIX = 'babelpaper:annotations:';
let connection: { engine: EngineClient; docId: string } | null = null;
let writes = Promise.resolve();
const pending = new Map<string, number>();
const confirmed = new Map<string, Annotation | null>();

function readJournal(docId: string): Array<Annotation | string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_PREFIX + docId + ':pending') ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((op) => typeof op === 'string' || (op && typeof op.id === 'string' && typeof op.nodeId === 'string')) : [];
  }
  catch { return []; }
}
function journal(docId: string, operation: Annotation | string, remove = false): void {
  const id = typeof operation === 'string' ? operation : operation.id;
  const current = readJournal(docId);
  const match = current.find((op) => (typeof op === 'string' ? op : op.id) === id);
  // A newer optimistic edit must not be removed by an older write's acknowledgement.
  if (remove && JSON.stringify(match) !== JSON.stringify(operation)) return;
  const next = current.filter((op) => (typeof op === 'string' ? op : op.id) !== id);
  if (!remove) next.push(operation);
  try { localStorage.setItem(STORAGE_PREFIX + docId + ':pending', JSON.stringify(next)); } catch { /* UI reports database errors separately. */ }
}

function write(annotation: Annotation | string): void {
  const current = connection;
  if (!current?.engine.saveAnnotation || !current.engine.deleteAnnotation) return;
  const id = typeof annotation === 'string' ? annotation : annotation.id;
  journal(current.docId, annotation);
  pending.set(id, (pending.get(id) ?? 0) + 1);
  writes = writes.then(async () => {
    let succeeded = false;
    try {
      if (typeof annotation === 'string') await current.engine.deleteAnnotation!(current.docId, id);
      else await current.engine.saveAnnotation!(current.docId, annotation);
      succeeded = true;
      journal(current.docId, annotation, true);
      if (connection?.docId === current.docId) useAnnotationStore.setState({ saveError: null });
    } catch (error) {
      if (connection?.docId === current.docId) useAnnotationStore.setState({ saveError: `批注尚未保存到工程：${String(error)}` });
    } finally {
      const count = (pending.get(id) ?? 1) - 1;
      if (count > 0) pending.set(id, count);
      else {
        pending.delete(id);
        if (succeeded && connection?.docId === current.docId && confirmed.has(id)) applyConfirmed(id, confirmed.get(id)!);
        confirmed.delete(id);
      }
    }
  });
}

function applyConfirmed(id: string, annotation: Annotation | null): void {
  const state = useAnnotationStore.getState();
  const annotations = state.annotations.filter((a) => a.id !== id);
  if (annotation) annotations.push(annotation);
  useAnnotationStore.setState({ annotations });
  persist(state.key, annotations);
}

/** Consumed outside the document's frame buffer: annotations do not change page geometry. */
export function receiveAnnotations(event: EngineEvent, engine: EngineClient): void {
  if (event.type === 'documentOpened' || event.type === 'snapshotRestored') {
    const doc = event.type === 'documentOpened' ? event.doc : event.snapshot.doc;
    connection = { engine, docId: doc.docId };
    useAnnotationStore.getState().load(doc.docId);
  } else if ('docId' in event && event.docId === connection?.docId) {
    if (event.type === 'annotationsLoaded') {
      const local = useAnnotationStore.getState().annotations;
      const annotations = [...event.annotations.filter((a) => !pending.has(a.id)), ...local.filter((a) => pending.has(a.id))];
      useAnnotationStore.setState({ annotations });
      persist(event.docId, annotations);
      // Replay interrupted writes by ID. An unacknowledged delete is also preserved.
      for (const operation of readJournal(event.docId)) {
        const id = typeof operation === 'string' ? operation : operation.id;
        if (pending.has(id)) continue;
        applyConfirmed(id, typeof operation === 'string' ? null : operation);
        write(operation);
      }
    } else if (event.type === 'annotationSaved' || event.type === 'annotationDeleted') {
      const annotation = event.type === 'annotationSaved' ? event.annotation : null;
      const id = event.type === 'annotationSaved' ? event.annotation.id : event.annotationId;
      if (pending.has(id)) confirmed.set(id, annotation);
      else applyConfirmed(id, annotation);
    }
  }
}

function persist(key: string | null, annotations: Annotation[]): void {
  if (!key) return;
  try {
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(annotations));
  } catch {
    // Storage full or unavailable: annotations stay in memory for this session.
  }
}

function newId(): string {
  return `a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export const useAnnotationStore = create<AnnotationState>((set, get) => ({
  key: null,
  annotations: [],
  editing: null,
  saveError: null,

  load(key) {
    let annotations: Annotation[] = [];
    if (key) {
      try {
        annotations = JSON.parse(localStorage.getItem(STORAGE_PREFIX + key) ?? '[]') as Annotation[];
      } catch {
        annotations = [];
      }
    }
    set({ key, annotations, editing: null, saveError: null });
    if (!key) connection = null;
  },

  add(input) {
    const annotation: Annotation = { ...input, id: newId(), createdAt: new Date().toISOString() };
    const annotations = [...get().annotations, annotation];
    set({ annotations });
    persist(get().key, annotations);
    write(annotation);
    return annotation;
  },

  update(id, patch) {
    const annotations = get().annotations.map((a) => (a.id === id ? { ...a, ...patch } : a));
    set({ annotations });
    persist(get().key, annotations);
    const annotation = annotations.find((a) => a.id === id);
    if (annotation) write(annotation);
  },

  remove(id) {
    const annotations = get().annotations.filter((a) => a.id !== id);
    set({ annotations, editing: get().editing === id ? null : get().editing });
    persist(get().key, annotations);
    write(id);
  },

  setEditing(id) {
    set({ editing: id });
  },
  retrySave() {
    if (!connection) return;
    for (const operation of readJournal(connection.docId)) write(operation);
  },
}));

/** Exports annotations as Markdown, grouped in reading order. */
export function annotationsToMarkdown(
  title: string,
  annotations: readonly Annotation[],
  order: (nodeId: NodeId) => number,
): string {
  const lines = [`# ${title} — 批注`, ''];
  const sorted = [...annotations].sort((a, b) => order(a.nodeId) - order(b.nodeId) || (a.span?.[0] ?? 0) - (b.span?.[0] ?? 0));
  for (const a of sorted) {
    lines.push(`> ${a.quote.replace(/\n/g, ' ')}`);
    if (a.note) lines.push('', a.note);
    lines.push('', `<sub>${a.side === 'source' ? '原文' : '译文'} · ${new Date(a.createdAt).toLocaleString()}</sub>`, '');
  }
  return lines.join('\n');
}
