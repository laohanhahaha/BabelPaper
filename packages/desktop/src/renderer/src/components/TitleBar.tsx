import { useEffect, useState } from 'react';
import { useDocumentStore, translatableIds, useEngine } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { isMac } from '../platform';
import { openPdf } from '../actions';
import {
  IconColumns,
  IconFile,
  IconRows,
  IconSettings,
  IconSidebarLeft,
  IconSidebarRight,
  IconSparkle,
  IconPause,
  IconZoomIn,
  IconZoomOut,
} from './icons';
import { TranslateAllDialog } from './TranslateAllDialog';

export function TitleBar() {
  const doc = useDocumentStore((s) => s.doc);
  const ui = useUiStore();
  const [confirmAll, setConfirmAll] = useState(false);
  const engine = useEngine();
  const progress = useTranslationProgress();

  return (
    <header className={`titlebar${isMac ? ' mac' : ''}`}>
      <div className="tb-left">
        <span className="brand">
          <span className="brand-mark">B</span>
          BabelPaper
        </span>
        <button className="icon-btn" title="打开 PDF (Ctrl+O)" onClick={() => void openPdf()}>
          <IconFile />
        </button>
        <button
          className={`icon-btn${ui.leftOpen ? ' active' : ''}`}
          title="目录与缩略图"
          onClick={() => ui.set({ leftOpen: !ui.leftOpen })}
          disabled={!doc}
        >
          <IconSidebarLeft />
        </button>
      </div>

      <div className="tb-center">
        {doc ? <span className="doc-title" title={doc.title}>{doc.title}</span> : <span className="muted">未打开文档</span>}
      </div>

      <div className="tb-right">
        {doc && (
          <>
            <div className="segmented" title="版式 (Ctrl+M)">
              <button className={ui.layoutMode === 'faithful' ? 'on' : ''} onClick={() => ui.set({ layoutMode: 'faithful' })}>
                <IconColumns size={14} /> 原版
              </button>
              <button className={ui.layoutMode === 'reading' ? 'on' : ''} onClick={() => ui.set({ layoutMode: 'reading' })}>
                <IconRows size={14} /> 对照阅读
              </button>
            </div>
            {ui.layoutMode === 'faithful' && (
              <div className="segmented" title="视图 (Ctrl+1/2/3)">
                <button className={ui.viewMode === 'split' ? 'on' : ''} onClick={() => ui.set({ viewMode: 'split' })}>
                  双栏
                </button>
                <button className={ui.viewMode === 'target' ? 'on' : ''} onClick={() => ui.set({ viewMode: 'target' })}>
                  译文
                </button>
                <button className={ui.viewMode === 'source' ? 'on' : ''} onClick={() => ui.set({ viewMode: 'source' })}>
                  原文
                </button>
              </div>
            )}
            <div className="zoom">
              <button className="icon-btn" title="缩小 (Ctrl+-)" onClick={() => ui.zoomBy(-1)}>
                <IconZoomOut />
              </button>
              <button
                className={`zoom-value${ui.fitWidth ? ' fit' : ''}`}
                title={ui.fitWidth ? '适应宽度（点击切换为 100%）' : '点击适应宽度'}
                onClick={() => (ui.fitWidth ? ui.setZoom(1) : ui.set({ fitWidth: true }))}
              >
                {Math.round(ui.zoom * 100)}%
              </button>
              <button className="icon-btn" title="放大 (Ctrl+=)" onClick={() => ui.zoomBy(1)}>
                <IconZoomIn />
              </button>
            </div>
            {progress.remaining > 0 ? (
              progress.active ? (
                <button className="btn" title="暂停排队中的翻译" onClick={() => void engine.cancel(doc.docId)}>
                  <IconPause size={14} /> 暂停
                </button>
              ) : (
                <button className="btn primary" onClick={() => setConfirmAll(true)}>
                  <IconSparkle size={14} /> 翻译全文
                </button>
              )
            ) : null}
          </>
        )}
        <button className="icon-btn" title="设置" onClick={() => ui.set({ settingsOpen: true })}>
          <IconSettings />
        </button>
        <button
          className={`icon-btn${ui.rightOpen ? ' active' : ''}`}
          title="批注与详情"
          onClick={() => ui.set({ rightOpen: !ui.rightOpen })}
          disabled={!doc}
        >
          <IconSidebarRight />
        </button>
      </div>
      {confirmAll && <TranslateAllDialog onClose={() => setConfirmAll(false)} />}
    </header>
  );
}

export interface Progress {
  total: number;
  committed: number;
  translating: number;
  failed: number;
  remaining: number;
  /** Something is queued or running. */
  active: boolean;
}

export function useTranslationProgress(): Progress {
  const translations = useDocumentStore((s) => s.translations);
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const [progress, setProgress] = useState<Progress>({ total: 0, committed: 0, translating: 0, failed: 0, remaining: 0, active: false });
  useEffect(() => {
    const ids = translatableIds({ pageBlocks });
    let committed = 0;
    let translating = 0;
    let failed = 0;
    for (const id of ids) {
      const state = translations[id]?.state;
      if (state === 'committed') committed++;
      else if (state === 'translating') translating++;
      else if (state === 'failed') failed++;
    }
    setProgress({
      total: ids.length,
      committed,
      translating,
      failed,
      remaining: ids.length - committed,
      active: translating > 0,
    });
  }, [translations, pageBlocks]);
  return progress;
}
