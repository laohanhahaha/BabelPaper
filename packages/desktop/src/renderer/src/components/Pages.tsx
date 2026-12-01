import { memo } from 'react';
import type { PageInfo } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import type { PageLayout } from '../layout/faithful';
import { PdfRegion } from './PdfRegion';
import { SourceOverlay } from './SourceOverlay';
import { TextBlock } from './blocks/TextBlock';
import { RegionBlock } from './blocks/RegionBlock';

const NO_ORIGIN = [0, 0] as const;

/** Original page: pdf.js canvas plus the interaction overlay. */
export const SourcePage = memo(function SourcePage({ page, mounted }: { page: PageInfo; mounted: boolean }) {
  const zoom = useUiStore((s) => s.zoom);
  const blocks = useDocumentStore((s) => s.pageBlocks[page.index]);
  const quality = useDocumentStore((s) => s.pageQualities[page.index]);
  return (
    <div className="page" data-page={page.index} style={{ width: page.width * zoom, height: page.height * zoom }}>
      {mounted && (
        <>
          <PdfRegion pageIndex={page.index} cssScale={zoom} pixelScale={zoom} className="page-canvas" lazy />
          {blocks && <SourceOverlay blocks={blocks} origin={NO_ORIGIN} width={page.width} height={page.height} zoom={zoom} />}
        </>
      )}
      {mounted && quality?.state === 'uncertain' && <span className="page-quality" title={quality.reasons.join('；')}>结构待核对</span>}
      {mounted && quality?.state === 'unsupported' && <span className="page-quality">无原生文本层 · 原页阅读</span>}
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
