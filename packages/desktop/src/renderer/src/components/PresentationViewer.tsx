/**
 * Interactive 16:9 Widescreen Slide Deck Previewer & real `.pptx` downloader.
 *
 * Previews Agent-generated presentations with live cropped PDF figures, theme
 * switching (`academic` / `dark` / `minimal`), clickable `[p.N]` provenance
 * tags, presenter speaker notes, and slide thumbnail strip.
 */

import { useEffect, useState } from 'react';
import type { PresentationSpec, PresentationTheme } from '@babelpaper/engine';
import { artifactPptxDownloadUrl, docFigureCropUrl } from '../platform';
import { IconChevronLeft, IconChevronRight, IconDownload, IconImage } from './icons';

const THEMES: Array<{ id: PresentationTheme; label: string }> = [
  { id: 'academic', label: '学术蓝' },
  { id: 'dark', label: '暗夜极客' },
  { id: 'minimal', label: '纸感极简' },
];

export function PresentationViewer({
  artifactId,
  spec,
  onJumpAndClose,
}: {
  artifactId: string;
  spec: PresentationSpec;
  onJumpAndClose: (pageIndex: number) => void;
}) {
  const [slideIdx, setSlideIdx] = useState(0);
  const [theme, setTheme] = useState<PresentationTheme>(spec.theme ?? 'academic');
  const [imgBroken, setImgBroken] = useState<Record<number, boolean>>({});

  const slides = spec.slides;
  const slide = slides[Math.min(slideIdx, Math.max(0, slides.length - 1))];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setSlideIdx((i) => Math.min(slides.length - 1, i + 1));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setSlideIdx((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [slides.length]);

  if (!slide) return <p className="muted">暂无幻灯片内容。</p>;

  const cropUrl =
    slide.figureCrop && !imgBroken[slide.index]
      ? docFigureCropUrl(spec.docId, slide.figureCrop.pageIndex, slide.figureCrop.region)
      : null;

  return (
    <div className="deck-viewer">
      <div className="deck-toolbar">
        <div className="deck-meta">
          <span className="deck-badge">16:9 演示文稿 · {slides.length} 页</span>
          {spec.embeddedFigureCount > 0 && (
            <span className="deck-badge accent">
              <IconImage size={12} /> 嵌入 {spec.embeddedFigureCount} 张 PDF 原图
            </span>
          )}
        </div>
        <div className="deck-actions">
          <div className="wt-theme-pills" role="group" aria-label="幻灯片主题">
            {THEMES.map((t) => (
              <button key={t.id} type="button" className={theme === t.id ? 'on' : ''} onClick={() => setTheme(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
          <a
            className="btn primary"
            href={artifactPptxDownloadUrl(artifactId, theme === spec.theme ? undefined : theme)}
            download
          >
            <IconDownload size={13} /> 下载 .pptx 演示文稿
          </a>
        </div>
      </div>

      <div className={`deck-canvas theme-${theme} layout-${slide.layout}${cropUrl ? ' has-img' : ''}`}>
        {slide.layout === 'title' ? (
          <div className="deck-title-layout">
            <span className="deck-title-pill">BabelPaper · 论文/手册结构化导读汇报</span>
            <h2>{slide.title}</h2>
            {(slide.subtitle || spec.subtitle) && <p className="deck-title-sub">{slide.subtitle || spec.subtitle}</p>}
            <div className="deck-title-meta">
              <span>源文档：{spec.docTitle}</span>
              <span>共 {slides.length} 页</span>
            </div>
          </div>
        ) : (
          <div className="deck-content-layout">
            <div className="deck-slide-head">
              {slide.section && <span className="deck-section-tag">{slide.section}</span>}
              <h3>{slide.title}</h3>
            </div>

            <div className={`deck-slide-body${cropUrl ? ' split' : ''}`}>
              <div className="deck-slide-text">
                {slide.callout && <div className="deck-callout">{slide.callout}</div>}
                {slide.layout === 'agenda' ? (
                  <div className="deck-agenda-grid">
                    {slide.bullets.map((b, idx) => (
                      <div key={idx} className="deck-agenda-card">
                        <span className="deck-agenda-num">0{idx + 1}</span>
                        <span>{b}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <ul className="deck-bullets">
                    {slide.bullets.map((b, idx) => (
                      <li key={idx}>{b}</li>
                    ))}
                  </ul>
                )}
              </div>

              {cropUrl && slide.figureCrop && (
                <div className="deck-figure-box">
                  <div className="deck-figure-img-wrap">
                    <img
                      src={cropUrl}
                      alt={slide.figureCrop.caption || slide.title}
                      onError={() => setImgBroken((prev) => ({ ...prev, [slide.index]: true }))}
                    />
                  </div>
                  <div className="deck-figure-cap">
                    <span>{slide.figureCrop.caption || `原文档第 ${slide.figureCrop.pageIndex + 1} 页原图`}</span>
                    <button
                      type="button"
                      className="md-cite subtle"
                      onClick={() => onJumpAndClose(slide.figureCrop!.pageIndex)}
                    >
                      p.{slide.figureCrop.pageIndex + 1}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="deck-slide-foot">
              <div className="deck-foot-cites">
                <span>{spec.docTitle.slice(0, 42)}</span>
                {slide.citations.map((p) => (
                  <button key={p} type="button" className="md-cite subtle" onClick={() => onJumpAndClose(p)}>
                    p.{p + 1}
                  </button>
                ))}
              </div>
              <span className="deck-page-num">
                {slideIdx + 1} / {slides.length}
              </span>
            </div>
          </div>
        )}
      </div>

      {slide.speakerNotes && (
        <div className="deck-notes">
          <strong>演讲备注（PowerPoint 备注栏同步写入）：</strong>
          <p>{slide.speakerNotes}</p>
        </div>
      )}

      <div className="deck-nav-row">
        <button
          type="button"
          className="btn"
          disabled={slideIdx <= 0}
          onClick={() => setSlideIdx((i) => Math.max(0, i - 1))}
        >
          <IconChevronLeft size={14} /> 上一页
        </button>
        <div className="deck-strip" role="tablist" aria-label="幻灯片缩略导航">
          {slides.map((s, idx) => (
            <button
              key={s.index}
              type="button"
              role="tab"
              aria-selected={idx === slideIdx}
              className={`deck-thumb${idx === slideIdx ? ' on' : ''}`}
              title={`${s.index}. ${s.title}`}
              onClick={() => setSlideIdx(idx)}
            >
              <span className="deck-thumb-n">{s.index}</span>
              <span className="deck-thumb-t">{s.title}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          className="btn primary"
          disabled={slideIdx >= slides.length - 1}
          onClick={() => setSlideIdx((i) => Math.min(slides.length - 1, i + 1))}
        >
          下一页 <IconChevronRight size={14} />
        </button>
      </div>
    </div>
  );
}
