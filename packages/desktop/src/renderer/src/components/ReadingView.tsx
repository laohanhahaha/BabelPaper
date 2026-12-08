/**
 * Manual / Publisher Reflow Mode ("形态 A · 中文手册精排"):
 *
 * Breaks free from cramped English PDF column boxes and arbitrary page-bottom
 * sentence cuts:
 * 1. Cross-column & cross-page split paragraphs are stitched into ONE continuous,
 *    natural Chinese paragraph while preserving per-sentence source anchors.
 * 2. Cross-page continuation tables (`Table N (continued)`) merge into a single
 *    cohesive table card following Chinese publishing conventions (上表下图:
 *    table caption above, figure caption below).
 * 3. Technical manual admonitions (`Note`, `Warning`, `Caution`, `Important`, `Tip`)
 *    render as structured callout boxes.
 * 4. On >12-page manuals, untranslated pages collapse into compact On-Demand
 *    Section/Page cards (with one-click page or whole-section translation) instead
 *    of flooding 1,500 pages with empty gray skeletons.
 * 5. Supports both Split (`对开`: synchronized original PDF on left + Chinese
 *    Manual on right) and Target-only (`译文`: centered book sheet).
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  buildManualDocumentFlow,
  hasAnyPageTranslationActivity,
  isTranslatable,
  type Block,
  type ManualFlowItem,
  type NodeId,
} from '@babelpaper/core';
import { useDocumentStore, useEngine } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { pageOffsets } from '../layout/scrollSync';
import { gotoPage, registerView, rememberAnchor, restoreAnchor } from '../controllers/navigation';
import { captureTargetSelection } from '../controllers/targetSelection';
import { markScrollActivity } from '../controllers/interaction';
import { hasEngineApi, prioritizeDocPage, translateDocPages } from '../platform';
import { SourcePage } from './Pages';
import { PdfRegion } from './PdfRegion';
import { Segments } from './blocks/Segments';
import { targetTextHandlers, useTargetHighlights } from './blocks/targetText';
import { BlockChrome } from './blocks/BlockChrome';
import { IconTranslateBridge } from './icons';

const EMPTY: never[] = [];
const OVERSCAN_PX = 1200;

async function triggerRangeTranslation(docId: string, startPage: number, endPage: number): Promise<void> {
  const pages: number[] = [];
  for (let p = startPage; p <= endPage; p++) pages.push(p);
  if (pages.length === 0) return;

  if (hasEngineApi) {
    await translateDocPages(docId, pages);
    return;
  }
  const state = useDocumentStore.getState();
  const engine = state.engine;
  if (!engine) return;
  const ids: NodeId[] = [];
  for (const p of pages) {
    for (const b of state.pageBlocks[p] ?? []) {
      if (isTranslatable(b.kind)) ids.push(b.id);
    }
  }
  if (ids.length > 0) {
    await engine.requestTranslation(docId, ids, 'visible');
  }
}

/** Inline constituent block inside a stitched or single paragraph; preserves sentence hover, selection, & annotations. */
const ManualInlineBlock = memo(function ManualInlineBlock({
  block,
  isContinuation,
}: {
  block: Block;
  isContinuation: boolean;
}) {
  const translation = useDocumentStore((s) => s.translations[block.id]);
  const hover = useUiStore((s) => (s.hover?.nodeId === block.id ? s.hover : null));
  const active = useUiStore((s) => (s.active?.nodeId === block.id ? s.active.segment : null));
  const flash = useUiStore((s) => (s.flash?.nodeId === block.id ? s.flash.nonce : null));
  const engine = useEngine();
  const docId = useDocumentStore((s) => s.doc?.docId);
  const rootRef = useRef<HTMLSpanElement>(null);

  const segments = translation?.segments ?? EMPTY;
  const state = translation?.state ?? 'pending';
  useTargetHighlights(block.id, segments, rootRef);

  return (
    <span
      className={`manual-inline-block s-${state}${hover ? ' hovered' : ''}${flash ? ' flashed' : ''}`}
      data-node={block.id}
      data-row={isContinuation ? undefined : block.id}
      {...targetTextHandlers(block, segments)}
    >
      <span
        ref={rootRef}
        className="tgt-text manual-inline-text"
        data-text-root={block.id}
        data-hover-seg={hover?.segment ?? undefined}
        data-active-seg={active ?? undefined}
      >
        {segments.length > 0 ? (
          <Segments segments={segments} />
        ) : state === 'translating' ? (
          <span className="manual-streaming-pill">正在精译…</span>
        ) : (
          <span className="manual-untranslated-src">{block.sourceText}</span>
        )}
      </span>
      {state === 'failed' && (
        <button
          type="button"
          className="manual-inline-retry"
          onClick={() => docId && void engine.retranslate(docId, block.id)}
        >
          重试
        </button>
      )}
    </span>
  );
});

const ManualHeadingView = memo(function ManualHeadingView({
  item,
  zoom,
}: {
  item: Extract<ManualFlowItem, { kind: 'heading' }>;
  zoom: number;
}) {
  const { block, level, sectionRange } = item;
  const translation = useDocumentStore((s) => s.translations[block.id]);
  const hover = useUiStore((s) => (s.hover?.nodeId === block.id ? s.hover : null));
  const active = useUiStore((s) => (s.active?.nodeId === block.id ? s.active.segment : null));
  const docId = useDocumentStore((s) => s.doc?.docId);
  const rootRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);

  const segments = translation?.segments ?? EMPTY;
  useTargetHighlights(block.id, segments, rootRef);

  const baseSize = level === 1 ? 22 : level === 2 ? 18 : 15.5;
  const secPages = sectionRange ? sectionRange[1] - sectionRange[0] + 1 : 0;

  const onTranslateSection = async () => {
    if (!docId || !sectionRange || busy) return;
    setBusy(true);
    try {
      await triggerRangeTranslation(docId, sectionRange[0], sectionRange[1]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`manual-heading lv-${level}${hover ? ' hovered' : ''}`}
      data-node={block.id}
      data-row={block.id}
      style={{ fontSize: `${Math.round(baseSize * zoom * 10) / 10}px` }}
      {...targetTextHandlers(block, segments)}
    >
      <div className="manual-heading-main">
        <div
          ref={rootRef}
          className="tgt-text sans bold"
          data-text-root={block.id}
          data-hover-seg={hover?.segment ?? undefined}
          data-active-seg={active ?? undefined}
        >
          {segments.length > 0 ? <Segments segments={segments} /> : block.sourceText}
        </div>
        {sectionRange && secPages >= 1 && (
          <button
            type="button"
            className="manual-sec-translate-btn tactile"
            disabled={busy}
            title={`按需精译本节（第 ${sectionRange[0] + 1}–${sectionRange[1] + 1} 页，自动跨页断句缝合）`}
            onClick={(e) => {
              e.stopPropagation();
              void onTranslateSection();
            }}
          >
            <IconTranslateBridge size={12} />
            <span>
              {busy
                ? '精译中…'
                : secPages === 1
                  ? `译本节 p.${sectionRange[0] + 1}`
                  : `译本节 p.${sectionRange[0] + 1}–${sectionRange[1] + 1}`}
            </span>
          </button>
        )}
      </div>
      <BlockChrome nodeId={block.id} />
    </div>
  );
});

const ManualParagraphView = memo(function ManualParagraphView({
  item,
  zoom,
}: {
  item: Extract<ManualFlowItem, { kind: 'paragraph' }>;
  zoom: number;
}) {
  const firstBlock = item.blocks[0]!;
  const lastBlock = item.blocks[item.blocks.length - 1]!;
  const rule = useDocumentStore((s) =>
    s.targetLayouts[`${firstBlock.pageIndex}:reading`]?.rules.find((r) => r.nodeId === firstBlock.id),
  );

  const fontSize = Math.max(13.5, Math.min(18, 15.5 * (rule?.preferredFontScale ?? 1))) * zoom;
  const lineHeight = rule?.lineHeight ? Math.max(1.65, rule.lineHeight) : 1.8;

  const body = (
    <div
      className={`manual-para${item.listMarker ? ' is-list' : ''}`}
      data-row={firstBlock.id}
      style={{
        fontSize: `${Math.round(fontSize * 10) / 10}px`,
        lineHeight,
        marginTop: rule?.gapBefore ? `${Math.round(rule.gapBefore * zoom)}px` : undefined,
      }}
    >
      {item.blocks.map((b, idx) => (
        <ManualInlineBlock key={b.id} block={b} isContinuation={idx > 0} />
      ))}
      {item.spansCrossPage && (
        <button
          type="button"
          className="manual-stitch-badge"
          title={`已将第 ${firstBlock.pageIndex + 1} 页底与第 ${lastBlock.pageIndex + 1} 页顶的断句缝合为完整中文自然段（点击查看续页）`}
          onClick={(e) => {
            e.stopPropagation();
            gotoPage(lastBlock.pageIndex);
          }}
        >
          跨页缝合 p.{firstBlock.pageIndex + 1}→{lastBlock.pageIndex + 1}
        </button>
      )}
      <BlockChrome nodeId={firstBlock.id} />
    </div>
  );

  if (item.callout) {
    return (
      <aside className={`manual-callout is-${item.callout.kind}`}>
        <div className="manual-callout-head">{item.callout.badge}</div>
        {body}
      </aside>
    );
  }

  return body;
});

const ManualCaptionText = memo(function ManualCaptionText({
  block,
  zoom,
}: {
  block: Block;
  zoom: number;
}) {
  const translation = useDocumentStore((s) => s.translations[block.id]);
  const hover = useUiStore((s) => (s.hover?.nodeId === block.id ? s.hover : null));
  const active = useUiStore((s) => (s.active?.nodeId === block.id ? s.active.segment : null));
  const rootRef = useRef<HTMLDivElement>(null);
  const segments = translation?.segments ?? EMPTY;
  useTargetHighlights(block.id, segments, rootRef);

  return (
    <figcaption
      className={`manual-caption${hover ? ' hovered' : ''}`}
      data-node={block.id}
      style={{ fontSize: `${Math.round(13 * zoom * 10) / 10}px` }}
      {...targetTextHandlers(block, segments)}
    >
      <div
        ref={rootRef}
        className="tgt-text"
        data-text-root={block.id}
        data-hover-seg={hover?.segment ?? undefined}
        data-active-seg={active ?? undefined}
      >
        {segments.length > 0 ? <Segments segments={segments} /> : block.sourceText}
      </div>
    </figcaption>
  );
});

const ManualVisualView = memo(function ManualVisualView({
  item,
  zoom,
}: {
  item: Extract<ManualFlowItem, { kind: 'visual' }>;
  zoom: number;
}) {
  const primary = item.visualBlocks[0]!;
  const isTable = item.visualKind === 'table';

  return (
    <figure className={`manual-visual-card is-${item.visualKind}`} data-row={primary.id} data-node={primary.id}>
      {/* Chinese publishing convention (GB/T): Table captions sit ABOVE the table ("上表下图") */}
      {isTable && item.captionBlock && <ManualCaptionText block={item.captionBlock} zoom={zoom} />}

      <div className="manual-visual-crops">
        {item.visualBlocks.map((vb, idx) => {
          const pad = 3;
          const region = [vb.bbox[0] - pad, vb.bbox[1] - pad, vb.bbox[2] + pad, vb.bbox[3] + pad] as const;
          const w = Math.max(40, region[2] - region[0]);
          const h = Math.max(24, region[3] - region[1]);
          const scale = Math.min(zoom * 1.12, 720 / w);
          return (
            <div key={vb.id} className="manual-visual-part">
              {idx > 0 && (
                <div className="manual-table-cont-bar">
                  <span>↳ 续上表 · 原文第 {vb.pageIndex + 1} 页</span>
                </div>
              )}
              <div className="crop manual-crop" style={{ width: w * scale, height: h * scale }}>
                <PdfRegion pageIndex={vb.pageIndex} region={region} cssScale={scale} pixelScale={Math.max(scale, 1.5)} lazy />
              </div>
            </div>
          );
        })}
      </div>

      {!isTable && item.captionBlock && <ManualCaptionText block={item.captionBlock} zoom={zoom} />}
    </figure>
  );
});

const ManualAuxiliaryView = memo(function ManualAuxiliaryView({
  block,
  zoom,
}: {
  block: Block;
  zoom: number;
}) {
  const translation = useDocumentStore((s) => s.translations[block.id]);
  const segments = translation?.segments ?? EMPTY;
  const rootRef = useRef<HTMLDivElement>(null);
  useTargetHighlights(block.id, segments, rootRef);

  return (
    <div
      className={`manual-aux is-${block.kind}`}
      data-node={block.id}
      data-row={block.id}
      style={{ fontSize: `${Math.round(12.5 * zoom * 10) / 10}px` }}
      {...(isTranslatable(block.kind) ? targetTextHandlers(block, segments) : {})}
    >
      <div ref={rootRef} className="tgt-text" data-text-root={block.id}>
        {segments.length > 0 ? <Segments segments={segments} /> : block.sourceText}
      </div>
    </div>
  );
});

const ManualPageSection = memo(function ManualPageSection({
  pageIndex,
  totalPages,
  items,
  analyzed,
  hasTranslation,
  sectionBoundsForPage,
  zoom,
  mounted,
  estimate,
  onMeasure,
}: {
  pageIndex: number;
  totalPages: number;
  items: ManualFlowItem[];
  analyzed: boolean;
  hasTranslation: boolean;
  sectionBoundsForPage?: readonly [number, number];
  zoom: number;
  mounted: boolean;
  estimate: number;
  onMeasure(pageIndex: number, height: number): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const docId = useDocumentStore((s) => s.doc?.docId);
  const [busy, setBusy] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !mounted) return;
    const measureNow = () => onMeasure(pageIndex, el.getBoundingClientRect().height);
    measureNow();
    const observer = new ResizeObserver(measureNow);
    observer.observe(el);
    return () => observer.disconnect();
  }, [mounted, pageIndex, onMeasure, analyzed, hasTranslation, items.length]);

  const translatePageOrRange = async (lo: number, hi: number) => {
    if (!docId || busy) return;
    setBusy(true);
    try {
      await triggerRangeTranslation(docId, lo, hi);
    } finally {
      setBusy(false);
    }
  };

  // On long documents (>12 pages), collapse completely untranslated pages into an informative On-Demand Card
  const compactUntranslated = totalPages > 12 && analyzed && !hasTranslation;

  if (!mounted) {
    return <div className="manual-page-slot" data-reading-page={pageIndex} style={{ height: estimate }} />;
  }

  if (!analyzed) {
    return (
      <section ref={ref} className="manual-page-card is-analyzing" data-reading-page={pageIndex}>
        <div className="manual-page-divider">
          <span>第 {pageIndex + 1} 页 · 正在提取章节与跨页结构…</span>
        </div>
      </section>
    );
  }

  if (items.length === 0) {
    return (
      <section ref={ref} className="manual-page-empty" data-reading-page={pageIndex}>
        <span className="manual-page-pill">p.{pageIndex + 1}</span>
      </section>
    );
  }

  if (compactUntranslated) {
    const headings = items.filter((it): it is Extract<ManualFlowItem, { kind: 'heading' }> => it.kind === 'heading');
    const visuals = items.filter((it): it is Extract<ManualFlowItem, { kind: 'visual' }> => it.kind === 'visual');
    const firstPara = items.find((it): it is Extract<ManualFlowItem, { kind: 'paragraph' }> => it.kind === 'paragraph');
    const secSpan = sectionBoundsForPage;
    const secPages = secSpan ? secSpan[1] - secSpan[0] + 1 : 0;

    return (
      <section ref={ref} className="manual-ondemand-card" data-reading-page={pageIndex}>
        <div className="manual-ondemand-meta">
          <span className="manual-page-pill">第 {pageIndex + 1} 页</span>
          {headings.length > 0 ? (
            <div className="manual-ondemand-titles">
              {headings.map((h) => (
                <span key={h.id} className={`manual-ondemand-h lv-${h.level}`}>
                  {h.block.sourceText}
                </span>
              ))}
            </div>
          ) : firstPara ? (
            <span className="manual-ondemand-preview">{firstPara.stitchedSource.slice(0, 110)}…</span>
          ) : null}
          {visuals.length > 0 && (
            <span className="manual-ondemand-tag">
              含 {visuals.length} 处图表
            </span>
          )}
        </div>
        <div className="manual-ondemand-actions">
          <button
            type="button"
            className="manual-ondemand-btn primary tactile"
            disabled={busy}
            onClick={() => void translatePageOrRange(pageIndex, pageIndex)}
          >
            <IconTranslateBridge size={13} />
            <span>{busy ? '精译中…' : `精译第 ${pageIndex + 1} 页`}</span>
          </button>
          {secSpan && secPages > 1 && (
            <button
              type="button"
              className="manual-ondemand-btn tactile"
              disabled={busy}
              onClick={() => void translatePageOrRange(secSpan[0], secSpan[1])}
            >
              <span>译本节 p.{secSpan[0] + 1}–{secSpan[1] + 1}</span>
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section ref={ref} className="manual-page-flow" data-reading-page={pageIndex}>
      <div className="manual-page-gutter">
        <button
          type="button"
          className="manual-page-pill clickable"
          title={`对应原 PDF 第 ${pageIndex + 1} 页`}
          onClick={() => gotoPage(pageIndex)}
        >
          p.{pageIndex + 1}
        </button>
      </div>
      <div className="manual-page-content">
        {items.map((item) => {
          switch (item.kind) {
            case 'heading':
              return <ManualHeadingView key={item.id} item={item} zoom={zoom} />;
            case 'paragraph':
              return <ManualParagraphView key={item.id} item={item} zoom={zoom} />;
            case 'visual':
              return <ManualVisualView key={item.id} item={item} zoom={zoom} />;
            case 'auxiliary':
              return <ManualAuxiliaryView key={item.id} block={item.block} zoom={zoom} />;
          }
        })}
      </div>
    </section>
  );
});

/** Single-page Manual renderer exported for offscreen Visual Review (`EvidenceView`). */
export const ReadingPage = memo(function ReadingPage({
  pageIndex,
  blocks,
  zoom,
  mounted,
  estimate,
  onMeasure,
}: {
  pageIndex: number;
  blocks: Block[];
  zoom: number;
  mounted: boolean;
  estimate: number;
  onMeasure(pageIndex: number, height: number): void;
}) {
  const targetLayouts = useDocumentStore((s) => s.targetLayouts);
  const items = useMemo(() => {
    const arr: (readonly Block[] | undefined)[] = [];
    arr[pageIndex] = blocks;
    return buildManualDocumentFlow(pageIndex + 1, arr, targetLayouts)[pageIndex] ?? EMPTY;
  }, [pageIndex, blocks, targetLayouts]);

  return (
    <ManualPageSection
      pageIndex={pageIndex}
      totalPages={1}
      items={items}
      analyzed
      hasTranslation
      zoom={zoom}
      mounted={mounted}
      estimate={estimate}
      onMeasure={onMeasure}
    />
  );
});

interface RowGeometry {
  nodeId: NodeId;
  top: number;
  bottom: number;
}

function findVisibleSet(offsets: readonly { top: number; height: number }[], scrollTop: number, viewHeight: number): Set<number> {
  const next = new Set<number>();
  if (offsets.length === 0) return next;
  const minY = scrollTop - OVERSCAN_PX;
  const maxY = scrollTop + viewHeight + OVERSCAN_PX;
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]!.top + offsets[mid]!.height < minY) lo = mid + 1;
    else hi = mid;
  }
  for (let p = lo; p < offsets.length; p++) {
    if (offsets[p]!.top > maxY) break;
    if (offsets[p]!.top + offsets[p]!.height >= minY) next.add(p);
  }
  return next;
}

export function ReadingView() {
  const pages = useDocumentStore((s) => s.pages);
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const translations = useDocumentStore((s) => s.translations);
  const targetLayouts = useDocumentStore((s) => s.targetLayouts);
  const outline = useDocumentStore((s) => s.outline);
  const zoom = useUiStore((s) => s.zoom);
  const viewMode = useUiStore((s) => s.viewMode);
  const syncScroll = useUiStore((s) => s.syncScroll);

  const showSourceSplit = viewMode === 'split';

  const manualRef = useRef<HTMLDivElement>(null);
  const sourceRef = useRef<HTMLDivElement>(null);
  const frame = useRef(0);
  const sourceFrame = useRef(0);
  const measurementFrame = useRef(0);
  const syncingSource = useRef(false);
  const syncingManual = useRef(false);
  const rows = useRef<RowGeometry[]>([]);
  const jump = useRef<NodeId | null>(null);

  const [mountedManual, setMountedManual] = useState<Set<number>>(new Set([0, 1, 2]));
  const [mountedSource, setMountedSource] = useState<Set<number>>(new Set([0, 1]));
  const [measured, setMeasured] = useState<Record<number, number>>({});

  const manualFlow = useMemo(
    () => buildManualDocumentFlow(pages.length, pageBlocks, targetLayouts, outline),
    [pages.length, pageBlocks, targetLayouts, outline],
  );

  // Map every page to its enclosing outline section `[startPage, endPage]` (capped at 10p batch)
  const sectionByPage = useMemo(() => {
    const map = new Map<number, readonly [number, number]>();
    if (outline.length === 0) return map;
    for (let i = 0; i < outline.length; i++) {
      const cur = outline[i]!;
      let end = pages.length - 1;
      for (let j = i + 1; j < outline.length; j++) {
        if (outline[j]!.level <= cur.level && outline[j]!.pageIndex > cur.pageIndex) {
          end = Math.max(cur.pageIndex, outline[j]!.pageIndex - 1);
          break;
        }
      }
      const boundedEnd = Math.min(end, cur.pageIndex + 9);
      for (let p = cur.pageIndex; p <= boundedEnd; p++) {
        if (!map.has(p)) map.set(p, [cur.pageIndex, boundedEnd]);
      }
    }
    return map;
  }, [outline, pages.length]);

  const pageHasTranslation = useMemo(
    () => pages.map((_, p) => hasAnyPageTranslationActivity(pageBlocks[p], translations)),
    [pages, pageBlocks, translations],
  );

  const manualGeometry = useMemo(() => {
    let top = 24;
    return pages.map((page, pageIndex) => {
      const analyzed = pageBlocks[pageIndex] !== undefined;
      const hasTrans = pageHasTranslation[pageIndex] ?? false;
      let fallbackHeight: number;
      if (pages.length > 12 && analyzed && !hasTrans) {
        fallbackHeight = 82;
      } else if (!analyzed) {
        fallbackHeight = Math.round(Math.max(140, page.height * 0.25 * zoom));
      } else {
        fallbackHeight = Math.round(Math.max(180, page.height * 0.78 * zoom));
      }
      const height = measured[pageIndex] ?? fallbackHeight;
      const entry = { top, height };
      top += height + 10;
      return entry;
    });
  }, [pages, pageBlocks, pageHasTranslation, measured, zoom]);

  const sourceHeights = useMemo(() => pages.map((p) => p.height), [pages]);
  const widestSource = useMemo(() => pages.reduce((m, p) => Math.max(m, p.width), 0), [pages]);
  const sourceGeo = useMemo(() => pageOffsets(sourceHeights, zoom), [sourceHeights, zoom]);

  const geoRef = useRef(manualGeometry);
  geoRef.current = manualGeometry;

  const syncSourceToPage = useCallback(
    (pageIndex: number, progressInPage = 0) => {
      if (!showSourceSplit || !syncScroll) return;
      const sEl = sourceRef.current;
      if (!sEl || pageIndex < 0 || pageIndex >= sourceGeo.offsets.length) return;
      const pageTop = sourceGeo.offsets[pageIndex]!;
      const pageH = (sourceHeights[pageIndex] ?? 800) * zoom;
      const targetScroll = Math.max(0, pageTop + pageH * Math.max(0, Math.min(0.85, progressInPage)) - sEl.clientHeight * 0.2);
      if (Math.abs(sEl.scrollTop - targetScroll) > 4) {
        syncingSource.current = true;
        sEl.scrollTop = targetScroll;
      }
    },
    [showSourceSplit, syncScroll, sourceGeo.offsets, sourceHeights, zoom],
  );

  const reportManualScroll = useCallback(
    (driveSource = false) => {
      const el = manualRef.current;
      if (!el) return;
      const geo = geoRef.current;
      const top = el.scrollTop;
      const next = findVisibleSet(geo, top, el.clientHeight);
      setMountedManual((prev) => (prev.size === next.size && [...next].every((p) => prev.has(p)) ? prev : next));

      // Binary-search active page at 1/3 viewport line
      const anchorY = top + el.clientHeight * 0.3;
      let activePage = 0;
      let lo = 0;
      let hi = Math.max(0, geo.length - 1);
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (geo[mid]!.top <= anchorY) lo = mid;
        else hi = mid - 1;
      }
      activePage = lo;

      if (useUiStore.getState().currentPage !== activePage) {
        useUiStore.getState().set({ currentPage: activePage });
      }
      const docState = useDocumentStore.getState();
      if (docState.doc && !docState.pageBlocks[activePage]) {
        void prioritizeDocPage(docState.doc.docId, activePage);
      }

      if (driveSource && geo[activePage]) {
        const g = geo[activePage]!;
        const frac = g.height > 0 ? (anchorY - g.top) / g.height : 0;
        syncSourceToPage(activePage, frac);
      }
    },
    [syncSourceToPage],
  );

  const reportSourceScroll = useCallback(
    (driveManual = false) => {
      const sEl = sourceRef.current;
      if (!sEl) return;
      const top = sEl.scrollTop;
      const viewH = sEl.clientHeight;
      const minY = top - OVERSCAN_PX;
      const maxY = top + viewH + OVERSCAN_PX;
      const next = new Set<number>();
      for (let i = 0; i < sourceGeo.offsets.length; i++) {
        const pTop = sourceGeo.offsets[i]!;
        const pEnd = pTop + (sourceHeights[i] ?? 0) * zoom;
        if (pTop > maxY) break;
        if (pEnd >= minY) next.add(i);
      }
      setMountedSource((prev) => (prev.size === next.size && [...next].every((p) => prev.has(p)) ? prev : next));

      if (driveManual && syncScroll && manualRef.current) {
        const anchorY = top + viewH * 0.3;
        let pIdx = 0;
        for (let i = 0; i < sourceGeo.offsets.length; i++) {
          if (sourceGeo.offsets[i]! <= anchorY) pIdx = i;
          else break;
        }
        const mTarget = geoRef.current[pIdx];
        if (mTarget) {
          syncingManual.current = true;
          manualRef.current.scrollTop = Math.max(0, mTarget.top - manualRef.current.clientHeight * 0.18);
          if (useUiStore.getState().currentPage !== pIdx) {
            useUiStore.getState().set({ currentPage: pIdx });
          }
        }
      }
    },
    [sourceGeo.offsets, sourceHeights, syncScroll, zoom],
  );

  const refreshRows = useCallback(
    (preservePosition = false) => {
      const el = manualRef.current;
      if (!el) return;
      const origin = el.getBoundingClientRect().top - el.scrollTop;
      const previousAnchor =
        preservePosition && !jump.current
          ? rows.current.find((row) => row.bottom >= el.scrollTop + el.clientHeight / 3)
          : undefined;
      const anchorOffset = previousAnchor ? previousAnchor.top - el.scrollTop : 0;

      rows.current = [...el.querySelectorAll<HTMLElement>('[data-row]')].map((row) => {
        const bounds = row.getBoundingClientRect();
        return { nodeId: row.dataset.row!, top: bounds.top - origin, bottom: bounds.bottom - origin };
      });

      if (jump.current) {
        const hit = rows.current.find((r) => r.nodeId === jump.current);
        if (hit) {
          el.scrollTop = Math.max(0, hit.top - el.clientHeight * 0.22);
          jump.current = null;
        }
      } else if (previousAnchor) {
        const current = rows.current.find((row) => row.nodeId === previousAnchor.nodeId);
        if (current) el.scrollTop = Math.max(0, current.top - anchorOffset);
      }
      reportManualScroll(false);
    },
    [reportManualScroll],
  );

  const onMeasure = useCallback(
    (pageIndex: number, height: number) => {
      setMeasured((prev) => (Math.abs((prev[pageIndex] ?? 0) - height) < 0.5 ? prev : { ...prev, [pageIndex]: height }));
      if (!measurementFrame.current) {
        measurementFrame.current = requestAnimationFrame(() => {
          measurementFrame.current = 0;
          refreshRows(true);
        });
      }
    },
    [refreshRows],
  );

  useLayoutEffect(() => {
    refreshRows(true);
  }, [manualFlow, refreshRows]);

  useLayoutEffect(() => {
    if (!measurementFrame.current) {
      measurementFrame.current = requestAnimationFrame(() => {
        measurementFrame.current = 0;
        refreshRows();
      });
    }
  }, [mountedManual, manualGeometry, refreshRows]);

  useEffect(() => {
    setMeasured({});
  }, [zoom, pages.length]);

  useEffect(() => {
    if (showSourceSplit) reportSourceScroll(false);
  }, [showSourceSplit, reportSourceScroll]);

  // Scroll source pane only when hovering a *target* block whose source position is outside the visible source viewport
  // (e.g. second half of a cross-page stitched sentence), never fighting pointer interaction on the source pane itself.
  const hoveredTargetNodeId = useUiStore((s) => (s.hover?.side === 'target' ? s.hover.nodeId : null));
  useEffect(() => {
    if (!hoveredTargetNodeId || !showSourceSplit || !syncScroll) return;
    const sEl = sourceRef.current;
    const b = useDocumentStore.getState().blocks[hoveredTargetNodeId];
    if (!b || !sEl) return;
    const pageTop = sourceGeo.offsets[b.pageIndex] ?? 0;
    const blockY = pageTop + b.bbox[1] * zoom;
    const visibleTop = sEl.scrollTop + 24;
    const visibleBottom = sEl.scrollTop + sEl.clientHeight - 24;
    if (blockY >= visibleTop && blockY <= visibleBottom) return;
    const pH = sourceHeights[b.pageIndex] ?? 800;
    syncSourceToPage(b.pageIndex, b.bbox[1] / Math.max(1, pH));
  }, [hoveredTargetNodeId, showSourceSplit, syncScroll, sourceGeo.offsets, sourceHeights, zoom, syncSourceToPage]);

  useEffect(() => {
    const scrollToNode = (nodeId: NodeId): boolean => {
      const el = manualRef.current;
      const block = useDocumentStore.getState().blocks[nodeId];
      if (!el || !block) return false;
      const hit = rows.current.find((r) => r.nodeId === nodeId);
      jump.current = hit ? null : nodeId;
      el.scrollTop = Math.max(0, (hit?.top ?? geoRef.current[block.pageIndex]?.top ?? 0) - el.clientHeight * 0.22);
      useUiStore.getState().set({ currentPage: block.pageIndex });
      setMountedManual((prev) => new Set([...prev, block.pageIndex, Math.max(0, block.pageIndex - 1)]));
      syncSourceToPage(block.pageIndex);
      return true;
    };

    const scrollToPage = (pageIndex: number): boolean => {
      const el = manualRef.current;
      const target = geoRef.current[pageIndex];
      if (!el || !target) return false;
      jump.current = null;
      el.scrollTop = Math.max(0, target.top - 16);
      useUiStore.getState().set({ currentPage: pageIndex });
      setMountedManual((prev) => new Set([...prev, pageIndex]));
      syncSourceToPage(pageIndex, 0);
      return true;
    };

    registerView({
      scrollToNode,
      scrollToPage,
      getPosition: () => manualRef.current?.scrollTop ?? 0,
      setPosition: (p) => {
        if (manualRef.current) manualRef.current.scrollTop = p;
      },
    });
    const savedPage = useUiStore.getState().currentPage;
    restoreAnchor();
    if (savedPage > 0) {
      requestAnimationFrame(() => {
        if (!scrollToPage(savedPage)) reportManualScroll(true);
      });
    } else {
      reportManualScroll(true);
    }
    return () => {
      const el = manualRef.current;
      rememberAnchor(el ? (rows.current.find((r) => r.bottom >= el.scrollTop + el.clientHeight / 3)?.nodeId ?? null) : null);
      cancelAnimationFrame(frame.current);
      cancelAnimationFrame(sourceFrame.current);
      cancelAnimationFrame(measurementFrame.current);
      registerView(null);
    };
  }, [reportManualScroll, syncSourceToPage]);

  return (
    <div className={`manual-stage${showSourceSplit ? ' is-split' : ' is-single'}`}>
      {showSourceSplit && (
        <div
          className="pane source manual-source-pane"
          ref={sourceRef}
          onScroll={() => {
            if (syncingSource.current) {
              syncingSource.current = false;
              reportSourceScroll(false);
              return;
            }
            markScrollActivity();
            if (!sourceFrame.current) {
              sourceFrame.current = requestAnimationFrame(() => {
                sourceFrame.current = 0;
                reportSourceScroll(true);
              });
            }
          }}
        >
          <div className="stack" style={{ width: widestSource * zoom }}>
            {pages.map((page) => (
              <SourcePage key={page.index} page={page} mounted={mountedSource.has(page.index)} />
            ))}
          </div>
        </div>
      )}

      <div
        className="pane manual-reader-pane"
        ref={manualRef}
        onScroll={() => {
          if (syncingManual.current) {
            syncingManual.current = false;
            reportManualScroll(false);
            return;
          }
          markScrollActivity();
          if (!frame.current) {
            frame.current = requestAnimationFrame(() => {
              frame.current = 0;
              reportManualScroll(true);
            });
          }
        }}
        onMouseUp={(e) => captureTargetSelection(e)}
        onMouseDown={() => {
          const ui = useUiStore.getState();
          if (ui.selection || ui.selectionPreview) ui.set({ selection: null, selectionPreview: null });
        }}
      >
        <article className="manual-sheet">
          {pages.map((_, pageIndex) => (
            <ManualPageSection
              key={pageIndex}
              pageIndex={pageIndex}
              totalPages={pages.length}
              items={manualFlow[pageIndex] ?? EMPTY}
              analyzed={pageBlocks[pageIndex] !== undefined}
              hasTranslation={pageHasTranslation[pageIndex] ?? false}
              sectionBoundsForPage={sectionByPage.get(pageIndex)}
              zoom={zoom}
              mounted={mountedManual.has(pageIndex)}
              estimate={manualGeometry[pageIndex]!.height}
              onMeasure={onMeasure}
            />
          ))}
        </article>
      </div>
    </div>
  );
}
