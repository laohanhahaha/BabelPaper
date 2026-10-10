/**
 * Reading mode: one row per block in reading order. The left cell shows the
 * original block cropped from the page, the right cell its translation in
 * normal flow; a row is as tall as its taller cell, so both sides always
 * line up and a single scrollbar serves both.
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { Block, NodeId } from '@babelpaper/core';
import { useDocumentStore, useEngine } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { lineHeightFor, styleFor } from '../layout/faithful';
import { registerView, rememberAnchor, restoreAnchor } from '../controllers/navigation';
import { useViewportScheduler, type VisibleRange } from '../controllers/viewportScheduler';
import { captureTargetSelection } from '../controllers/targetSelection';
import { PdfRegion } from './PdfRegion';
import { SourceOverlay } from './SourceOverlay';
import { Segments } from './blocks/Segments';
import { targetTextHandlers, useTargetHighlights } from './blocks/targetText';
import { BlockChrome } from './blocks/BlockChrome';

const SKIPPED = new Set(['header', 'footer']);
const EMPTY: never[] = [];

const SourceCell = memo(function SourceCell({ block, zoom }: { block: Block; zoom: number }) {
  const pad = 2;
  const region = [block.bbox[0] - pad, block.bbox[1] - pad, block.bbox[2] + pad, block.bbox[3] + pad] as const;
  const width = region[2] - region[0];
  const height = region[3] - region[1];
  return (
    <div className="crop" style={{ width: width * zoom, height: height * zoom }}>
      <PdfRegion pageIndex={block.pageIndex} region={region} cssScale={zoom} pixelScale={zoom} lazy />
      {block.lines.length > 0 && (
        <SourceOverlay blocks={[block]} origin={[region[0], region[1]]} width={width} height={height} zoom={zoom} />
      )}
    </div>
  );
});

const TargetCell = memo(function TargetCell({ block, zoom }: { block: Block; zoom: number }) {
  const translation = useDocumentStore((s) => s.translations[block.id]);
  const hover = useUiStore((s) => (s.hover?.nodeId === block.id ? s.hover : null));
  const active = useUiStore((s) => (s.active?.nodeId === block.id ? s.active.segment : null));
  const engine = useEngine();
  const docId = useDocumentStore((s) => s.doc?.docId);
  const rootRef = useRef<HTMLDivElement>(null);
  const segments = translation?.segments ?? EMPTY;
  const state = translation?.state ?? 'pending';
  useTargetHighlights(block.id, segments, rootRef);
  const style = styleFor(block);
  const width = block.bbox[2] - block.bbox[0];
  const height = block.bbox[3] - block.bbox[1];

  return (
    <div
      className={`rtext k-${block.kind} s-${state}${hover ? ' hovered' : ''}`}
      data-node={block.id}
      style={{
        width: width * zoom,
        minHeight: state === 'committed' ? undefined : height * zoom,
        fontSize: block.fontSize * zoom,
        lineHeight: lineHeightFor(block),
        ['--lh' as string]: lineHeightFor(block),
      }}
      {...targetTextHandlers(block, segments)}
    >
      <div
        ref={rootRef}
        className={`tgt-text${style.serif ? '' : ' sans'}${style.bold ? ' bold' : ''}`}
        data-text-root={block.id}
        data-hover-seg={hover?.segment ?? undefined}
        data-active-seg={active ?? undefined}
      >
        <Segments segments={segments} />
      </div>
      {state === 'failed' && (
        <button className="block-retry" onClick={() => docId && void engine.retranslate(docId, block.id)}>
          翻译失败 · 重试
        </button>
      )}
      {(state === 'pending' || state === 'translating') && (
        <div className={`skeleton flow${state === 'translating' ? ' shimmer' : ''}`} />
      )}
      <BlockChrome nodeId={block.id} />
    </div>
  );
});

const Row = memo(function Row({ block, zoom }: { block: Block; zoom: number }) {
  const translatable = block.lines.length > 0 && !['figure', 'table', 'equation', 'reference', 'authors'].includes(block.kind);
  return (
    <div className={`rrow k-${block.kind}`} data-row={block.id}>
      <div className="rcell src">
        <SourceCell block={block} zoom={zoom} />
      </div>
      <div className="rcell tgt">
        {translatable ? (
          <TargetCell block={block} zoom={zoom} />
        ) : (
          <div className="crop" data-node={block.id}>
            <SourceCell block={block} zoom={zoom} />
            <BlockChrome nodeId={block.id} />
          </div>
        )}
      </div>
    </div>
  );
});

export function ReadingView() {
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const zoom = useUiStore((s) => s.zoom);
  const ref = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState<VisibleRange | null>(null);
  const blocks = pageBlocks.flatMap((b) => b ?? []).filter((b) => !SKIPPED.has(b.kind));

  const rowAt = (y: number): HTMLElement | null => {
    const el = ref.current;
    if (!el) return null;
    for (const row of el.querySelectorAll<HTMLElement>('.rrow')) {
      if (row.offsetTop + row.offsetHeight >= y) return row;
    }
    return null;
  };

  const report = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const top = el.scrollTop;
    const bottom = top + el.clientHeight;
    const visible: VisibleRange['pages'] = [];
    const nearby: VisibleRange['pages'] = [];
    const store = useDocumentStore.getState();
    for (const row of el.querySelectorAll<HTMLElement>('.rrow')) {
      const rowTop = row.offsetTop;
      const rowBottom = rowTop + row.offsetHeight;
      const block = store.blocks[row.dataset.row!];
      if (!block) continue;
      const r = { page: block.pageIndex, top: block.bbox[1], bottom: block.bbox[3] };
      if (rowBottom >= top && rowTop <= bottom) visible.push(r);
      else if (rowTop > bottom && rowTop <= bottom + 2 * el.clientHeight) nearby.push(r);
    }
    setRange({ pages: visible, nearby });
    const anchor = rowAt(top + el.clientHeight / 3);
    const page = anchor ? store.blocks[anchor.dataset.row!]?.pageIndex : undefined;
    if (page !== undefined && useUiStore.getState().currentPage !== page) useUiStore.getState().set({ currentPage: page });
  }, []);

  useViewportScheduler(range);

  useEffect(() => {
    const scrollToNode = (nodeId: NodeId): boolean => {
      const row = ref.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(nodeId)}"]`);
      if (!row || !ref.current) return false;
      ref.current.scrollTop = row.offsetTop - ref.current.clientHeight * 0.25;
      return true;
    };
    registerView({
      scrollToNode,
      getPosition: () => ref.current?.scrollTop ?? 0,
      setPosition: (p) => ref.current && (ref.current.scrollTop = p),
    });
    restoreAnchor();
    report();
    return () => {
      const el = ref.current;
      const row = el ? rowAt(el.scrollTop + el.clientHeight / 3) : null;
      rememberAnchor(row?.dataset.row ?? null);
      registerView(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    report();
  }, [pageBlocks.length, zoom, report]);

  return (
    <div
      className="reading pane"
      ref={ref}
      onScroll={report}
      onMouseUp={(e) => captureTargetSelection(e)}
      onMouseDown={() => useUiStore.getState().selection && useUiStore.getState().set({ selection: null })}
    >
      <div className="reading-head">
        <span>原文</span>
        <span>译文 · 中文</span>
      </div>
      {blocks.map((block) => (
        <Row key={block.id} block={block} zoom={zoom} />
      ))}
    </div>
  );
}
