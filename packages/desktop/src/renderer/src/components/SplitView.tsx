/**
 * Faithful mode: original pages on the left, translated pages on the right,
 * each in its own scroll container, kept aligned by anchor mapping.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Block, NodeId } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { useTargetLayouts } from '../layout/useTargetLayouts';
import type { PageLayout } from '../layout/faithful';
import { mapAnchor, pageKeypoints, pageOffsets, PAGE_GAP, PANE_PADDING, type Keypoints } from '../layout/scrollSync';
import { registerView, rememberAnchor, restoreAnchor, type ViewHandle } from '../controllers/navigation';
import { captureTargetSelection } from '../controllers/targetSelection';
import { prioritizeDocPage } from '../platform';
import { SourcePage, TargetPage } from './Pages';
import { useTranslationProgress } from './TitleBar';
import { markScrollActivity } from '../controllers/interaction';

/** Fraction of the viewport height used as the sync anchor line. */
const ANCHOR = 1 / 3;
/** Pages mounted beyond the visible ones, in each direction. */
const OVERSCAN_PX = 1200;

type Side = 'source' | 'target';

/** O(log N) binary-search visible window for silky 60fps scrolling on 1000+ page manuals. */
function visiblePages(offsets: number[], heights: number[], zoom: number, top: number, bottom: number): Set<number> {
  const n = offsets.length;
  const set = new Set<number>();
  if (n === 0) return set;
  const minY = top - OVERSCAN_PX;
  const maxY = bottom + OVERSCAN_PX;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const end = offsets[mid]! + (heights[mid] ?? 0) * zoom;
    if (end < minY) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < n; i++) {
    const offset = offsets[i]!;
    if (offset > maxY) break;
    const end = offset + (heights[i] ?? 0) * zoom;
    if (end >= minY) set.add(i);
  }
  return set;
}

/** O(log N) lookup of the page covering a given scroll coordinate `y`. */
function pageAtOffset(offsets: number[], heights: number[], zoom: number, y: number): number {
  const n = offsets.length;
  if (n === 0) return 0;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid]! <= y) lo = mid;
    else hi = mid - 1;
  }
  if (lo + 1 < n && y > offsets[lo]! + (heights[lo] ?? 0) * zoom) return lo + 1;
  return lo;
}

export function SplitView() {
  const pages = useDocumentStore((s) => s.pages);
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const zoom = useUiStore((s) => s.zoom);
  const viewMode = useUiStore((s) => s.viewMode);
  const syncScroll = useUiStore((s) => s.syncScroll);

  const sourceRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<HTMLDivElement>(null);
  /** scrollTop we set programmatically per pane; its echo scroll event is ignored. */
  const expected = useRef<Record<Side, number | null>>({ source: null, target: null });
  const driver = useRef<Side>('source');
  const scrollFrame = useRef(0);
  const paneMetrics = useRef<Record<Side, { height: number; top: number }>>({ source: { height: 0, top: 0 }, target: { height: 0, top: 0 } });
  const [mountedSource, setMountedSource] = useState<Set<number>>(new Set([0, 1]));
  const [mountedTarget, setMountedTarget] = useState<Set<number>>(new Set([0, 1]));
  const layouts = useTargetLayouts(mountedTarget);

  const sourceHeights = useMemo(() => pages.map((p) => p.height), [pages]);
  const targetHeights = useMemo(() => layouts.map((l) => l.height), [layouts]);
  const widestSource = useMemo(() => pages.reduce((m, p) => Math.max(m, p.width), 0), [pages]);
  const widestTarget = useMemo(() => layouts.reduce((m, l) => Math.max(m, l.width), 0), [layouts]);
  const sourceGeo = useMemo(() => ({ heights: sourceHeights, ...pageOffsets(sourceHeights, zoom) }), [sourceHeights, zoom]);
  const targetGeo = useMemo(() => ({ heights: targetHeights, ...pageOffsets(targetHeights, zoom) }), [targetHeights, zoom]);
  // Per-page keypoint cache: streaming a block on 1 page never recomputes all 2,000 pages.
  const kpCache = useRef<Map<number, { height: number; blocks: Block[] | undefined; layout: PageLayout; kp: Keypoints }>>(new Map());
  const keypoints = useMemo<Keypoints[]>(() => {
    const cache = kpCache.current;
    if (cache.size > pages.length) cache.clear();
    return pages.map((page, i) => {
      const blocks = pageBlocks[i];
      const layout = layouts[i]!;
      const hit = cache.get(i);
      if (hit && hit.height === page.height && hit.blocks === blocks && hit.layout === layout) return hit.kp;
      const kp = pageKeypoints(page.height, blocks ?? [], layout);
      cache.set(i, { height: page.height, blocks, layout, kp });
      return kp;
    });
  }, [pages, pageBlocks, layouts]);

  const geometry = useCallback((side: Side) => (side === 'source' ? sourceGeo : targetGeo), [sourceGeo, targetGeo]);
  const element = (side: Side) => (side === 'source' ? sourceRef.current : targetRef.current);

  const setScroll = (side: Side, top: number) => {
    const el = element(side);
    if (!el) return;
    const metrics = paneMetrics.current[side];
    const clamped = Math.max(0, Math.min(top, geometry(side).total - metrics.height));
    if (Math.abs(metrics.top - clamped) < 0.5) return;
    expected.current[side] = clamped;
    metrics.top = clamped;
    el.scrollTop = clamped;
  };

  /** Aligns `follower` to the other pane's anchor line. */
  const syncFrom = useCallback(
    (leader: Side) => {
      const from = element(leader);
      const follower: Side = leader === 'source' ? 'target' : 'source';
      const to = element(follower);
      if (!from || !to) return;
      const fromMetrics = paneMetrics.current[leader]; const toMetrics = paneMetrics.current[follower];
      if (!fromMetrics.height || !toMetrics.height) return;
      const anchor = fromMetrics.top + fromMetrics.height * ANCHOR;
      const mapped = mapAnchor(
        anchor,
        geometry(leader),
        geometry(follower),
        keypoints,
        zoom,
        leader === 'source' ? 'sourceToTarget' : 'targetToSource',
      );
      setScroll(follower, mapped - toMetrics.height * ANCHOR);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [geometry, keypoints, zoom],
  );

  const updateMounted = useCallback(() => {
    for (const side of ['source', 'target'] as const) {
      const el = element(side);
      if (!el) continue;
      const geo = geometry(side);
      const metrics = paneMetrics.current[side];
      if (!metrics.height) continue;
      const next = visiblePages(geo.offsets, geo.heights, zoom, metrics.top, metrics.top + metrics.height);
      const setter = side === 'source' ? setMountedSource : setMountedTarget;
      setter((prev) => (prev.size === next.size && [...next].every((p) => prev.has(p)) ? prev : next));
    }
    // Track the reading position in O(log N) and prioritize on-demand analysis if landing on an unanalyzed page.
    const activeSide: Side = viewMode === 'target' ? 'target' : 'source';
    const geo = geometry(activeSide);
    const { top, height } = paneMetrics.current[activeSide];
    if (!height) return;
    const current = pageAtOffset(geo.offsets, geo.heights, zoom, top + height * ANCHOR);
    if (useUiStore.getState().currentPage !== current) {
      useUiStore.getState().set({ currentPage: current });
      const docState = useDocumentStore.getState();
      if (docState.doc && !docState.pageBlocks[current]) {
        void prioritizeDocPage(docState.doc.docId, current);
      }
    }
  }, [geometry, viewMode, zoom]);


  const onScroll = (side: Side) => () => {
    const el = element(side);
    if (!el) return;
    paneMetrics.current[side].top = el.scrollTop;
    const echo = expected.current[side];
    if (echo !== null && Math.abs(el.scrollTop - echo) < 1.5) {
      expected.current[side] = null;
    } else {
      expected.current[side] = null;
      driver.current = side;
      markScrollActivity();
    }
    if (!scrollFrame.current) scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      if (syncScroll && viewMode === 'split') syncFrom(driver.current);
      updateMounted();
    });
  };

  useEffect(() => () => cancelAnimationFrame(scrollFrame.current), []);

  const layoutActions = useRef({ updateMounted, syncFrom });
  layoutActions.current = { updateMounted, syncFrom };
  useEffect(() => {
    // ResizeObserver reads the viewport after browser layout. Geometry updates
    // can then synchronise using cached sizes, without forced layout in React commits.
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const side: Side = entry.target === sourceRef.current ? 'source' : 'target';
        paneMetrics.current[side].height = entry.contentRect.height;
      }
      layoutActions.current.updateMounted();
      if (useUiStore.getState().syncScroll && useUiStore.getState().viewMode === 'split') layoutActions.current.syncFrom(driver.current);
    });
    if (sourceRef.current) observer.observe(sourceRef.current);
    if (targetRef.current) observer.observe(targetRef.current);
    return () => observer.disconnect();
  }, []);

  // Streaming pushes target blocks down; keep the panes aligned to whichever the user drives.
  const previousGeometry = useRef({ sourceGeo, targetGeo, keypoints, zoom });
  useLayoutEffect(() => {
    const previous = previousGeometry.current;
    previousGeometry.current = { sourceGeo, targetGeo, keypoints, zoom };
    if (driver.current === 'target' && previous.zoom === zoom && previous.targetGeo !== targetGeo && targetRef.current) {
      const pane = paneMetrics.current.target;
      const sourceAnchor = mapAnchor(pane.top + pane.height * ANCHOR, previous.targetGeo,
        previous.sourceGeo, previous.keypoints, zoom, 'targetToSource');
      const targetAnchor = mapAnchor(sourceAnchor, sourceGeo, targetGeo, keypoints, zoom, 'sourceToTarget');
      setScroll('target', targetAnchor - pane.height * ANCHOR);
    }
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
      const pane = paneMetrics.current[side];
      const anchor = pane.top + pane.height * ANCHOR;
      const ratio = (anchor - PANE_PADDING) / prev;
      setScroll(side, ratio * zoom + PANE_PADDING - pane.height * ANCHOR);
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
    const fit = (width: number) => {
      // 48px pane padding + room for the vertical scrollbar.
      const available = width - 2 * 24 - 4;
      if (available > 0) useUiStore.getState().applyFitZoom(available / widest);
    };
    // Defer to the next frame: zooming resizes content inside the observed pane.
    let frame = 0;
    const observer = new ResizeObserver((entries) => {
      cancelAnimationFrame(frame);
      const width = entries[0]?.contentRect.width ?? 0;
      frame = requestAnimationFrame(() => fit(width));
    });
    observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [pages, viewMode]);

  // Navigation handle for outline, citations, Agent jumps and the annotation list.
  const navigation = useRef<ViewHandle | null>(null);
  navigation.current = {
    scrollToNode: (nodeId: NodeId): boolean => {
      const block = useDocumentStore.getState().blocks[nodeId];
      if (!block) return false;
      const sourceEl = sourceRef.current;
      const targetEl = targetRef.current;
      const sourceTop = (sourceGeo.offsets[block.pageIndex] ?? 0) + block.bbox[1] * zoom;
      const placed = layouts[block.pageIndex]?.byId.get(nodeId);
      const targetTop = (targetGeo.offsets[block.pageIndex] ?? 0) + (placed?.y ?? block.bbox[1]) * zoom;
      const leader: Side = viewMode === 'target' ? 'target' : 'source';
      driver.current = leader;
      if (sourceEl) setScroll('source', sourceTop - paneMetrics.current.source.height * 0.25);
      if (targetEl) setScroll('target', targetTop - paneMetrics.current.target.height * 0.25);
      useUiStore.getState().set({ currentPage: block.pageIndex });
      updateMounted();
      return true;
    },
    scrollToPage: (pageIndex: number): boolean => {
      if (pageIndex < 0 || pageIndex >= pages.length) return false;
      const sourceEl = sourceRef.current;
      const targetEl = targetRef.current;
      const sourceTop = Math.max(0, (sourceGeo.offsets[pageIndex] ?? 0) - 16);
      const targetTop = Math.max(0, (targetGeo.offsets[pageIndex] ?? 0) - 16);
      const leader: Side = viewMode === 'target' ? 'target' : 'source';
      driver.current = leader;
      if (sourceEl) setScroll('source', sourceTop);
      if (targetEl) setScroll('target', targetTop);
      useUiStore.getState().set({ currentPage: pageIndex });
      updateMounted();
      return true;
    },
    getPosition: () => paneMetrics.current[viewMode === 'target' ? 'target' : 'source'].top,
    setPosition: (position) => {
      const leader: Side = viewMode === 'target' ? 'target' : 'source';
      driver.current = leader;
      setScroll(leader, position);
      if (viewMode === 'split') syncFrom(leader);
      updateMounted();
    },
  };
  useEffect(() => {
    registerView({
      scrollToNode: (id) => navigation.current?.scrollToNode(id) ?? false,
      scrollToPage: (p) => navigation.current?.scrollToPage?.(p) ?? false,
      getPosition: () => navigation.current?.getPosition() ?? 0,
      setPosition: (p) => navigation.current?.setPosition(p),
    });
    const savedPage = useUiStore.getState().currentPage;
    restoreAnchor();
    if (savedPage > 0) {
      requestAnimationFrame(() => navigation.current?.scrollToPage?.(savedPage));
    }
    return () => {
      const side = driver.current;
      const el = element(side);
      const state = useDocumentStore.getState();
      const pane = el?.getBoundingClientRect();
      const anchor = pane ? pane.top + pane.height * ANCHOR : 0;
      const node = el ? [...el.querySelectorAll<HTMLElement>('[data-node]')].find((n) => n.getBoundingClientRect().bottom >= anchor)?.dataset.node : undefined;
      rememberAnchor(node && state.blocks[node] ? node : null);
      registerView(null);
    };
  }, []);

  const mountedSourceList = useMemo(() => [...mountedSource].filter((i) => i >= 0 && i < pages.length).sort((a, b) => a - b), [mountedSource, pages.length]);
  const mountedTargetList = useMemo(() => [...mountedTarget].filter((i) => i >= 0 && i < layouts.length).sort((a, b) => a - b), [mountedTarget, layouts.length]);
  void PAGE_GAP;

  return (
    <div className={`split view-${viewMode}`}>
      <div className="pane-head">
        <span>原文</span>
        <span className="muted">Source</span>
      </div>
      <div className="pane-divider" />
      <div className="pane-head">
        <span>译文</span>
        <span className="muted">简体中文</span>
        <TargetProgress />
      </div>
      <div className="pane source-pane" ref={sourceRef} onScroll={onScroll('source')}>
        <div
          className="pane-content virtual"
          style={{ height: sourceGeo.total, minWidth: widestSource * zoom + 48 }}
        >
          {mountedSourceList.map((i) => (
            <div key={i} className="page-slot" style={{ top: sourceGeo.offsets[i] ?? 0 }}>
              <SourcePage page={pages[i]!} mounted />
            </div>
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
        <div
          className="pane-content virtual"
          style={{ height: targetGeo.total, minWidth: widestTarget * zoom + 48 }}
        >
          {mountedTargetList.map((i) => (
            <div key={i} className="page-slot" style={{ top: targetGeo.offsets[i] ?? 0 }}>
              <TargetPage layout={layouts[i]!} mounted />
            </div>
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
