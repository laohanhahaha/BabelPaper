import { memo, useEffect, useRef, useState } from 'react';
import type { BBox } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { renderRegion } from '../pdf/pdfRender';

interface Props {
  pageIndex: number;
  /** Region in page points; whole page when omitted. */
  region?: BBox;
  /** CSS px per point for the element size (1 inside a zoom-transformed page). */
  cssScale?: number;
  /** Backing resolution per point (the effective zoom). */
  pixelScale: number;
  /** Defer rendering until near the viewport. */
  lazy?: boolean;
  className?: string;
}

/** A canvas showing part of the original PDF, re-rendered (debounced) when resolution changes. */
export const PdfRegion = memo(function PdfRegion({ pageIndex, region, cssScale = 1, pixelScale, lazy, className }: Props) {
  const pdf = useDocumentStore((s) => s.pdf);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(!lazy);
  const renderedScale = useRef(0);
  const regionKey = region?.map((v) => v.toFixed(1)).join(',') ?? 'page';

  useEffect(() => {
    if (!lazy || near) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), {
      rootMargin: '800px 0px',
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [lazy, near]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!pdf || !canvas || !near) return;
    // First paint immediately; zoom changes wait for the gesture to settle.
    const delay = renderedScale.current === 0 ? 0 : 160;
    let handle: ReturnType<typeof renderRegion> | null = null;
    const timer = window.setTimeout(() => {
      handle = renderRegion(pdf, pageIndex, canvas, { region, cssScale, pixelScale });
      handle.promise.then(
        () => (renderedScale.current = pixelScale),
        (error: unknown) => console.warn('render failed', error),
      );
    }, delay);
    return () => {
      window.clearTimeout(timer);
      handle?.cancel();
    };
    // regionKey stands in for `region`, which is a fresh array on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdf, pageIndex, regionKey, cssScale, pixelScale, near]);

  const width = region ? region[2] - region[0] : undefined;
  const height = region ? region[3] - region[1] : undefined;
  return (
    <canvas
      ref={canvasRef}
      className={className}
      style={width !== undefined ? { width: width * cssScale, height: (height ?? 0) * cssScale } : undefined}
    />
  );
});
