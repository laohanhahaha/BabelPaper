import { useEffect, useState } from 'react';
import { useDocumentStore } from './store/documentStore';
import { useSettingsStore } from './store/settingsStore';
import { useUiStore } from './store/uiStore';
import { createEngine } from './engine';
import { openFile, openPdf } from './actions';
import { babel, readDroppedFile } from './platform';
import { goBack } from './controllers/navigation';
import { annotateSelection } from './components/SelectionToolbar';
import { TitleBar } from './components/TitleBar';
import { Sidebar } from './components/Sidebar';
import { RightPanel } from './components/RightPanel';
import { StatusBar } from './components/StatusBar';
import { SplitView } from './components/SplitView';
import { ReadingView } from './components/ReadingView';
import { SelectionToolbar } from './components/SelectionToolbar';
import { Popover } from './components/Popover';
import { SettingsDialog } from './components/SettingsDialog';
import { Welcome } from './components/Welcome';
import { Notices } from './components/Notices';

let started = false;

function useStartup(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (started) return setReady(true);
    started = true;
    useDocumentStore.getState().setEngine(createEngine());
    void useSettingsStore
      .getState()
      .load()
      .finally(() => setReady(true));
    void babel.getInitialFile().then((file) => file && openFile(file));
  }, []);
  return ready;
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
      } else if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        ui.zoomBy(1);
      } else if (mod && e.key === '-') {
        e.preventDefault();
        ui.zoomBy(-1);
      } else if (mod && e.key === '0') {
        e.preventDefault();
        ui.set({ fitWidth: true });
      } else if (mod && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        ui.set({ layoutMode: ui.layoutMode === 'faithful' ? 'reading' : 'faithful' });
      } else if (mod && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        ui.set({ syncScroll: !ui.syncScroll });
      } else if (mod && ['1', '2', '3'].includes(e.key)) {
        e.preventDefault();
        ui.set({ layoutMode: 'faithful', viewMode: (['split', 'target', 'source'] as const)[Number(e.key) - 1] });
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

export function App() {
  const ready = useStartup();
  useShortcuts();
  const hasDoc = useDocumentStore((s) => !!s.doc);
  const leftOpen = useUiStore((s) => s.leftOpen);
  const rightOpen = useUiStore((s) => s.rightOpen);
  const layoutMode = useUiStore((s) => s.layoutMode);

  if (!ready) return null;

  return (
    <div className="app">
      <TitleBar />
      <Notices />
      <main
        className={`workspace${hasDoc && leftOpen ? ' left-open' : ''}${hasDoc && rightOpen ? ' right-open' : ''}`}
        onDragOver={(e) => e.preventDefault()}
        onDrop={async (e) => {
          e.preventDefault();
          const file = [...e.dataTransfer.files].find((f) => f.name.toLowerCase().endsWith('.pdf'));
          if (file) await openFile(await readDroppedFile(file));
        }}
      >
        {hasDoc ? (
          <>
            {leftOpen && <Sidebar />}
            <section className="viewer">{layoutMode === 'faithful' ? <SplitView /> : <ReadingView />}</section>
            {rightOpen && <RightPanel />}
          </>
        ) : (
          <Welcome />
        )}
      </main>
      <StatusBar />
      <SelectionToolbar />
      <Popover />
      <SettingsDialog />
    </div>
  );
}
