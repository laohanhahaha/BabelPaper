/**
 * Faithful mode: original pages on the left, translated pages on the right,
 * each in its own scroll container, kept aligned by anchor mapping.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { NodeId } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { useTargetLayouts } from '../layout/useTargetLayouts';
import { mapAnchor, pageKeypoints, pageOffsets, PAGE_GAP, PANE_PADDING, type Keypoints } from '../layout/scrollSync';
import { registerView } from '../controllers/navigation';
import { useViewportScheduler, type VisibleRange } from '../controllers/viewportScheduler';
import { captureTargetSelection } from '../controllers/targetSelection';
import { SourcePage, TargetPage } from './Pages';
import { useTranslationProgress } from './TitleBar';

/** Fraction of the viewport height used as the sync anchor line. */
const ANCHOR = 1 / 3;
/** Pages mounted beyond the visible ones, in each direction. */
const OVERSCAN_PX = 1200;

type Side = 'source' | 'target';

function visiblePages(offsets: number[], heights: number[], zoom: number, top: number, bottom: number): Set<number> {
  const set = new Set<number>();
  offsets.forEach((offset, i) => {
    const end = offset + (heights[i] ?? 0) * zoom;
    if (end >= top - OVERSCAN_PX && offset <= bottom + OVERSCAN_PX) set.add(i);
  });
  return set;
}

export function SplitView() {
  const pages = useDocumentStore((s) => s.pages);
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const zoom = useUiStore((s) => s.zoom);
  const viewMode = useUiStore((s) => s.viewMode);
  const syncScroll = useUiStore((s) => s.syncScroll);
  const layouts = useTargetLayouts();

  const sourceRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<HTMLDivElement>(null);
  /** scrollTop we set programmatically per pane; its echo scroll event is ignored. */
  const expected = useRef<Record<Side, number | null>>({ source: null, target: null });
  const driver = useRef<Side>('source');
  const [mountedSource, setMountedSource] = useState<Set<number>>(new Set([0, 1]));
  const [mountedTarget, setMountedTarget] = useState<Set<number>>(new Set([0, 1]));
  const [range, setRange] = useState<VisibleRange | null>(null);

  const sourceHeights = useMemo(() => pages.map((p) => p.height), [pages]);
  const targetHeights = useMemo(() => layouts.map((l) => l.height), [layouts]);
  const sourceGeo = useMemo(() => ({ heights: sourceHeights, offsets: pageOffsets(sourceHeights, zoom).offsets }), [sourceHeights, zoom]);
  const targetGeo = useMemo(() => ({ heights: targetHeights, offsets: pageOffsets(targetHeights, zoom).offsets }), [targetHeights, zoom]);
  const keypoints = useMemo<Keypoints[]>(
    () => pages.map((page, i) => pageKeypoints(page.height, pageBlocks[i] ?? [], layouts[i]!)),
    [pages, pageBlocks, layouts],
  );

  const geometry = useCallback((side: Side) => (side === 'source' ? sourceGeo : targetGeo), [sourceGeo, targetGeo]);
  const element = (side: Side) => (side === 'source' ? sourceRef.current : targetRef.current);

  const setScroll = (side: Side, top: number) => {
    const el = element(side);
    if (!el) return;
    const clamped = Math.max(0, Math.min(top, el.scrollHeight - el.clientHeight));
    if (Math.abs(el.scrollTop - clamped) < 0.5) return;
    expected.current[side] = clamped;
    el.scrollTop = clamped;
  };

  /** Aligns `follower` to the other pane's anchor line. */
  const syncFrom = useCallback(
    (leader: Side) => {
      const from = element(leader);
      const follower: Side = leader === 'source' ? 'target' : 'source';
      const to = element(follower);
      if (!from || !to) return;
      const anchor = from.scrollTop + from.clientHeight * ANCHOR;
      const mapped = mapAnchor(
        anchor,
        geometry(leader),
        geometry(follower),
        keypoints,
        zoom,
        leader === 'source' ? 'sourceToTarget' : 'targetToSource',
      );
      setScroll(follower, mapped - to.clientHeight * ANCHOR);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [geometry, keypoints, zoom],
  );

  const updateMounted = useCallback(() => {
    for (const side of ['source', 'target'] as const) {
      const el = element(side);
      if (!el) continue;
      const geo = geometry(side);
      const next = visiblePages(geo.offsets, geo.heights, zoom, el.scrollTop, el.scrollTop + el.clientHeight);
      const setter = side === 'source' ? setMountedSource : setMountedTarget;
      setter((prev) => (prev.size === next.size && [...next].every((p) => prev.has(p)) ? prev : next));
    }
    // Visible range in source page coordinates drives translation priority.
    const el = sourceRef.current;
    if (!el) return;
    const toRanges = (top: number, bottom: number) =>
      sourceGeo.offsets
        .map((offset, page) => ({ page, top: (top - offset) / zoom, bottom: (bottom - offset) / zoom }))
        .filter((r) => r.bottom >= 0 && r.top <= (sourceGeo.heights[r.page] ?? 0));
    const top = el.scrollTop;
    const bottom = top + el.clientHeight;
    setRange({ pages: toRanges(top, bottom), nearby: toRanges(bottom, bottom + 2 * el.clientHeight) });
    const current = toRanges(top + el.clientHeight * ANCHOR, top + el.clientHeight * ANCHOR)[0]?.page ?? 0;
    if (useUiStore.getState().currentPage !== current) useUiStore.getState().set({ currentPage: current });
  }, [geometry, sourceGeo, zoom]);

  useViewportScheduler(range);

  const onScroll = (side: Side) => () => {
    const el = element(side);
    if (!el) return;
    const echo = expected.current[side];
    if (echo !== null && Math.abs(el.scrollTop - echo) < 1.5) {
      expected.current[side] = null;
    } else {
      expected.current[side] = null;
      driver.current = side;
      if (syncScroll && viewMode === 'split') syncFrom(side);
    }
    updateMounted();
  };

  // Streaming pushes target blocks down; keep the panes aligned to whichever the user drives.
  useLayoutEffect(() => {
    if (syncScroll && viewMode === 'split') syncFrom(driver.current);
    updateMounted();
  }, [layouts, syncFrom, syncScroll, viewMode, updateMounted]);

  // Zoom keeps the anchor line on the same document position.
  const lastZoom = useRef(zoom);
  useLayoutEffect(() => {
    const prev = lastZoom.current;
    lastZoom.current = zoom;
    if (prev === zoom) return;
    for (const side of ['source', 'target'] as const) {
      const el = element(side);
      if (!el) continue;
      const anchor = el.scrollTop + el.clientHeight * ANCHOR;
      const ratio = (anchor - PANE_PADDING) / prev;
      setScroll(side, ratio * zoom + PANE_PADDING - el.clientHeight * ANCHOR);
    }
    updateMounted();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);

  useEffect(() => {
    const onResize = () => updateMounted();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [updateMounted]);

  // Fit-to-width: the widest page fills the visible pane (until the user zooms).
  useEffect(() => {
    const el = viewMode === 'target' ? targetRef.current : sourceRef.current;
    if (!el || pages.length === 0) return;
    const widest = Math.max(...pages.map((p) => p.width));
    const fit = () => {
      // 48px pane padding + room for the vertical scrollbar.
      const available = el.clientWidth - 2 * 24 - 4;
      if (available > 0) useUiStore.getState().applyFitZoom(available / widest);
    };
    fit();
    // Defer to the next frame: zooming resizes content inside the observed pane.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [pages, viewMode]);

  // Navigation handle for outline, citations and the annotation list.
  useEffect(() => {
    const scrollToNode = (nodeId: NodeId): boolean => {
      const block = useDocumentStore.getState().blocks[nodeId];
      if (!block) return false;
      const sourceEl = sourceRef.current;
      const targetEl = targetRef.current;
      const sourceTop = (sourceGeo.offsets[block.pageIndex] ?? 0) + block.bbox[1] * zoom;
      const placed = layouts[block.pageIndex]?.byId.get(nodeId);
      const targetTop = (targetGeo.offsets[block.pageIndex] ?? 0) + (placed?.y ?? block.bbox[1]) * zoom;
      const leader: Side = viewMode === 'target' ? 'target' : 'source';
      driver.current = leader;
      if (sourceEl) setScroll('source', sourceTop - sourceEl.clientHeight * 0.25);
      if (targetEl) setScroll('target', targetTop - targetEl.clientHeight * 0.25);
      updateMounted();
      return true;
    };
    registerView({
      scrollToNode,
      getPosition: () => (viewMode === 'target' ? targetRef.current?.scrollTop : sourceRef.current?.scrollTop) ?? 0,
      setPosition: (position) => {
        const leader: Side = viewMode === 'target' ? 'target' : 'source';
        driver.current = leader;
        setScroll(leader, position);
        if (viewMode === 'split') syncFrom(leader);
        updateMounted();
      },
    });
    return () => registerView(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceGeo, targetGeo, layouts, zoom, viewMode, syncFrom, updateMounted]);

  const contentStyle = { paddingTop: PANE_PADDING, paddingBottom: PANE_PADDING, gap: PAGE_GAP };

  return (
    <div className={`split view-${viewMode}`}>
      <div className="pane-head">
        <span>原文</span>
        <span className="muted">English</span>
      </div>
      <div className="pane-divider" />
      <div className="pane-head">
        <span>译文</span>
        <span className="muted">简体中文</span>
        <TargetProgress />
      </div>
      <div className="pane source-pane" ref={sourceRef} onScroll={onScroll('source')}>
        <div className="pane-content" style={contentStyle}>
          {pages.map((page) => (
            <SourcePage key={page.index} page={page} mounted={mountedSource.has(page.index)} />
          ))}
        </div>
      </div>
      <div className="pane-divider" />
      <div
        className="pane target-pane"
        ref={targetRef}
        onScroll={onScroll('target')}
        onMouseUp={(e) => captureTargetSelection(e)}
        onMouseDown={() => useUiStore.getState().selection && useUiStore.getState().set({ selection: null })}
      >
        <div className="pane-content" style={contentStyle}>
          {layouts.map((layout) => (
            <TargetPage key={layout.pageIndex} layout={layout} mounted={mountedTarget.has(layout.pageIndex)} />
          ))}
        </div>
      </div>
    </div>
  );
}

function TargetProgress() {
  const progress = useTranslationProgress();
  if (progress.total === 0) return null;
  const pct = Math.round((progress.committed / progress.total) * 100);
  return (
    <span className="head-progress" title={`${progress.committed}/${progress.total} 段已翻译`}>
      <span className="bar">
        <span style={{ width: `${pct}%` }} />
      </span>
      {pct}%
    </span>
  );
}
