import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AnnotationColor, AnnotationKind } from '@babelpaper/core';
import { useAnnotationStore } from '../store/annotationStore';
import { useAgentStore } from '../store/agentStore';
import { useDocumentStore, useEngine } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { IconCopy, IconHighlight, IconNote, IconRefresh, IconSparkle, IconUnderline } from './icons';

const COLORS: AnnotationColor[] = ['yellow', 'green', 'blue', 'pink'];

/** Creates an annotation from the current selection. */
export function annotateSelection(kind: AnnotationKind, color: AnnotationColor = 'yellow'): void {
  const { selection, set } = useUiStore.getState();
  if (!selection) return;
  const created = useAnnotationStore.getState().add({
    kind,
    color,
    side: selection.side,
    nodeId: selection.nodeId,
    span: selection.span,
    quote: selection.text,
    revisionId: useDocumentStore.getState().translations[selection.nodeId]?.revisionId,
  });
  window.getSelection()?.removeAllRanges();
  set({ selection: null, selectionPreview: null });
  if (kind === 'note') {
    useAnnotationStore.getState().setEditing(created.id);
    set({ rightOpen: true, rightTab: 'annotations' });
  }
}

/** Floating toolbar shown above a text selection on either pane. */
export function SelectionToolbar() {
  const selection = useUiStore((s) => s.selection);
  const engine = useEngine();
  const docId = useDocumentStore((s) => s.doc?.docId);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [color, setColor] = useState<AnnotationColor>('yellow');

  useLayoutEffect(() => {
    if (!selection || !ref.current) return setPos(null);
    const { width, height } = ref.current.getBoundingClientRect();
    const left = Math.min(window.innerWidth - width - 8, Math.max(8, selection.anchor.x - width / 2));
    const above = selection.anchor.y - height - 14;
    const rawTop = above > 54 ? above : selection.anchor.y + 18;
    const top = Math.min(window.innerHeight - height - 8, Math.max(8, rawTop));
    setPos({ left, top });
  }, [selection]);

  useEffect(() => {
    if (!selection) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') useUiStore.getState().set({ selection: null, selectionPreview: null });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selection]);

  if (!selection) return null;

  const toolbar = (
    <div
      ref={ref}
      className="selection-toolbar liquid-glass"
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <button
        type="button"
        className="btn-ask-agent"
        title="向 Document Agent 提问或精讲这段内容"
        onClick={() => {
          const block = useDocumentStore.getState().blocks[selection.nodeId];
          useAgentStore.getState().askAboutSelection(
            { text: selection.text, pageIndex: block?.pageIndex, nodeId: selection.nodeId },
            '',
          );
          window.getSelection()?.removeAllRanges();
          useUiStore.getState().set({ selection: null, selectionPreview: null, agentSheetOpen: true });
        }}
      >
        <IconSparkle size={13} /> 问 Agent
      </button>
      <span className="sep" />
      <div className="swatches">
        {COLORS.map((c) => (
          <button
            key={c}
            className={`swatch c-${c}${color === c ? ' on' : ''}`}
            title="高亮 (H)"
            onClick={() => {
              setColor(c);
              annotateSelection('highlight', c);
            }}
          />
        ))}
      </div>
      <span className="sep" />
      <button className="icon-btn" title="高亮 (H)" onClick={() => annotateSelection('highlight', color)}>
        <IconHighlight />
      </button>
      <button className="icon-btn" title="下划线 (U)" onClick={() => annotateSelection('underline', color)}>
        <IconUnderline />
      </button>
      <button className="icon-btn" title="批注 (N)" onClick={() => annotateSelection('note', color)}>
        <IconNote />
      </button>
      <span className="sep" />
      <button
        className="icon-btn"
        title="复制"
        onClick={() => {
          void navigator.clipboard.writeText(selection.text);
          useUiStore.getState().set({ selection: null, selectionPreview: null });
        }}
      >
        <IconCopy />
      </button>
      <button
        className="icon-btn"
        title="重译这段"
        onClick={() => {
          if (docId) void engine.retranslate(docId, selection.nodeId);
          useUiStore.getState().set({ selection: null, selectionPreview: null });
        }}
      >
        <IconRefresh />
      </button>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(toolbar, document.body) : toolbar;
}
