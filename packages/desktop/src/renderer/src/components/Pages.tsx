import { memo, useState } from 'react';
import type { PageInfo } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import type { PageLayout } from '../layout/faithful';
import { hasEngineApi, transcribeDocPage } from '../platform';
import { PdfRegion } from './PdfRegion';
import { SourceOverlay } from './SourceOverlay';
import { TextBlock } from './blocks/TextBlock';
import { RegionBlock } from './blocks/RegionBlock';

const NO_ORIGIN = [0, 0] as const;

function ScannedTranscribePill({ pageIndex, label, title }: { pageIndex: number; label: string; title?: string }) {
  const docId = useDocumentStore((s) => s.doc?.docId);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!docId || !hasEngineApi) {
    return <span className="page-quality" title={title}>{label}</span>;
  }
  return (
    <button
      type="button"
      className="page-quality"
      style={{ cursor: busy ? 'wait' : 'pointer', border: '1px solid var(--border)', pointerEvents: 'auto' }}
      disabled={busy}
      title={err || title || '调用当前配置的视觉模型按需转录此扫描/损坏页为可翻译文本'}
      onClick={async (e) => {
        e.stopPropagation();
        setBusy(true);
        setErr(null);
        try {
          await transcribeDocPage(docId, pageIndex, { autoTranslate: true });
        } catch (failure) {
          setErr(failure instanceof Error ? failure.message : String(failure));
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? 'AI 视觉转录中…' : err ? `转录失败：${err.slice(0, 28)}` : `${label} · 点击 AI 转录`}
    </button>
  );
}

/** Original page: pdf.js canvas plus the interaction overlay. */
export const SourcePage = memo(function SourcePage({ page, mounted }: { page: PageInfo; mounted: boolean }) {
  const zoom = useUiStore((s) => s.zoom);
  const blocks = useDocumentStore((s) => s.pageBlocks[page.index]);
  const quality = useDocumentStore((s) => s.pageQualities[page.index]);
  const hasGlyphWarning = Boolean(quality?.reasons.some((r) => r.includes('异常字形')));
  return (
    <div className="page" data-page={page.index} style={{ width: page.width * zoom, height: page.height * zoom }}>
      {mounted && (
        <>
          <PdfRegion pageIndex={page.index} cssScale={zoom} pixelScale={zoom} className="page-canvas" lazy />
          {blocks && <SourceOverlay blocks={blocks} origin={NO_ORIGIN} width={page.width} height={page.height} zoom={zoom} />}
        </>
      )}
      {mounted && quality?.state === 'uncertain' && (
        hasGlyphWarning ? (
          <ScannedTranscribePill pageIndex={page.index} label="字形异常" title={quality.reasons.join('；')} />
        ) : (
          <span className="page-quality" title={quality.reasons.join('；')}>结构待核对</span>
        )
      )}
      {mounted && quality?.state === 'unsupported' && (
        <ScannedTranscribePill pageIndex={page.index} label="扫描页 / 无文本层" title={quality.reasons.join('；')} />
      )}
    </div>
  );
});

/**
 * Translated page in faithful layout. Blocks are sized natively at `zoom`
 * (no CSS `transform: scale`) so Chinese typography uses crisp native font
 * hinting and figures map 1:1 to physical display pixels at every zoom level.
 */
export const TargetPage = memo(function TargetPage({ layout, mounted }: { layout: PageLayout; mounted: boolean }) {
  const zoom = useUiStore((s) => s.zoom);
  const blocks = useDocumentStore((s) => s.pageBlocks[layout.pageIndex]);
  const unsupported = useDocumentStore((s) => s.pageQualities[layout.pageIndex]?.state === 'unsupported');
  return (
    <div className="page target" data-page={layout.pageIndex} style={{ width: layout.width * zoom, height: layout.height * zoom }}>
      {mounted && unsupported && <PdfRegion pageIndex={layout.pageIndex} cssScale={zoom} pixelScale={zoom} className="page-canvas" />}
      {mounted && blocks && !unsupported && (
        <div className="page-inner" style={{ width: layout.width * zoom, height: layout.height * zoom }}>
          {blocks.map((block) => {
            const placed = layout.byId.get(block.id);
            if (!placed) return null;
            return placed.render === 'text' ? (
              <TextBlock key={block.id} block={block} layout={placed} zoom={zoom} />
            ) : (
              <RegionBlock key={block.id} block={block} layout={placed} zoom={zoom} />
            );
          })}
        </div>
      )}
      {mounted && !blocks && <div className="page-analyzing">正在分析版面…</div>}
    </div>
  );
});
