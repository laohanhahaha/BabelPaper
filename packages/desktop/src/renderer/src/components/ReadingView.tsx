/**
 * Reading mode: one row per block in reading order. The left cell shows the
 * original block cropped from the page, the right cell its translation in
 * normal flow; a row is as tall as its taller cell, so both sides always
 * line up and a single scrollbar serves both.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { readingOrderFor, readingGroupsFor, type Block, type NodeId } from '@babelpaper/core';
import { useDocumentStore, useEngine } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { lineHeightFor, styleFor } from '../layout/faithful';
import { registerView, rememberAnchor, restoreAnchor } from '../controllers/navigation';
import { captureTargetSelection } from '../controllers/targetSelection';
import { PdfRegion } from './PdfRegion';
import { SourceOverlay } from './SourceOverlay';
import { Segments } from './blocks/Segments';
import { targetTextHandlers, useTargetHighlights } from './blocks/targetText';
import { BlockChrome } from './blocks/BlockChrome';
import { markScrollActivity } from '../controllers/interaction';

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
  const rule = useDocumentStore((s) => s.targetLayouts[`${block.pageIndex}:reading`]?.rules.find((r) => r.nodeId === block.id));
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
  const readableWidth = Math.max(width, Math.min(240, Math.max(120, block.fontSize * 14)));

  return (
    <div
      className={`rtext k-${block.kind} s-${state}${hover ? ' hovered' : ''}`}
      data-node={block.id}
      style={{
        width: readableWidth * zoom,
        maxWidth: '100%',
        minHeight: state === 'committed' ? undefined : height * zoom,
        fontSize: block.fontSize * zoom * (rule?.preferredFontScale ?? 1),
        lineHeight: rule?.lineHeight ?? lineHeightFor(block),
        ['--lh' as string]: rule?.lineHeight ?? lineHeightFor(block),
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
      {(state === 'pending' || state === 'translating') && !translation?.activeRevisionId && (
        <div className={`skeleton flow${state === 'translating' ? ' shimmer' : ''}`} />
      )}
      <BlockChrome nodeId={block.id} />
    </div>
  );
});

const Row = memo(function Row({ block, zoom }: { block: Block; zoom: number }) {
  const gap = useDocumentStore((s) => s.targetLayouts[`${block.pageIndex}:reading`]?.rules.find((r) => r.nodeId === block.id)?.gapBefore ?? 0);
  const translatable = block.lines.length > 0 && !['figure', 'table', 'equation', 'reference', 'authors'].includes(block.kind);
  return (
    <div className={`rrow k-${block.kind}`} data-row={block.id} style={gap ? { paddingTop: 6 + gap * zoom } : undefined}>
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

export const ReadingPage = memo(function ReadingPage({ pageIndex, blocks, zoom, mounted, estimate, onMeasure }: {
  pageIndex: number; blocks: Block[]; zoom: number; mounted: boolean; estimate: number;
  onMeasure(pageIndex: number, height: number): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const plan = useDocumentStore(s => s.targetLayouts[`${pageIndex}:reading`]);
  const groups = useMemo(() => readingGroupsFor(blocks, plan), [blocks, plan]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !mounted) return;
    const observer = new ResizeObserver(() => onMeasure(pageIndex, el.getBoundingClientRect().height));
    observer.observe(el);
    return () => observer.disconnect();
  }, [mounted, pageIndex, onMeasure]);
  return <div ref={ref} className="reading-page" data-reading-page={pageIndex} style={mounted ? undefined : { height: estimate }}>
    {mounted && groups.map(group => group.length === 1 ? <Row key={group[0]!.id} block={group[0]!} zoom={zoom} />
      : <div key={group[0]!.id} className="reading-group" style={{ breakInside: 'avoid' }}>
        {group.map(block => <Row key={block.id} block={block} zoom={zoom} />)}</div>)}
  </div>;
});

interface RowGeometry { nodeId: NodeId; top: number; bottom: number }

export function ReadingView() {
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const targetLayouts = useDocumentStore((s) => s.targetLayouts);
  const zoom = useUiStore((s) => s.zoom);
  const ref = useRef<HTMLDivElement>(null);
  const frame = useRef(0);
  const measurementFrame = useRef(0);
  const rows = useRef<RowGeometry[]>([]);
  const jump = useRef<NodeId | null>(null);
  const [mounted, setMounted] = useState(new Set([0, 1]));
  const [measured, setMeasured] = useState<Record<number, number>>({});
  const grouped = useMemo(() => pageBlocks.map((blocks, page) => readingOrderFor(blocks ?? [], targetLayouts[`${page}:reading`]).filter((b) => !SKIPPED.has(b.kind))), [pageBlocks, targetLayouts]);
  const geometry = useMemo(() => {
    let top = 32;
    return grouped.map((blocks, pageIndex) => {
      const padding = (blocks[0]?.kind === 'heading' ? 8 : 22) + 26 + blocks.slice(1).filter((b) => b.kind === 'heading').length * 8;
      const estimate = measured[pageIndex] ?? Math.max(80, padding + blocks.reduce((sum, b) => sum + (b.bbox[3] - b.bbox[1] + 4) * zoom + 12, 0));
      const result = { top, height: estimate }; top += estimate + 12; return result;
    });
  }, [grouped, measured, zoom]);
  const geoRef = useRef(geometry); geoRef.current = geometry;

  const report = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const geo = geoRef.current;
    const top = el.scrollTop; const bottom = top + el.clientHeight;
    const next = new Set<number>();
    if (geo.length > 0) {
      const minY = top - 1200;
      const maxY = bottom + 1200;
      let lo = 0; let hi = geo.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (geo[mid]!.top + geo[mid]!.height < minY) lo = mid + 1;
        else hi = mid;
      }
      for (let p = lo; p < geo.length; p++) {
        if (geo[p]!.top > maxY) break;
        if (geo[p]!.top + geo[p]!.height >= minY) next.add(p);
      }
    }
    setMounted((prev) => prev.size === next.size && [...next].every((p) => prev.has(p)) ? prev : next);
    const store = useDocumentStore.getState();
    const anchor = rows.current.find((r) => r.bottom >= top + el.clientHeight / 3);
    const page = anchor ? store.blocks[anchor.nodeId]?.pageIndex : undefined;
    if (page !== undefined && useUiStore.getState().currentPage !== page) useUiStore.getState().set({ currentPage: page });
  }, []);

  const refreshRows = useCallback((preservePosition = false) => {
    const el = ref.current;
    if (!el) return;
    const origin = el.getBoundingClientRect().top - el.scrollTop;
    const previousAnchor = preservePosition && !jump.current ? rows.current.find(row => row.bottom >= el.scrollTop + el.clientHeight / 3) : undefined;
    const anchorOffset = previousAnchor ? previousAnchor.top - el.scrollTop : 0;
    // Only mounted pages own rows; scrolling reads this cache, never scans document DOM.
    rows.current = [...el.querySelectorAll<HTMLElement>('.rrow')].map((row) => {
      const bounds = row.getBoundingClientRect();
      return { nodeId: row.dataset.row!, top: bounds.top - origin, bottom: bounds.bottom - origin };
    });
    if (jump.current) {
      const hit = rows.current.find((r) => r.nodeId === jump.current);
      if (hit) { el.scrollTop = hit.top - el.clientHeight * .25; jump.current = null; }
    } else if (previousAnchor) {
      const current = rows.current.find(row => row.nodeId === previousAnchor.nodeId);
      if (current) el.scrollTop = current.top - anchorOffset;
    }
    report();
  }, [report]);

  const onMeasure = useCallback((pageIndex: number, height: number) => {
    setMeasured((prev) => Math.abs((prev[pageIndex] ?? 0) - height) < .5 ? prev : { ...prev, [pageIndex]: height });
    if (!measurementFrame.current) measurementFrame.current = requestAnimationFrame(() => { measurementFrame.current = 0; refreshRows(true); });
  }, [refreshRows]);

  useLayoutEffect(() => { refreshRows(true); }, [grouped, refreshRows]);

  useLayoutEffect(() => {
    // Mounting a page changes its estimated height. Let ResizeObserver settle
    // that height before choosing a new mounted set, avoiding a layout-effect loop.
    if (!measurementFrame.current) measurementFrame.current = requestAnimationFrame(() => { measurementFrame.current = 0; refreshRows(); });
  }, [mounted, geometry, refreshRows]);
  useEffect(() => { setMeasured({}); }, [zoom]);
  useEffect(() => {
    const scrollToNode = (nodeId: NodeId): boolean => {
      const el = ref.current; const block = useDocumentStore.getState().blocks[nodeId];
      if (!el || !block) return false;
      const hit = rows.current.find((r) => r.nodeId === nodeId);
      jump.current = hit ? null : nodeId;
      el.scrollTop = (hit?.top ?? geoRef.current[block.pageIndex]?.top ?? 0) - el.clientHeight * .25;
      useUiStore.getState().set({ currentPage: block.pageIndex });
      // Mount the page even when an estimated position clamps to the document end.
      setMounted((prev) => new Set([...prev, block.pageIndex]));
      return true;
    };
    const scrollToPage = (pageIndex: number): boolean => {
      const el = ref.current;
      const target = geoRef.current[pageIndex];
      if (!el || !target) return false;
      jump.current = null;
      el.scrollTop = Math.max(0, target.top - 16);
      useUiStore.getState().set({ currentPage: pageIndex });
      setMounted((prev) => new Set([...prev, pageIndex]));
      return true;
    };
    registerView({ scrollToNode, scrollToPage, getPosition: () => ref.current?.scrollTop ?? 0,
      setPosition: (p) => { if (ref.current) ref.current.scrollTop = p; } });
    restoreAnchor(); report();
    return () => {
      const el = ref.current;
      rememberAnchor(el ? rows.current.find((r) => r.bottom >= el.scrollTop + el.clientHeight / 3)?.nodeId ?? null : null);
      cancelAnimationFrame(frame.current); cancelAnimationFrame(measurementFrame.current); registerView(null);
    };
  }, [report]);

  return <div className="reading pane" ref={ref} onScroll={() => {
    markScrollActivity();
    if (!frame.current) frame.current = requestAnimationFrame(() => { frame.current = 0; report(); });
  }} onMouseUp={(e) => captureTargetSelection(e)}
    onMouseDown={() => useUiStore.getState().selection && useUiStore.getState().set({ selection: null })}>
    <div className="reading-head"><span>原文</span><span>译文 · 中文</span></div>
    {grouped.map((blocks, pageIndex) => <ReadingPage key={pageIndex} pageIndex={pageIndex} blocks={blocks} zoom={zoom}
      mounted={mounted.has(pageIndex)} estimate={geometry[pageIndex]!.height} onMeasure={onMeasure} />)}
  </div>;
}
