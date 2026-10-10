/**
 * Renders translated segments. Every character rendered here is part of
 * `segmentsText(segments)` so DOM offsets equal span offsets.
 */

import { memo } from 'react';
import type { Inline, Segment } from '@babelpaper/core';

function InlineNode({ inline }: { inline: Inline }) {
  switch (inline.type) {
    case 'text':
      return <>{inline.text}</>;
    case 'term':
      return (
        <span className="term" data-term={inline.source}>
          {inline.text}
        </span>
      );
    case 'citation':
      return (
        <span className="cite" data-keys={inline.keys.join(',')}>
          {inline.display}
        </span>
      );
    case 'figureRef':
      return (
        <span className="figref" data-target={inline.target ?? ''}>
          {inline.display}
        </span>
      );
  }
}

export const Segments = memo(function Segments({ segments }: { segments: readonly Segment[] }) {
  return (
    <>
      {segments.map((segment) => (
        <span key={segment.index} className="seg" data-seg={segment.index}>
          {segment.inlines.map((inline, i) => (
            <InlineNode key={i} inline={inline} />
          ))}
        </span>
      ))}
    </>
  );
});
