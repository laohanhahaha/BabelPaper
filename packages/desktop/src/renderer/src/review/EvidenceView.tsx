import { useEffect, useState } from 'react';
import { readingOrderFor, diagnoseLayout, type EvidenceRenderInput, type BBox, type EngineClient } from '@babelpaper/core';
import type { EvidenceViewApi } from '../../../shared/ipc';
import { useDocumentStore } from '../store/documentStore';
import { useAnnotationStore } from '../store/annotationStore';
import { useUiStore } from '../store/uiStore';
import { loadPdf } from '../pdf/pdfRender';
import { SourcePage, TargetPage } from '../components/Pages';
import { ReadingPage } from '../components/ReadingView';
import { clearBlockMeasurements, layoutFaithfulPage } from '../layout/faithful';
import { measureTextHeight } from '../layout/textMeasure';
import './evidence.css';
import { setEvidencePixelScale } from './renderScale';
import { evidenceCaptureScale } from '../../../shared/evidenceScale';
import { nodeEvidenceRegion } from '../../../shared/evidenceRegion';

const api = (window as unknown as { babelEvidence: EvidenceViewApi }).babelEvidence;
const noop = () => {};
const readOnly = async (): Promise<never> => { throw new Error('检查截图不可执行文档操作'); };
const readOnlyEngine: EngineClient = { name: 'Evidence renderer', simulated: false, openDocument: readOnly, closeDocument: readOnly,
  requestTranslation: readOnly, reprioritize: readOnly, retranslate: readOnly, cancel: readOnly, subscribe: () => noop };

/** This window never opens a user project or connects to the engine. */
export function EvidenceView() {
  const [input, setInput] = useState<EvidenceRenderInput | null>(null);
  useEffect(() => {
    void (async () => {
      const value = await api.input();
      setEvidencePixelScale(value.request.scale ?? 1.5);
      const pdf = await loadPdf(value.data);
      const s = value.snapshot;
      const blocks = Object.fromEntries(s.pageBlocks.flatMap((page) => (page ?? []).map((b) => [b.id, b])));
      useDocumentStore.setState({ engine: readOnlyEngine, doc: s.doc, pages: s.pages, pdf, pageBlocks: s.pageBlocks.map((p) => p ?? undefined), blocks,
        translations: s.translations, targetLayouts: Object.fromEntries(s.targetLayouts.map((p) => [`${p.pageIndex}:${p.mode}`, p])),
        references: s.references, pageQualities: s.pageQualities });
      useAnnotationStore.setState({ annotations: s.annotations });
      useUiStore.setState({ zoom: 1, hover: null, active: null, selection: null, flash: null });
      document.documentElement.dataset.theme = 'light';
      document.documentElement.dataset.paper = 'white';
      document.body.classList.add('evidence-body');
      await document.fonts.ready;
      clearBlockMeasurements();
      setInput(value);
    })().catch((error) => api.failed(String(error)));
  }, []);
  useEffect(() => {
    if (!input) return;
    let disposed = false;
    void (async () => {
      const until = Date.now() + 20_000;
      for (;;) {
        const canvases = [...document.querySelectorAll<HTMLCanvasElement>('canvas')];
        if (canvases.some((c) => c.dataset.renderError)) throw new Error('PDF 页面栅格渲染失败');
        if (canvases.length && canvases.every((c) => c.dataset.renderReady === 'true')) break;
        // A target page with no figures has no PDF canvas.
        if (!canvases.length && input.request.mode === 'faithful') break;
        if (Date.now() > until) throw new Error('截图等待 PDF 渲染超时');
        await new Promise((r) => setTimeout(r, 30));
      }
      // Chromium's offscreen compositor can omit GPU-backed canvases from a
      // CDP screenshot. Freeze completed rasters as decoded PNG images first.
      // This changes only the isolated evidence DOM, with identical CSS bounds.
      for (const canvas of document.querySelectorAll<HTMLCanvasElement>('canvas')) {
        const image = new Image();
        image.className = canvas.className;
        image.style.cssText = canvas.style.cssText;
        image.style.display = 'block';
        image.src = canvas.toDataURL('image/png');
        await image.decode();
        canvas.replaceWith(image);
      }
      await document.fonts.ready;
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      if (disposed) return;
      const root = document.querySelector<HTMLElement>('.evidence-sheet')!;
      const stage = document.querySelector<HTMLElement>('.evidence-page')!;
      for (const [i, block] of (input.snapshot.pageBlocks[input.request.pageIndex] ?? []).entries()) {
        const row = stage.querySelector<HTMLElement>(`[data-row="${CSS.escape(block.id)}"]`);
        if (row) { row.style.position = 'relative'; const badge = document.createElement('span'); badge.className = 'evidence-number'; badge.textContent = String(i + 1); row.append(badge); }
      }
      const scale = input.request.scale ?? 1.5;
      let clip = { x: 0, y: 0, width: Math.ceil(root.scrollWidth), height: Math.ceil(root.scrollHeight) };
      const pageRect = stage.getBoundingClientRect();
      const geometry = (input.snapshot.pageBlocks[input.request.pageIndex] ?? []).map(block => {
        const escaped = CSS.escape(block.id);
        const element = stage.querySelector<HTMLElement>(`[data-row="${escaped}"], [data-node="${escaped}"], [data-source-node="${escaped}"]`);
        const r = element?.getBoundingClientRect();
        return { nodeId: block.id, rect: (r ? [r.left - pageRect.x, r.top - pageRect.y, r.right - pageRect.x, r.bottom - pageRect.y] : block.bbox) as BBox };
      });
      const region = input.request.region ?? (input.request.nodeIds?.length
        ? nodeEvidenceRegion(geometry, input.request.nodeIds, stage.scrollWidth, stage.scrollHeight, input.request.referenceGeometry) : undefined);
      if (region) {
        const rect = stage.getBoundingClientRect();
        const right = Math.min(region[2], stage.scrollWidth); const bottom = Math.min(region[3], stage.scrollHeight);
        if (right <= region[0] || bottom <= region[1]) throw new Error('截图区域超出页面');
        clip = { x: rect.x + region[0], y: rect.y + region[1], width: right - region[0], height: bottom - region[1] };
      }
      const captureScale = evidenceCaptureScale(clip.width, clip.height, scale, !!input.request.region);
      const nodes: Array<{ nodeId: string; rect: BBox }> = [];
      for (const node of geometry) {
        const box = node.rect.map((n, i) => n + (i % 2 ? pageRect.y : pageRect.x));
        if (box[2]! < clip.x || box[0]! > clip.x + clip.width || box[3]! < clip.y || box[1]! > clip.y + clip.height) continue;
        nodes.push({ nodeId: node.nodeId, rect: box.map((n, i) => Math.round((n - (i % 2 ? clip.y : clip.x)) * captureScale)) as unknown as BBox });
      }
      const diagnostics = [...stage.querySelectorAll<HTMLElement>('[data-text-root]')].filter((el) => el.scrollWidth > el.clientWidth + 2).map((el) => `horizontal overflow: ${el.dataset.textRoot}`);
      const layoutDiagnostics = input.request.mode === 'source' ? [] : diagnoseLayout(geometry.filter(node => stage.querySelector(`[data-row="${CSS.escape(node.nodeId)}"], [data-node="${CSS.escape(node.nodeId)}"]`)),
        input.snapshot.pageBlocks[input.request.pageIndex] ?? [], stage.scrollWidth, stage.scrollHeight, input.request.mode);
      for (const el of stage.querySelectorAll<HTMLElement>('[data-text-root]')) if (el.scrollWidth > el.clientWidth + 2) layoutDiagnostics.push({ code: 'horizontal-overflow', nodeIds: [el.dataset.textRoot!],
        message: 'Text extends beyond its available width.', measurements: { overflow: el.scrollWidth - el.clientWidth, availableWidth: el.clientWidth } });
      if (captureScale < scale) diagnostics.unshift(`Full-page overview reduced to scale ${captureScale}; request enlarged crops to inspect small text and formulas.`);
      api.ready({ clip, width: Math.ceil(clip.width * captureScale), height: Math.ceil(clip.height * captureScale), nodes, geometry, diagnostics, layoutDiagnostics,
        coordinates: { pageOriginInImage: [(pageRect.x - clip.x) * captureScale, (pageRect.y - clip.y) * captureScale],
          pixelsPerPageUnit: [captureScale, captureScale], pageSize: [stage.scrollWidth, stage.scrollHeight] } });
    })().catch((error) => { if (!disposed) api.failed(String(error)); });
    return () => { disposed = true; };
  }, [input]);
  if (!input) return <div>正在渲染检查页…</div>;
  const { snapshot: s, request } = input;
  const page = s.pages[request.pageIndex]!;
  const blocks = s.pageBlocks[request.pageIndex] ?? [];
  const notes = s.annotations.filter((a) => blocks.some((b) => b.id === a.nodeId));
  const plan = s.targetLayouts.find((p) => p.pageIndex === page.index && p.mode === 'faithful');
  const layout = layoutFaithfulPage(page, blocks, s.translations, measureTextHeight, plan);
  return <div className="evidence-sheet">
    <header>第 {page.index + 1} / {s.pages.length} 页 · {request.mode === 'source' ? '原文' : request.mode === 'faithful' ? '译文 · 原版' : '对照阅读'} · {s.doc.title}</header>
    <div className="evidence-content"><div className="evidence-page" style={{ width: request.mode === 'reading' ? Math.max(1100, page.width * 2 + 56) : page.width }}>
      {request.mode === 'source' ? <SourcePage page={page} mounted /> : request.mode === 'faithful' ? <TargetPage layout={layout} mounted />
        : <ReadingPage pageIndex={page.index} blocks={readingOrderFor(blocks, s.targetLayouts.find(plan => plan.pageIndex === page.index && plan.mode === 'reading')).filter((b) => !['header', 'footer'].includes(b.kind))} zoom={1} mounted estimate={0} onMeasure={noop} />}
      {request.mode !== 'reading' && blocks.map((block, i) => { const placed = layout.byId.get(block.id);
        return <span key={block.id} className="evidence-number" style={{ left: (request.mode === 'source' ? block.bbox[0] : placed?.x ?? block.bbox[0]) - 18,
          top: request.mode === 'source' ? block.bbox[1] : placed?.y ?? block.bbox[1] }}>{i + 1}</span>; })}
    </div><aside className="evidence-notes"><h3>文档批注</h3>{notes.length ? notes.map((a, i) => <article key={a.id}>
      <b>批注 {i + 1} · {blocks.findIndex((b) => b.id === a.nodeId) + 1} 号块</b>
      <div>{a.quote}</div><p>{a.note || (a.kind === 'underline' ? '下划线' : '高亮')}</p>
    </article>) : <p>本页无批注</p>}</aside></div>
  </div>;
}
