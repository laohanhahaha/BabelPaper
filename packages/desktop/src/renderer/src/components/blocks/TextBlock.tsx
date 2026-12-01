import { memo, useRef } from 'react';
import type { Block } from '@babelpaper/core';
import { useDocumentStore, useEngine } from '../../store/documentStore';
import { useUiStore } from '../../store/uiStore';
import type { BlockLayout } from '../../layout/faithful';
import { styleFor } from '../../layout/faithful';
import { Segments } from './Segments';
import { targetTextHandlers, useTargetHighlights } from './targetText';
import { BlockChrome } from './BlockChrome';

const EMPTY: never[] = [];

/** A translated block placed at its original position (faithful layout). */
export const TextBlock = memo(function TextBlock({ block, layout, zoom = 1 }: { block: Block; layout: BlockLayout; zoom?: number }) {
  const translation = useDocumentStore((s) => s.translations[block.id]);
  const hover = useUiStore((s) => (s.hover?.nodeId === block.id ? s.hover : null));
  const active = useUiStore((s) => (s.active?.nodeId === block.id ? s.active.segment : null));
  const rootRef = useRef<HTMLDivElement>(null);
  const segments = translation?.segments ?? EMPTY;
  const state = translation?.state ?? 'pending';
  useTargetHighlights(block.id, segments, rootRef);
  const style = styleFor(block);

  return (
    <div
      className={`tblock k-${block.kind} s-${state}${hover ? ' hovered' : ''}`}
      data-node={block.id}
      style={{
        left: layout.x * zoom,
        top: layout.y * zoom,
        width: layout.width * zoom,
        height: layout.height * zoom,
        fontSize: layout.fontSize * zoom,
        lineHeight: layout.lineHeight,
        ['--lh' as string]: layout.lineHeight,
      }}
      {...targetTextHandlers(block, segments)}
    >
      <div
        ref={rootRef}
        className={`tgt-text${style.serif ? '' : ' sans'}${style.bold ? ' bold' : ''}`}
        data-text-root={block.id}
        data-hover-seg={hover?.segment ?? undefined}
        data-active-seg={active ?? undefined}
        style={layout.provisional ? { maxHeight: layout.height * zoom, overflow: 'hidden' } : undefined}
      >
        {segments.length ? <Segments segments={segments} /> : <span className="translation-placeholder" aria-hidden="true">{state === 'translating' ? '正在翻译…' : '等待翻译'}</span>}
      </div>
      {(state === 'failed' || (state !== 'committed' && !translation?.activeRevisionId)) && <Skeleton state={state} block={block} />}
      <BlockChrome nodeId={block.id} />
    </div>
  );
});

function Skeleton({ state, block }: { state: string; block: Block }) {
  const engine = useEngine();
  const docId = useDocumentStore((s) => s.doc?.docId);
  if (state === 'failed') {
    return (
      <button
        className="block-retry"
        title="重新翻译"
        onClick={(e) => {
          e.stopPropagation();
          if (docId) void engine.retranslate(docId, block.id);
        }}
      >
        翻译失败 · 重试
      </button>
    );
  }
  return <div className={`skeleton${state === 'translating' ? ' shimmer' : ''}`} />;
}
