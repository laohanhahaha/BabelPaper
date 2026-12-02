import { useEffect, useState } from 'react';
import { useDocumentStore, translatableIds, useEngine } from '../store/documentStore';
import { useAgentStore } from '../store/agentStore';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore } from '../store/uiStore';
import { hasEngineApi, isMac, isWeb, isWebDevServer, translateDocPages } from '../platform';
import { BrightnessControl } from './BrightnessControl';
import {
  IconBrandFolio,
  IconDockRight,
  IconLink,
  IconMoon,
  IconPause,
  IconSearch,
  IconSettings,
  IconSidebarLeft,
  IconSidebarRight,
  IconSun,
  IconTranslateBridge,
  IconZoomIn,
  IconZoomOut,
} from './icons';

export function TitleBar() {
  const doc = useDocumentStore((s) => s.doc);
  const pages = useDocumentStore((s) => s.pages.length);
  const engineState = useDocumentStore((s) => s.engine);
  const ui = useUiStore();
  const engine = useEngine();
  const progress = useTranslationProgress();
  const activity = useDocumentStore((s) => s.activity);
  const settings = useSettingsStore((s) => s.settings);
  const keyConfigured = useSettingsStore((s) => s.keyStatus.configured);
  const saveSettings = useSettingsStore((s) => s.save);
  const [busy, setBusy] = useState(false);

  const showReader = !!doc && ui.workspaceMode !== 'agent';
  const currentPageNum = ui.currentPage + 1;
  const statusTooltip = [
    engineState?.simulated ? '模拟引擎（未配置真实模型）' : `${settings.model.translationModel}`,
    progress.total > 0 ? `已译 ${progress.committed}/${progress.total} 块` : null,
    activity?.paused && (activity.queued > 0 || progress.active) ? '已暂停' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const isDark =
    settings.theme === 'dark' ||
    (settings.theme === 'system' && typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches);

  const toggleTheme = () => {
    void saveSettings({ ...settings, theme: isDark ? 'light' : 'dark' });
  };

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

  // 4-slot sliding glass pill index: 0=对开, 1=译文, 2=原文, 3=对话
  const activeTabIdx =
    ui.workspaceMode === 'agent'
      ? 3
      : ui.viewMode === 'target'
        ? 1
        : ui.viewMode === 'source'
          ? 2
          : 0;

  const selectStageTab = (idx: 0 | 1 | 2 | 3) => {
    if (idx === 3) {
      ui.set({ workspaceMode: 'agent' });
      return;
    }
    const nextView = (['split', 'target', 'source'] as const)[idx];
    ui.set({
      viewMode: nextView,
      workspaceMode: ui.workspaceMode === 'agent' ? 'reader' : ui.workspaceMode,
    });
  };

  return (
    <header className={`titlebar-bar${isMac ? ' mac' : ''}${isWeb ? ' web' : ''}`}>
      {/* Left Flush Group */}
      <div className="tb-left-group">
        <button
          type="button"
          className={`tb-flat-btn tactile${ui.leftOpen ? ' active' : ''}`}
          title="切换左侧工作区栏"
          onClick={() => ui.set({ leftOpen: !ui.leftOpen })}
        >
          <IconSidebarLeft size={15} />
        </button>

        {doc ? (
          <button
            type="button"
            className="tb-brand-btn tactile"
            title="返回初始启动台"
            onClick={async () => {
              if (isWebDevServer) {
                const url = new URL(location.href);
                url.searchParams.delete('paper');
                url.searchParams.delete('page');
                history.replaceState(null, '', url.toString());
              }
              ui.set({ agentSheetOpen: false, rightOpen: false });
              await useDocumentStore.getState().closeFile();
              await useAgentStore.getState().loadForDocument(null);
            }}
          >
            <IconBrandFolio size={16} />
            <span className="tb-crumb-doc">{doc.title}</span>
          </button>
        ) : (
          <div className="tb-brand-static" aria-label="BabelPaper">
            <IconBrandFolio size={16} />
            <span className="tb-crumb-doc">BabelPaper</span>
          </div>
        )}

        {doc && hasEngineApi && (
          <button
            type="button"
            className="tb-flat-btn tactile"
            title="全书检索符号/关键词 (Ctrl+F)"
            onClick={() => ui.set({ searchOpen: true })}
          >
            <IconSearch size={14} />
          </button>
        )}

        {showReader && (
          <>
            <span className="tb-sep" aria-hidden="true" />
            <span className="tb-page-readout" title={statusTooltip}>
              <span className={`dot ${engineState?.simulated ? 'sim' : keyConfigured ? 'ok' : 'off'}`} />
              <span>
                {currentPageNum} / {pages}
              </span>
              {progress.active && (
                <span className="tb-progress-badge">
                  译 {progress.committed}/{progress.total}
                </span>
              )}
            </span>
            <button
              type="button"
              className={`tb-sync-btn tactile${ui.syncScroll ? ' active' : ''}`}
              onClick={() => ui.set({ syncScroll: !ui.syncScroll })}
              title={ui.syncScroll ? '双栏同步滚动已开启 (Ctrl+L)' : '已切换独立滚动 (Ctrl+L)'}
            >
              <IconLink size={13} />
              <span className="tb-sync-label">{ui.syncScroll ? '同步' : '独立'}</span>
            </button>
          </>
        )}
      </div>

      {/* Center Segmented Glider */}
      <div className="tb-center-slot">
        {doc && (
          <div className="tb-center-controls">
            <div className="tb-seg-track" role="tablist" aria-label="视图模式">
              <div className="sliding-seg">
                <span
                  className="sliding-glider"
                  style={{ transform: `translateX(${activeTabIdx * 52}px)` }}
                  aria-hidden="true"
                />
                {(['对开', '译文', '原文', '对话'] as const).map((label, idx) => (
                  <button
                    key={label}
                    type="button"
                    role="tab"
                    aria-selected={activeTabIdx === idx}
                    className={`sliding-seg-btn${activeTabIdx === idx ? ' on' : ''}`}
                    onClick={() => selectStageTab(idx as 0 | 1 | 2 | 3)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {showReader && ui.viewMode !== 'source' && (
              <div className="tb-layout-pill" role="group" aria-label="排版模式">
                <button
                  type="button"
                  className={`tb-layout-opt${ui.layoutMode === 'reading' ? ' on' : ''}`}
                  title="中文手册流式精排：自动合并跨页断段与续表，重排为原生中文书册版式 (Ctrl+M)"
                  onClick={() => ui.set({ layoutMode: 'reading' })}
                >
                  手册
                </button>
                <button
                  type="button"
                  className={`tb-layout-opt${ui.layoutMode === 'faithful' ? ' on' : ''}`}
                  title="原版 1:1 框线对照：严格保留英文原 PDF 坐标框位置 (Ctrl+M)"
                  onClick={() => ui.set({ layoutMode: 'faithful' })}
                >
                  原版
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right Flush Group */}
      <div className="tb-right-group">
        {showReader && (
          <>
            <div className="zoom tb-hide-narrow">
              <button type="button" className="tb-flat-btn tactile" title="缩小 (Ctrl+-)" onClick={() => ui.zoomBy(-1)}>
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
              <button type="button" className="tb-flat-btn tactile" title="放大 (Ctrl+=)" onClick={() => ui.zoomBy(1)}>
                <IconZoomIn size={14} />
              </button>
            </div>

            {!activity?.paused && (progress.active || (activity?.queued ?? 0) > 0) ? (
              <button
                type="button"
                className="capsule-action-btn tactile"
                disabled={busy}
                title="暂停后续翻译请求"
                onClick={() => void changePlayback(false)}
              >
                <IconPause size={13} />
                <span>暂停</span>
              </button>
            ) : (
              <button
                type="button"
                className="capsule-action-btn primary tactile"
                disabled={busy}
                title={`仅按需精译第 ${currentPageNum} 页，不自动消耗整本额度`}
                onClick={() => void translateCurrentPage()}
              >
                <IconTranslateBridge size={14} />
                <span>译第 {currentPageNum} 页</span>
              </button>
            )}

            <button
              type="button"
              className={`tb-flat-btn tactile${ui.workspaceMode === 'split' ? ' active' : ''}`}
              title={ui.workspaceMode === 'split' ? '切回底部灵动胶囊模式' : '切换右侧并排边读边问'}
              onClick={() =>
                ui.set({
                  workspaceMode: ui.workspaceMode === 'split' ? 'reader' : 'split',
                })
              }
            >
              <IconDockRight size={15} />
            </button>

            <button
              type="button"
              className={`tb-flat-btn tactile${ui.rightOpen ? ' active' : ''}`}
              title="概览、批注与术语表栏"
              onClick={() => ui.set({ rightOpen: !ui.rightOpen })}
            >
              <IconSidebarRight size={15} />
            </button>
          </>
        )}

        <BrightnessControl isDark={isDark} />

        <button
          type="button"
          className="tb-flat-btn tactile"
          title={isDark ? '切换为微灰护眼浅色' : '切换为深色夜读'}
          onClick={toggleTheme}
        >
          {isDark ? <IconSun size={14} /> : <IconMoon size={14} />}
        </button>

        <button
          type="button"
          className="tb-flat-btn tactile"
          title="模型与纸张外观设置"
          onClick={() => ui.set({ settingsOpen: true })}
        >
          <IconSettings size={14} />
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
