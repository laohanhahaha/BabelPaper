import { memo } from 'react';
import type { Block } from '@babelpaper/core';
import type { BlockLayout } from '../../layout/faithful';
import { useUiStore } from '../../store/uiStore';
import { PdfRegion } from '../PdfRegion';
import { BlockChrome } from './BlockChrome';

/** A figure, table, equation or untranslated block: the original pixels, cropped from the page. */
export const RegionBlock = memo(function RegionBlock({
  block,
  layout,
  zoom = 1,
}: {
  block: Block;
  layout: BlockLayout;
  zoom?: number;
}) {
  const hovered = useUiStore((s) => s.hover?.nodeId === block.id);
  const setHover = useUiStore((s) => s.setHover);
  // Pad slightly so anti-aliased edges and thin rules are not clipped.
  const pad = 1.5;
  const region = [block.bbox[0] - pad, block.bbox[1] - pad, block.bbox[2] + pad, block.bbox[3] + pad] as const;
  return (
    <div
      className={`tblock region k-${block.kind}${hovered ? ' hovered' : ''}`}
      data-node={block.id}
      style={{
        left: (layout.x - pad) * zoom,
        top: (layout.y - pad) * zoom,
        width: (layout.width + 2 * pad) * zoom,
        height: (layout.boxHeight + 2 * pad) * zoom,
      }}
      onMouseEnter={() => setHover({ nodeId: block.id, segment: null, side: 'target' })}
      onMouseLeave={() => setHover(null)}
    >
      <PdfRegion pageIndex={block.pageIndex} region={region} cssScale={zoom} pixelScale={zoom} lazy />
      <BlockChrome nodeId={block.id} />
    </div>
  );
});
