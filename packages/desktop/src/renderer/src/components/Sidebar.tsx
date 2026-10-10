import { memo, useState } from 'react';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { goto } from '../controllers/navigation';
import { PdfRegion } from './PdfRegion';
import { IconGrid, IconList } from './icons';

const THUMB_WIDTH = 150;

export function Sidebar() {
  const [tab, setTab] = useState<'outline' | 'pages'>('outline');
  return (
    <aside className="sidebar">
      <div className="panel-tabs">
        <button className={tab === 'outline' ? 'on' : ''} onClick={() => setTab('outline')}>
          <IconList size={14} /> 目录
        </button>
        <button className={tab === 'pages' ? 'on' : ''} onClick={() => setTab('pages')}>
          <IconGrid size={14} /> 页面
        </button>
      </div>
      <div className="panel-body">{tab === 'outline' ? <Outline /> : <Thumbnails />}</div>
    </aside>
  );
}

function Outline() {
  const outline = useDocumentStore((s) => s.outline);
  const analyzed = useDocumentStore((s) => s.analyzed);
  const translations = useDocumentStore((s) => s.translations);
  const currentPage = useUiStore((s) => s.currentPage);
  if (!analyzed) return <p className="panel-empty">正在分析章节结构…</p>;
  if (outline.length === 0) return <p className="panel-empty">没有识别到章节标题</p>;
  // The last heading at or above the current page is "current".
  const current = outline.reduce((best, e, i) => (e.pageIndex <= currentPage ? i : best), 0);
  return (
    <ul className="outline">
      {outline.map((entry, i) => {
        const translated = translations[entry.nodeId];
        const zh = translated?.state === 'committed' ? translated.segments.map((s) => s.inlines.map((x) => ('text' in x ? x.text : x.display)).join('')).join('') : null;
        return (
          <li key={entry.nodeId} className={`lvl-${Math.min(entry.level, 3)}${i === current ? ' current' : ''}`}>
            <button onClick={() => goto(entry.nodeId)} title={entry.title}>
              <span className="ol-title">{zh ?? entry.title}</span>
              {zh && <span className="ol-sub">{entry.title}</span>}
              <span className="ol-page">{entry.pageIndex + 1}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

const Thumb = memo(function Thumb({ index, width, height, current }: { index: number; width: number; height: number; current: boolean }) {
  const scale = THUMB_WIDTH / width;
  const firstBlock = useDocumentStore((s) => s.pageBlocks[index]?.[0]?.id);
  return (
    <button className={`thumb${current ? ' current' : ''}`} onClick={() => firstBlock && goto(firstBlock)}>
      <div className="thumb-page" style={{ width: THUMB_WIDTH, height: height * scale }}>
        <PdfRegion pageIndex={index} cssScale={scale} pixelScale={scale} lazy />
      </div>
      <span>{index + 1}</span>
    </button>
  );
});

function Thumbnails() {
  const pages = useDocumentStore((s) => s.pages);
  const currentPage = useUiStore((s) => s.currentPage);
  return (
    <div className="thumbs">
      {pages.map((p) => (
        <Thumb key={p.index} index={p.index} width={p.width} height={p.height} current={p.index === currentPage} />
      ))}
    </div>
  );
}
