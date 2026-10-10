/**
 * Annotations for the open document, persisted per file in localStorage
 * until the engine-side project store exists.
 */

import { create } from 'zustand';
import type { Annotation, AnnotationColor, AnnotationKind, NodeId, Side, Span } from '@babelpaper/core';

export interface NewAnnotation {
  kind: AnnotationKind;
  color: AnnotationColor;
  side: Side;
  nodeId: NodeId;
  span: Span | null;
  quote: string;
  note?: string;
}

export interface AnnotationState {
  /** Storage key of the open document; null when nothing is open. */
  key: string | null;
  annotations: Annotation[];
  /** Annotation whose note editor is open. */
  editing: string | null;

  load(key: string | null): void;
  add(input: NewAnnotation): Annotation;
  update(id: string, patch: Partial<Pick<Annotation, 'color' | 'kind' | 'note'>>): void;
  remove(id: string): void;
  setEditing(id: string | null): void;
}

const STORAGE_PREFIX = 'babelpaper:annotations:';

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

  load(key) {
    let annotations: Annotation[] = [];
    if (key) {
      try {
        annotations = JSON.parse(localStorage.getItem(STORAGE_PREFIX + key) ?? '[]') as Annotation[];
      } catch {
        annotations = [];
      }
    }
    set({ key, annotations, editing: null });
  },

  add(input) {
    const annotation: Annotation = { ...input, id: newId(), createdAt: new Date().toISOString() };
    const annotations = [...get().annotations, annotation];
    set({ annotations });
    persist(get().key, annotations);
    return annotation;
  },

  update(id, patch) {
    const annotations = get().annotations.map((a) => (a.id === id ? { ...a, ...patch } : a));
    set({ annotations });
    persist(get().key, annotations);
  },

  remove(id) {
    const annotations = get().annotations.filter((a) => a.id !== id);
    set({ annotations, editing: get().editing === id ? null : get().editing });
    persist(get().key, annotations);
  },

  setEditing(id) {
    set({ editing: id });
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
