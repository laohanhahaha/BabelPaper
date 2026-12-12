import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useDocumentStore } from './store/documentStore';
import { useAgentStore } from './store/agentStore';
import { useSettingsStore } from './store/settingsStore';
import { useUiStore } from './store/uiStore';
import { createEngine } from './engine';
import { openFile, openPdf } from './actions';
import { babel, hasEngineApi, initEngineApi, isWebDevServer, readDroppedFile, resetWebEngineCache } from './platform';
import { goBack, gotoPage } from './controllers/navigation';
import { saveReadingProgress } from './controllers/readingProgress';
import { annotateSelection, SelectionToolbar } from './components/SelectionToolbar';
import { TitleBar } from './components/TitleBar';
import { Sidebar } from './components/Sidebar';
import { RightPanel } from './components/RightPanel';
import { SplitView } from './components/SplitView';
import { ReadingView } from './components/ReadingView';
import { AgentPane } from './components/AgentPane';
import { ArtifactModal } from './components/ArtifactModal';
import { SearchDialog } from './components/SearchDialog';
import { Modal } from './components/Modal';
import { Popover } from './components/Popover';
import { SettingsDialog } from './components/SettingsDialog';
import { Welcome } from './components/Welcome';
import { Notices } from './components/Notices';
import { IconArrowUp, IconPlus, IconReticle } from './components/icons';
import { useDocumentTranslation } from './controllers/documentTranslation';
import { useLayoutPlanning } from './controllers/layoutPlanning';
import { useTargetSelectionSync } from './controllers/targetSelection';

const CAPSULE_ACCEPT =
  'image/*,.pdf,.csv,.tsv,.xlsx,.docx,.pptx,.json,.yaml,.yml,.xml,.svd,.dts,.dtsi,.md,.txt,.log,.h,.hpp,.c,.cpp,.py,.ts,.js';

let started = false;

function useStartup(): { ready: boolean; bootstrapping: boolean } {
  const [ready, setReady] = useState(false);
  const [bootstrapping, setBootstrapping] = useState(
    () => isWebDevServer && typeof location !== 'undefined' && new URLSearchParams(location.search).has('paper'),
  );
  useEffect(() => {
    if (started) {
      setReady(true);
      setBootstrapping(false);
      return;
    }
    started = true;
    const params = new URLSearchParams(location.search);
    const workspaceParam = params.get('view');
    if (workspaceParam === 'reader' || workspaceParam === 'split' || workspaceParam === 'agent') {
      useUiStore.getState().set({ workspaceMode: workspaceParam });
    }
    const engine = createEngine();
    useDocumentStore.getState().setEngine(engine);
    if (params.get('benchmark') === '1') {
      void import('./dev/benchmark').then((m) => m.installBenchmark(engine));
    }
    void Promise.all([useSettingsStore.getState().load(), initEngineApi()]).finally(() => {
      const defaultWebSearch = useSettingsStore.getState().settings.search?.enabledByDefault ?? true;
      useAgentStore.getState().setWebSearchEnabled(defaultWebSearch);
      setReady(true);
      void useAgentStore.getState().loadLibrary();
    });
    const startOpen = async () => {
      try {
        await initEngineApi();
        if (isWebDevServer && params.get('fresh') === '1') {
          await resetWebEngineCache().catch(() => undefined);
        }
        const file = await babel.getInitialFile();
        if (file) await openFile(file);
      } finally {
        setBootstrapping(false);
      }
    };
    void startOpen();
  }, []);

  // Listen for OS file-association / second-instance PDF open requests while running.
  useEffect(() => {
    if (!babel.onOpenFile) return;
    return babel.onOpenFile((file) => {
      void openFile(file, true);
    });
  }, []);

  // Persist per-document reading page, zoom, and layout mode (debounced) so reopening restores exact position.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedulePersist = () => {
      const docState = useDocumentStore.getState();
      if (!docState.doc || docState.loading) return;
      const docId = docState.doc.docId;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const latestDoc = useDocumentStore.getState();
        if (!latestDoc.doc || latestDoc.loading || latestDoc.doc.docId !== docId) return;
        const ui = useUiStore.getState();
        saveReadingProgress(docId, {
          pageIndex: ui.currentPage,
          zoom: ui.zoom,
          fitWidth: ui.fitWidth,
          layoutMode: ui.layoutMode,
        });
        if (hasEngineApi) {
          const existing = useAgentStore.getState().projects.find((p) => p.docId === docId);
          if (existing && (existing.lastPage ?? 0) !== ui.currentPage) {
            void useAgentStore.getState().updateProjectMeta(docId, { lastPage: ui.currentPage });
          }
        }
      }, 250);
    };
    const unsubUi = useUiStore.subscribe((state, prev) => {
      if (
        state.currentPage !== prev.currentPage ||
        state.zoom !== prev.zoom ||
        state.fitWidth !== prev.fitWidth ||
        state.layoutMode !== prev.layoutMode
      ) {
        schedulePersist();
      }
    });
    return () => {
      unsubUi();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // In web dev mode, honour `?page=<1-based>` as soon as pages are loaded.
  useEffect(() => {
    if (!isWebDevServer) return;
    const pageNum = Number(new URLSearchParams(location.search).get('page'));
    if (!Number.isInteger(pageNum) || pageNum < 1) return;
    const targetIndex = pageNum - 1;
    let jumped = false;
    const tryJump = () => {
      if (jumped) return;
      const pages = useDocumentStore.getState().pages;
      if (pages.length <= targetIndex) return;
      jumped = true;
      requestAnimationFrame(() => gotoPage(targetIndex));
    };
    tryJump();
    return useDocumentStore.subscribe(tryJump);
  }, []);
  return { ready, bootstrapping };
}

function isEditable(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
}

function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const ui = useUiStore.getState();
      const mod = e.ctrlKey || e.metaKey;
      const hasDoc = !!useDocumentStore.getState().doc;
      if (mod && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        void openPdf();
      } else if (hasEngineApi && mod && (e.key.toLowerCase() === 'f' || e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        ui.set({ searchOpen: true });
      } else if (e.key === 'Escape' && !ui.settingsOpen && !ui.searchOpen && !ui.selection) {
        if (ui.agentSheetOpen) {
          e.preventDefault();
          ui.set({ agentSheetOpen: false });
        } else if (ui.leftOpen || ui.rightOpen) {
          e.preventDefault();
          ui.set({ leftOpen: false, rightOpen: false });
        }
      } else if (!hasDoc) {
        return;
      } else if (mod && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        if (ui.workspaceMode === 'reader') {
          ui.set({ agentSheetOpen: !ui.agentSheetOpen });
        } else {
          ui.set({ workspaceMode: 'reader', agentSheetOpen: true });
        }
      } else if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        ui.zoomBy(1);
      } else if (mod && e.key === '-') {
        e.preventDefault();
        ui.zoomBy(-1);
      } else if (mod && e.key === '0') {
        e.preventDefault();
        ui.set({ fitWidth: true });
      } else if (mod && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        ui.set({ syncScroll: !ui.syncScroll });
      } else if (mod && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        ui.set({ layoutMode: ui.layoutMode === 'reading' ? 'faithful' : 'reading' });
      } else if (mod && ['1', '2', '3'].includes(e.key)) {
        e.preventDefault();
        ui.set({ viewMode: (['split', 'target', 'source'] as const)[Number(e.key) - 1] });
      } else if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        goBack();
      } else if (!mod && !e.altKey && ui.selection && !isEditable(e.target)) {
        const key = e.key.toLowerCase();
        if (key === 'h') annotateSelection('highlight');
        else if (key === 'u') annotateSelection('underline');
        else if (key === 'n') {
          e.preventDefault();
          annotateSelection('note');
        }
      }
    };
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !useDocumentStore.getState().doc) return;
      e.preventDefault();
      useUiStore.getState().zoomBy(e.deltaY < 0 ? 1 : -1);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('wheel', onWheel);
    };
  }, []);
}

class PanelErrorBoundary extends Component<{ name: string; children: ReactNode }, { error: string | null }> {
  override state: { error: string | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  override render() {
    if (this.state.error) {
      return (
        <div className="panel-empty">
          <p>{this.props.name}渲染异常</p>
          <p className="muted small">{this.state.error}</p>
          <button type="button" className="btn" onClick={() => this.setState({ error: null })}>
            重试恢复
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * iPhone Dynamic-Island-style Liquid Crystal Capsule at the bottom center of
 * the reading canvas that fluidly morphs into a floating glass Agent sheet.
 */
function MorphingAgent() {
  const open = useUiStore((s) => s.agentSheetOpen);
  const setUi = useUiStore((s) => s.set);
  const streaming = useAgentStore((s) => s.streaming);
  const draft = useAgentStore((s) => s.composerDraft);
  const uploadAttachments = useAgentStore((s) => s.uploadAttachments);
  const [focusToken, setFocusToken] = useState(0);
  const quickFileRef = useRef<HTMLInputElement>(null);

  const expandSheet = () => {
    setUi({ agentSheetOpen: true });
    setFocusToken((n) => n + 1);
  };

  return (
    <aside
      className={`agent-morph-shell liquid-glass liquid-sheet${open ? ' is-sheet' : ' is-capsule'}`}
      aria-label="Document Agent"
    >
      {open ? (
        <PanelErrorBoundary name="研读助手">
          <AgentPane mode="sheet" autoFocusToken={focusToken} />
        </PanelErrorBoundary>
      ) : (
        <div
          className="capsule-trigger"
          role="button"
          tabIndex={0}
          title="展开原文研读与溯源抽屉 (Ctrl+J)"
          onClick={expandSheet}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              expandSheet();
            }
          }}
        >
          <input
            ref={quickFileRef}
            type="file"
            multiple
            accept={CAPSULE_ACCEPT}
            hidden
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                void uploadAttachments(e.target.files);
                expandSheet();
              }
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className="capsule-plus-btn tactile"
            title="上传补充图片、表格或勘误表并提问"
            onClick={(e) => {
              e.stopPropagation();
              quickFileRef.current?.click();
            }}
          >
            <IconPlus size={14} />
          </button>

          <div className="capsule-prompt-preview">
            {streaming ? (
              <>
                <span className="tool-dot running" />
                <span className="capsule-live-text">正在研读原文并核对证据…（点击查看）</span>
              </>
            ) : (
              <>
                <IconReticle size={14} />
                <span className="capsule-placeholder">
                  {draft.trim() ? draft : '向文档提问、检索寄存器符号，或粘贴截图…'}
                </span>
              </>
            )}
          </div>

          <span className="capsule-send-badge" aria-hidden="true">
            <IconArrowUp size={13} />
          </span>
        </div>
      )}
    </aside>
  );
}

function ReaderSurface() {
  const layoutMode = useUiStore((s) => s.layoutMode);
  const viewMode = useUiStore((s) => s.viewMode);
  if (layoutMode === 'reading' && viewMode !== 'source') {
    return <ReadingView />;
  }
  return <SplitView />;
}

function CenterStage() {
  const workspaceMode = useUiStore((s) => s.workspaceMode);
  const splitRatio = useUiStore((s) => s.splitRatio);
  const setUi = useUiStore((s) => s.set);
  const stageRef = useRef<HTMLDivElement>(null);
  const [draggingSplit, setDraggingSplit] = useState(false);

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = stageRef.current;
    if (!container) return;
    setDraggingSplit(true);
    let raf = 0;
    const onMove = (ev: MouseEvent) => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) return;
        const next = Math.max(0.36, Math.min(0.76, (ev.clientX - rect.left) / rect.width));
        setUi({ splitRatio: next });
      });
    };
    const onUp = () => {
      setDraggingSplit(false);
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  if (workspaceMode === 'reader') {
    return (
      <section className="viewer">
        <ReaderSurface />
      </section>
    );
  }

  if (workspaceMode === 'agent') {
    return (
      <section className="stage-agent-only">
        <AgentPane mode="full" />
      </section>
    );
  }

  return (
    <div
      ref={stageRef}
      className={`center-split${draggingSplit ? ' dragging' : ''}`}
      style={{ gridTemplateColumns: `minmax(0, ${Math.round(splitRatio * 100)}%) 1px minmax(0, 1fr)` }}
    >
      <section className="viewer">
        <ReaderSurface />
      </section>
      <div
        className="split-handle"
        role="separator"
        aria-orientation="vertical"
        title="拖动调整阅读与对话比例"
        onMouseDown={startDrag}
      />
      <section className="stage-agent-pane">
        <AgentPane mode="docked" />
      </section>
    </div>
  );
}

export function App() {
  const { ready, bootstrapping } = useStartup();
  useShortcuts();
  useTargetSelectionSync();
  useDocumentTranslation();
  useLayoutPlanning();
  const hasDoc = useDocumentStore((s) => !!s.doc);
  const loading = useDocumentStore((s) => s.loading);
  const leftOpen = useUiStore((s) => s.leftOpen);
  const rightOpen = useUiStore((s) => s.rightOpen);
  const workspaceMode = useUiStore((s) => s.workspaceMode);

  if (!ready) return null;

  return (
    <div className="app">
      {/* Hidden sRGB Optical Lens Filter for Liquid Crystal Edge Refraction */}
      <svg className="optical-svg-defs" width="0" height="0" aria-hidden="true">
        <defs>
          <filter id="babel-crystal-lens" x="-10%" y="-10%" width="120%" height="120%" colorInterpolationFilters="sRGB">
            <feTurbulence type="fractalNoise" baseFrequency="0.012 0.018" numOctaves={2} seed={11} result="wave" />
            <feGaussianBlur in="wave" stdDeviation={4} result="smoothWave" />
            <feDisplacementMap in="SourceGraphic" in2="smoothWave" scale={6} xChannelSelector="R" yChannelSelector="G" />
          </filter>
        </defs>
      </svg>

      <TitleBar />
      <Notices />

      <main
        className="workspace-shell"
        onDragOver={(e) => e.preventDefault()}
        onDrop={async (e) => {
          e.preventDefault();
          const file = [...e.dataTransfer.files].find((f) => f.name.toLowerCase().endsWith('.pdf'));
          if (file) await openFile(await readDroppedFile(file), true);
        }}
      >
        {/* Left Flush Edge-to-Edge Sidebar Rail (0px top/left/bottom gaps) */}
        <div className={`dock-rail left-rail${leftOpen ? ' open' : ''}`}>
          <div className="dock-rail-inner">
            <PanelErrorBoundary name="左侧栏">
              <Sidebar />
            </PanelErrorBoundary>
          </div>
        </div>

        {/* Center Full-Bleed Workspace Stage */}
        <div className="workspace-main">
          {hasDoc ? (
            <PanelErrorBoundary name="主工作区">
              <CenterStage />
            </PanelErrorBoundary>
          ) : loading || bootstrapping ? (
            <section className="opening-stage" aria-live="polite">
              <div className="opening-spinner" />
              <span>正在打开文档…</span>
            </section>
          ) : (
            <Welcome />
          )}

          {/* Bottom-Center Morphing Liquid Crystal Agent Capsule <-> Sheet */}
          {hasDoc && workspaceMode === 'reader' && <MorphingAgent />}
        </div>

        {/* Right Flush Edge-to-Edge Inspector Rail */}
        {hasDoc && (
          <div className={`dock-rail right-rail${rightOpen ? ' open' : ''}`}>
            <div className="dock-rail-inner">
              <PanelErrorBoundary name="右侧栏">
                <RightPanel />
              </PanelErrorBoundary>
            </div>
          </div>
        )}
      </main>

      <SelectionToolbar />
      <Popover />
      <SearchDialog />
      <ArtifactModal />
      <SettingsDialog />
      <PdfPasswordModal />
      {createPortal(<div className="eye-dimmer-veil" aria-hidden="true" />, document.body)}
    </div>
  );
}

function PdfPasswordModal() {
  const prompt = useDocumentStore((s) => s.passwordPrompt);
  const dismiss = useDocumentStore((s) => s.dismissPasswordPrompt);
  const [pwd, setPwd] = useState('');
  const [submitting, setSubmitting] = useState(false);

  if (!prompt) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pwd) return;
    setSubmitting(true);
    const targetFile = prompt.file;
    const entered = pwd;
    setPwd('');
    try {
      await openFile({ ...targetFile, password: entered }, false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal title="输入 PDF 密码" onClose={dismiss} width={380}>
      <form onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <input
          type="password"
          className="st-input"
          placeholder={prompt.file.name}
          value={pwd}
          onChange={(e) => setPwd(e.target.value)}
          autoFocus
        />
        {prompt.wrongPassword && (
          <p role="alert" className="field-error" style={{ margin: 0 }}>
            密码错误，请重试
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={dismiss}>
            取消
          </button>
          <button type="submit" className="btn primary" disabled={submitting || !pwd}>
            {submitting ? '解锁中…' : '解锁打开'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
