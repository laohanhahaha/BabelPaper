import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDocumentStore } from '../store/documentStore';
import { usePopoverStore } from '../controllers/popover';
import { PdfRegion } from './PdfRegion';

const MAX_FIG_W = 300;
const MAX_FIG_H = 200;

/** Hover card for citations ("[12]") and figure references ("图 3"). */
export function Popover() {
  const content = usePopoverStore((s) => s.content);
  const rect = usePopoverStore((s) => s.rect);
  const { keep, hideSoon } = usePopoverStore.getState();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    if (!content) return;
    const hide = () => usePopoverStore.getState().hide();
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') hide(); };
    window.addEventListener('scroll', hide, true);
    window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('scroll', hide, true); window.removeEventListener('keydown', escape); };
  }, [content]);

  useLayoutEffect(() => {
    if (!rect || !ref.current) return setPos(null);
    const { width, height } = ref.current.getBoundingClientRect();
    const left = Math.min(window.innerWidth - width - 8, Math.max(8, rect.left + rect.width / 2 - width / 2));
    const below = rect.bottom + 8;
    setPos({ left, top: below + height < window.innerHeight - 8 ? below : rect.top - height - 8 });
  }, [rect, content]);

  if (!content || !rect) return null;
  return createPortal(
    <div
      ref={ref}
      className="popover"
      style={pos ?? { visibility: 'hidden', left: 0, top: 0 }}
      onMouseEnter={keep}
      onMouseLeave={hideSoon}
    >
      {content.kind === 'citation' ? <CitationCard keys={content.keys} /> : <FigureCard target={content.target} display={content.display} />}
    </div>,
    document.body,
  );
}

function CitationCard({ keys }: { keys: string[] }) {
  const references = useDocumentStore((s) => s.references);
  const shown = keys.slice(0, 4);
  return (
    <div className="cite-card">
      {shown.map((key) => {
        const entry = references.find((r) => r.key === key);
        return (
          <div key={key} className="cite-entry">
            <span className="ref-key">[{key}]</span>
            <span>{entry ? entry.text.replace(/^\[\d+\]\s*/, '') : '未在参考文献中找到'}</span>
          </div>
        );
      })}
      {keys.length > shown.length && <div className="muted small">另有 {keys.length - shown.length} 条</div>}
      <div className="muted small">点击跳转到参考文献</div>
    </div>
  );
}

function FigureCard({ target, display }: { target: string | null; display: string }) {
  const block = useDocumentStore((s) => (target ? s.blocks[target] : undefined));
  if (!block) return <div className="muted small">{display}：未找到对应图表</div>;
  const w = block.bbox[2] - block.bbox[0];
  const h = block.bbox[3] - block.bbox[1];
  const scale = Math.min(MAX_FIG_W / w, MAX_FIG_H / h, 1.2);
  return (
    <div className="fig-card">
      <PdfRegion pageIndex={block.pageIndex} region={block.bbox} cssScale={scale} pixelScale={scale} />
      <div className="muted small">
        {display} · 第 {block.pageIndex + 1} 页 · 点击跳转
      </div>
    </div>
  );
}
