import { useEffect, useState } from 'react';
import { useDocumentStore, translatableIds, useEngine } from '../store/documentStore';
import { useAgentStore } from '../store/agentStore';
import { useUiStore, type WorkspaceMode } from '../store/uiStore';
import { hasEngineApi, isMac, isWeb, isWebDevServer, translateDocPages } from '../platform';
import {
  IconBook,
  IconChat,
  IconColumns,
  IconPause,
  IconSidebarLeft,
  IconSidebarRight,
  IconSparkle,
  IconZoomIn,
  IconZoomOut,
} from './icons';

export function TitleBar() {
  const doc = useDocumentStore((s) => s.doc);
  const ui = useUiStore();
  const engine = useEngine();
  const progress = useTranslationProgress();
  const activity = useDocumentStore((s) => s.activity);
  const activeSession = useAgentStore((s) => s.sessions.find((x) => x.id === s.activeSessionId) ?? null);
  const [busy, setBusy] = useState(false);

  const showReader = !!doc && ui.workspaceMode !== 'agent';
  const currentPageNum = ui.currentPage + 1;

  const translateCurrentPage = async () => {
    if (!doc) return;
    setBusy(true);
    try {
      if (hasEngineApi) {
        await translateDocPages(doc.docId, [ui.currentPage]);
      } else {
        const blocks = useDocumentStore.getState().pageBlocks[ui.currentPage] ?? [];
        const ids = blocks.map((b) => b.id);
        if (ids.length > 0) await engine.requestTranslation(doc.docId, ids, 'visible');
      }
    } finally {
      setBusy(false);
    }
  };

  const changePlayback = async (resume: boolean) => {
    if (!doc) return;
    setBusy(true);
    try {
      if (resume) await engine.resume?.(doc.docId);
      else await engine.cancel(doc.docId);
    } finally {
      setBusy(false);
    }
  };

  const modes: Array<[WorkspaceMode, string]> = [
    ['reader', '阅读'],
    ['split', '边读边问'],
    ['agent', '纯对话'],
  ];

  return (
    <header className={`titlebar${isMac ? ' mac' : ''}${isWeb ? ' web' : ''}`}>
      <div className="tb-left">
        <button
          type="button"
          className={`icon-btn${ui.leftOpen ? ' active' : ''}`}
          title="切换左侧工作区栏"
          onClick={() => ui.set({ leftOpen: !ui.leftOpen })}
        >
          <IconSidebarLeft size={15} />
        </button>
        <div className="tb-breadcrumb">
          <button
            type="button"
            className="tb-brand-btn"
            title={doc ? '返回初始首页' : 'BabelPaper Agent'}
            onClick={async () => {
              if (!doc) return;
              if (isWebDevServer) {
                const url = new URL(location.href);
                url.searchParams.delete('paper');
                url.searchParams.delete('page');
                history.replaceState(null, '', url.toString());
              }
              await useDocumentStore.getState().closeFile();
              await useAgentStore.getState().loadForDocument(null);
            }}
          >
            <span className="tb-brand-dot">B</span>
          </button>
          {doc ? (
            <>
              <span className="tb-crumb-doc" title={doc.title}>{doc.title}</span>
              {activeSession && ui.workspaceMode !== 'reader' && (
                <>
                  <span className="tb-crumb-sep">/</span>
                  <span className="tb-crumb-session" title={activeSession.title}>{activeSession.title}</span>
                </>
              )}
            </>
          ) : (
            <span className="tb-crumb-doc">BabelPaper Agent</span>
          )}
        </div>
      </div>

      <div className="tb-center">
        {doc && (
          <div className="mode-pill" role="tablist" aria-label="工作模式">
            {modes.map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={ui.workspaceMode === mode}
                className={ui.workspaceMode === mode ? 'on' : ''}
                onClick={() => ui.set({ workspaceMode: mode })}
              >
                {mode === 'reader' && <IconBook size={13} />}
                {mode === 'split' && <IconColumns size={13} />}
                {mode === 'agent' && <IconChat size={13} />}
                <span>{label}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="tb-right">
        {showReader && (
          <>
            <div className="segmented compact" title="视图 (Ctrl+1/2/3)">
              <button type="button" className={ui.viewMode === 'split' ? 'on' : ''} onClick={() => ui.set({ viewMode: 'split' })}>
                双栏
              </button>
              <button type="button" className={ui.viewMode === 'target' ? 'on' : ''} onClick={() => ui.set({ viewMode: 'target' })}>
                译文
              </button>
              <button type="button" className={ui.viewMode === 'source' ? 'on' : ''} onClick={() => ui.set({ viewMode: 'source' })}>
                原文
              </button>
            </div>
            <div className="zoom tb-hide-narrow">
              <button type="button" className="icon-btn" title="缩小 (Ctrl+-)" onClick={() => ui.zoomBy(-1)}>
                <IconZoomOut size={14} />
              </button>
              <button
                type="button"
                className={`zoom-value${ui.fitWidth ? ' fit' : ''}`}
                title={ui.fitWidth ? '适应宽度（点击切换 100%）' : '点击适应宽度'}
                onClick={() => (ui.fitWidth ? ui.setZoom(1) : ui.set({ fitWidth: true }))}
              >
                {Math.round(ui.zoom * 100)}%
              </button>
              <button type="button" className="icon-btn" title="放大 (Ctrl+=)" onClick={() => ui.zoomBy(1)}>
                <IconZoomIn size={14} />
              </button>
            </div>
            {!activity?.paused && (progress.active || (activity?.queued ?? 0) > 0) ? (
              <button
                type="button"
                className="btn"
                disabled={busy}
                title="暂停后续翻译请求"
                onClick={() => void changePlayback(false)}
              >
                <IconPause size={13} /> 暂停
              </button>
            ) : (
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                title={`仅按需翻译第 ${currentPageNum} 页，不自动消耗整本额度`}
                onClick={() => void translateCurrentPage()}
              >
                <IconSparkle size={13} /> 译第 {currentPageNum} 页
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className={`icon-btn${ui.rightOpen ? ' active' : ''}`}
          title="切换右侧概览、任务与产物栏"
          onClick={() => ui.set({ rightOpen: !ui.rightOpen })}
          disabled={!doc}
        >
          <IconSidebarRight size={15} />
        </button>
      </div>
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
