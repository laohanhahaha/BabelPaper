import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { useDocumentStore } from './store/documentStore';
import { useAgentStore } from './store/agentStore';
import { useSettingsStore } from './store/settingsStore';
import { useUiStore } from './store/uiStore';
import { createEngine } from './engine';
import { openFile, openPdf } from './actions';
import { babel, hasEngineApi, initEngineApi, isWebDevServer, readDroppedFile, resetWebEngineCache } from './platform';
import { goBack, gotoPage } from './controllers/navigation';
import { annotateSelection } from './components/SelectionToolbar';
import { TitleBar } from './components/TitleBar';
import { Sidebar } from './components/Sidebar';
import { RightPanel } from './components/RightPanel';
import { StatusBar } from './components/StatusBar';
import { SplitView } from './components/SplitView';
import { AgentPane } from './components/AgentPane';
import { ArtifactModal } from './components/ArtifactModal';
import { SearchDialog } from './components/SearchDialog';
import { SelectionToolbar } from './components/SelectionToolbar';
import { Popover } from './components/Popover';
import { SettingsDialog } from './components/SettingsDialog';
import { Welcome } from './components/Welcome';
import { Notices } from './components/Notices';
import { useDocumentTranslation } from './controllers/documentTranslation';
import { useLayoutPlanning } from './controllers/layoutPlanning';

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
    void Promise.all([useSettingsStore.getState().load(), initEngineApi()])
      .finally(() => {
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
      } else if (!hasDoc) {
        return;
      } else if (hasEngineApi && mod && (e.key.toLowerCase() === 'f' || e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        ui.set({ searchOpen: true });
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
        const next = Math.max(0.32, Math.min(0.75, (ev.clientX - rect.left) / rect.width));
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
    return <section className="viewer"><SplitView /></section>;
  }

  if (workspaceMode === 'agent') {
    return (
      <section className="stage-agent-only">
        <AgentPane />
      </section>
    );
  }

  return (
    <div
      ref={stageRef}
      className={`center-split${draggingSplit ? ' dragging' : ''}`}
      style={{ gridTemplateColumns: `minmax(0, ${Math.round(splitRatio * 100)}%) 5px minmax(0, 1fr)` }}
    >
      <section className="viewer"><SplitView /></section>
      <div className="split-handle" role="separator" aria-orientation="vertical" title="拖动调整阅读与对话比例" onMouseDown={startDrag} />
      <section className="stage-agent-pane">
        <AgentPane />
      </section>
    </div>
  );
}

export function App() {
  const { ready, bootstrapping } = useStartup();
  useShortcuts();
  useDocumentTranslation();
  useLayoutPlanning();
  const hasDoc = useDocumentStore((s) => !!s.doc);
  const loading = useDocumentStore((s) => s.loading);
  const leftOpen = useUiStore((s) => s.leftOpen);
  const rightOpen = useUiStore((s) => s.rightOpen);

  if (!ready) return null;

  return (
    <div className="app">
      <TitleBar />
      <Notices />
      <main
        className={`workspace${leftOpen ? ' left-open' : ''}${hasDoc && rightOpen ? ' right-open' : ''}`}
        onDragOver={(e) => e.preventDefault()}
        onDrop={async (e) => {
          e.preventDefault();
          const file = [...e.dataTransfer.files].find((f) => f.name.toLowerCase().endsWith('.pdf'));
          if (file) await openFile(await readDroppedFile(file), true);
        }}
      >
        {leftOpen && (
          <PanelErrorBoundary name="左侧栏">
            <Sidebar />
          </PanelErrorBoundary>
        )}
        {hasDoc ? (
          <>
            <PanelErrorBoundary name="主工作区">
              <CenterStage />
            </PanelErrorBoundary>
            {rightOpen && (
              <PanelErrorBoundary name="右侧栏">
                <RightPanel />
              </PanelErrorBoundary>
            )}
          </>
        ) : loading || bootstrapping ? (
          <section className="opening-stage" aria-live="polite">
            <div className="opening-spinner" />
            <span>正在打开文档…</span>
          </section>
        ) : (
          <Welcome />
        )}
      </main>
      <StatusBar />
      <SelectionToolbar />
      <Popover />
      <SearchDialog />
      <ArtifactModal />
      <SettingsDialog />
    </div>
  );
}
