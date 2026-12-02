/**
 * NotebookLM-inspired interactive Guided Walkthrough Player.
 *
 * Features:
 * - Step timeline navigation with keyboard `← / →` support
 * - Live reader page synchronization (optional toggle)
 * - High-DPI cropped PDF figure preview from the live Engine API
 * - Expandable Socratic self-check Q&A cards
 * - One-click `.pptx` presentation export directly from the walkthrough
 */

import { useEffect, useState } from 'react';
import type { PresentationTheme, WalkthroughSpec } from '@babelpaper/engine';
import { artifactPptxDownloadUrl, docFigureCropUrl } from '../platform';
import { gotoPage } from '../controllers/navigation';
import { MarkdownView } from './MarkdownView';
import {
  IconBook,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconDownload,
  IconSparkle,
} from './icons';

const THEME_LABELS: Array<{ id: PresentationTheme; label: string }> = [
  { id: 'academic', label: '学术蓝' },
  { id: 'dark', label: '暗夜极客' },
  { id: 'minimal', label: '纸感极简' },
];

export function WalkthroughViewer({
  artifactId,
  spec,
  onJumpAndClose,
}: {
  artifactId: string;
  spec: WalkthroughSpec;
  onJumpAndClose: (pageIndex: number) => void;
}) {
  const [stepIdx, setStepIdx] = useState(0);
  const [autoSync, setAutoSync] = useState(true);
  const [showAnswer, setShowAnswer] = useState(false);
  const [exportTheme, setExportTheme] = useState<PresentationTheme>('academic');
  const [imgError, setImgError] = useState(false);
  const [zoomedImg, setZoomedImg] = useState<string | null>(null);

  const steps = spec.steps;
  const current = steps[Math.min(stepIdx, Math.max(0, steps.length - 1))];

  useEffect(() => {
    setShowAnswer(false);
    setImgError(false);
    if (autoSync && current) {
      gotoPage(current.pageIndex);
    }
  }, [stepIdx, autoSync, current?.pageIndex]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setStepIdx((i) => Math.min(steps.length - 1, i + 1));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setStepIdx((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [steps.length]);

  if (!current) return <p className="muted">导读步骤为空。</p>;

  const cropUrl = current.figureCrop
    ? docFigureCropUrl(spec.docId, current.figureCrop.pageIndex, current.figureCrop.region)
    : null;
  const pct = Math.round(((stepIdx + 1) / Math.max(1, steps.length)) * 100);

  return (
    <div className="wt-player">
      <div className="wt-header-card">
        <div className="wt-header-info">
          <div className="wt-eyebrow">
            <IconSparkle size={13} />
            <span>交互式流程导读 · 共 {steps.length} 步 · 约 {spec.estimatedMinutes} 分钟</span>
            {spec.audience && <span className="wt-audience-tag">{spec.audience}</span>}
          </div>
          {spec.subtitle && <p className="wt-subtitle">{spec.subtitle}</p>}
        </div>
        <div className="wt-header-controls">
          <label className="wt-sync-toggle" title="切换导读步骤时，自动滚动背后阅读器到对应原页">
            <input type="checkbox" checked={autoSync} onChange={(e) => setAutoSync(e.target.checked)} />
            <span>联动翻页</span>
          </label>
          <div className="wt-pptx-group">
            <div className="wt-theme-pills" role="group" aria-label="PPT 导出主题">
              {THEME_LABELS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={exportTheme === t.id ? 'on' : ''}
                  onClick={() => setExportTheme(t.id)}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <a
              className="btn primary wt-export-btn"
              href={artifactPptxDownloadUrl(artifactId, exportTheme)}
              download
              title="直接将本导读及 PDF 原图裁剪导出为 16:9 PowerPoint (.pptx)"
            >
              <IconDownload size={13} /> 导出 .pptx
            </a>
          </div>
        </div>
      </div>

      <div className="wt-progress-track" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </div>

      <div className="wt-timeline" role="tablist" aria-label="导读步骤导航">
        {steps.map((s, idx) => (
          <button
            key={s.index}
            type="button"
            role="tab"
            aria-selected={idx === stepIdx}
            className={`wt-step-pill${idx === stepIdx ? ' on' : ''}${idx < stepIdx ? ' visited' : ''}`}
            onClick={() => setStepIdx(idx)}
          >
            <span className="wt-step-num">{s.index}</span>
            <span className="wt-step-label">{s.title}</span>
          </button>
        ))}
      </div>

      <div className={`wt-stage${cropUrl && !imgError ? ' has-figure' : ''}`}>
        <div className="wt-stage-main">
          <div className="wt-stage-head">
            <div className="wt-stage-badges">
              {current.badge && <span className="wt-stage-badge">{current.badge}</span>}
              <span className="wt-stage-index">
                Step {current.index} / {steps.length}
              </span>
            </div>
            <button
              type="button"
              className="md-cite"
              title="关闭弹窗并定位至该页原文"
              onClick={() => onJumpAndClose(current.pageIndex)}
            >
              <IconBook size={12} /> 跳至第 {current.pageIndex + 1} 页
            </button>
          </div>

          <h3 className="wt-stage-title">{current.title}</h3>
          {current.summary && <div className="wt-tldr">{current.summary}</div>}

          <div className="wt-narrative">
            <MarkdownView content={current.explanation} />
          </div>

          {current.keyPoints.length > 0 && (
            <div className="wt-keypoints">
              <div className="wt-section-label">核心要点</div>
              <ul>
                {current.keyPoints.map((kp, i) => (
                  <li key={i}>{kp}</li>
                ))}
              </ul>
            </div>
          )}

          {current.quote && (
            <blockquote className="wt-quote">
              <span>“{current.quote}”</span>
              <button type="button" className="md-cite subtle" onClick={() => onJumpAndClose(current.pageIndex)}>
                p.{current.pageIndex + 1}
              </button>
            </blockquote>
          )}

          {current.question && (
            <div className="wt-qa-card">
              <button
                type="button"
                className="wt-qa-toggle"
                aria-expanded={showAnswer}
                onClick={() => setShowAnswer((v) => !v)}
              >
                <span className="wt-qa-q">
                  <strong>思考自测：</strong>
                  {current.question}
                </span>
                {showAnswer ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
              </button>
              {showAnswer && current.answer && <div className="wt-qa-a">{current.answer}</div>}
            </div>
          )}
        </div>

        {cropUrl && !imgError && current.figureCrop && (
          <aside className="wt-figure-panel">
            <div className="wt-figure-head">
              <span>PDF 原图精准裁剪</span>
              <button
                type="button"
                className="md-cite subtle"
                onClick={() => onJumpAndClose(current.figureCrop!.pageIndex)}
              >
                p.{current.figureCrop.pageIndex + 1}
              </button>
            </div>
            <button
              type="button"
              className="wt-figure-frame"
              title="点击放大查看高清裁剪图"
              onClick={() => setZoomedImg(cropUrl)}
            >
              <img src={cropUrl} alt={current.figureCrop.caption || current.title} onError={() => setImgError(true)} />
            </button>
            {current.figureCrop.caption && <p className="wt-figure-caption">{current.figureCrop.caption}</p>}
          </aside>
        )}
      </div>

      <div className="wt-footer-nav">
        <button
          type="button"
          className="btn"
          disabled={stepIdx <= 0}
          onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
        >
          <IconChevronLeft size={14} /> 上一步
        </button>
        <span className="muted small">支持键盘 ← / → 切换导读步骤</span>
        <button
          type="button"
          className="btn primary"
          disabled={stepIdx >= steps.length - 1}
          onClick={() => setStepIdx((i) => Math.min(steps.length - 1, i + 1))}
        >
          下一步 <IconChevronRight size={14} />
        </button>
      </div>

      {zoomedImg && (
        <div className="img-lightbox" role="dialog" aria-label="原图放大预览" onClick={() => setZoomedImg(null)}>
          <div className="img-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <img src={zoomedImg} alt={current.figureCrop?.caption || current.title} />
          </div>
        </div>
      )}
    </div>
  );
}
