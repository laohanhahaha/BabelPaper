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
  return (
    <div className="page" data-page={page.index} style={{ width: page.width * zoom, height: page.height * zoom }}>
      {mounted && (
        <>
          <PdfRegion pageIndex={page.index} cssScale={zoom} pixelScale={zoom} className="page-canvas" />
          {blocks && <SourceOverlay blocks={blocks} origin={NO_ORIGIN} width={page.width} height={page.height} zoom={zoom} />}
        </>
      )}
    </div>
  );
});

/**
 * Translated page in faithful layout. Content is laid out in page points and
 * scaled with a transform, so text measured at zoom 1 wraps identically at
 * every zoom level.
 */
export const TargetPage = memo(function TargetPage({ layout, mounted }: { layout: PageLayout; mounted: boolean }) {
  const zoom = useUiStore((s) => s.zoom);
  const blocks = useDocumentStore((s) => s.pageBlocks[layout.pageIndex]);
  return (
    <div className="page target" data-page={layout.pageIndex} style={{ width: layout.width * zoom, height: layout.height * zoom }}>
      {mounted && blocks && (
        <div className="page-inner" style={{ width: layout.width, height: layout.height, transform: `scale(${zoom})` }}>
          {blocks.map((block) => {
            const placed = layout.byId.get(block.id);
            if (!placed) return null;
            return placed.render === 'text' ? (
              <TextBlock key={block.id} block={block} layout={placed} />
            ) : (
              <RegionBlock key={block.id} block={block} layout={placed} pixelScale={zoom} />
            );
          })}
        </div>
      )}
      {mounted && !blocks && <div className="page-analyzing">正在分析版面…</div>}
    </div>
  );
});
