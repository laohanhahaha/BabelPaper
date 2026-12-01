/** Offline developer harness. Loaded only by the non-packaged benchmark launch. */
import { segmentText, type EngineClient, type EngineEvent, type Segment } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { useAnnotationStore } from '../store/annotationStore';
import { useSettingsStore } from '../store/settingsStore';
import { runExperience } from './experience';

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const paint = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
const stats = (samples: number[]) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return { count: sorted.length, p50: sorted[Math.floor(sorted.length * .5)] ?? 0, p95: sorted[Math.floor(sorted.length * .95)] ?? 0, max: sorted.at(-1) ?? 0 };
};

export function installBenchmark(engine: EngineClient): void {
  const listeners = new Set<(event: EngineEvent) => void>();
  let synthetic = false;
  const realPresentation: Array<{ elapsed: number; delay: number; delivery: number; renderer: number }> = [];
  const installedAt = Date.now();
  let firstReadyAt: number | null = null;
  const presentationTimeouts: string[] = [];
  const startupLongTasks: number[] = [];
  const startupObserver = new PerformanceObserver((list) => { for (const e of list.getEntries()) startupLongTasks.push(e.duration); });
  startupObserver.observe({ type: 'longtask', buffered: true });
  const client: EngineClient = {
    name: engine.name, get simulated() { return engine.simulated; },
    openDocument: (req) => engine.openDocument(req), closeDocument: (id) => engine.closeDocument(id),
    requestTranslation: (docId, ids, priority) => synthetic ? Promise.resolve() : engine.requestTranslation(docId, ids, priority),
    reprioritize: (docId, visible, nearby) => synthetic ? Promise.resolve() : engine.reprioritize(docId, visible, nearby),
    retranslate: (docId, id) => engine.retranslate(docId, id), cancel: (id) => engine.cancel(id),
    resume: (id) => engine.resume?.(id) ?? Promise.resolve(),
    saveAnnotation: (id, a) => engine.saveAnnotation?.(id, a) ?? Promise.resolve(),
    deleteAnnotation: (id, a) => engine.deleteAnnotation?.(id, a) ?? Promise.resolve(),
    saveGlossaryEntry: (id, e) => engine.saveGlossaryEntry?.(id, e) ?? Promise.resolve(),
    deleteGlossaryEntry: (id, e) => engine.deleteGlossaryEntry?.(id, e) ?? Promise.resolve(),
    requestTargetLayout: (id, page, mode, force) => synthetic ? Promise.resolve() : engine.requestTargetLayout?.(id, page, mode, force) ?? Promise.resolve(),
    refreshSnapshot: () => engine.refreshSnapshot?.() ?? Promise.resolve(),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const emit = (event: EngineEvent) => { for (const listener of listeners) listener(event); };
  engine.subscribe((event) => {
    if (!synthetic) {
      emit(event);
      if (event.type === 'segmentCommitted' && event.readyAtUnixMs && document.querySelector(`[data-text-root="${event.nodeId}"]`)) {
        performance.mark('babel:sentence-received', { detail: { nodeId: event.nodeId, index: event.segment.index } });
        const receivedAt = Date.now();
        firstReadyAt ??= event.readyAtUnixMs;
        void (async () => {
          await paint();
          let visible = document.querySelector(`[data-text-root="${event.nodeId}"] [data-seg="${event.segment.index}"]`);
          while (visible?.textContent !== segmentText(event.segment) && Date.now() - receivedAt < 5000) {
            await paint();
            visible = document.querySelector(`[data-text-root="${event.nodeId}"] [data-seg="${event.segment.index}"]`);
          }
          if (visible?.textContent === segmentText(event.segment)) realPresentation.push({ elapsed: event.readyAtUnixMs! - firstReadyAt!,
            delay: Date.now() - event.readyAtUnixMs!, delivery: receivedAt - event.readyAtUnixMs!, renderer: Date.now() - receivedAt });
          else presentationTimeouts.push(`${event.nodeId}:${event.segment.index}`);
        })();
      }
    }
  });
  useDocumentStore.getState().setEngine(client);

  const api = {
    experience: () => runExperience(engine),
    async run(durationMs = 300000) {
      if (!engine.simulated) throw new Error('Benchmark requires BABEL_FAKE_MODEL=1');
      while (!useDocumentStore.getState().analyzed) await wait(50);
      const docId = useDocumentStore.getState().doc!.docId;
      document.querySelector('.source-pane [data-page="2"]')?.scrollIntoView({ block: 'start' });
      await wait(2500); // A separate warm end-to-end sample on a previously untranslated page.
      await engine.cancel(docId);
      await wait(1500); // Let offline in-flight requests settle before isolating renderer work.
      startupObserver.disconnect();
      synthetic = true;
      const presentation: number[] = []; const sync: number[] = []; const frames: number[] = []; const longTasks: number[] = [];
      let maxMounted = 0; let stopped = false; let lastFrame = performance.now(); let pageTurn = 0;
      const observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) longTasks.push(e.duration); });
      observer.observe({ type: 'longtask', buffered: false });
      const monitor = () => {
        const time = performance.now(); frames.push(time - lastFrame); lastFrame = time;
        maxMounted = Math.max(maxMounted, document.querySelectorAll('.rrow,.page-inner').length);
        if (!stopped) requestAnimationFrame(monitor);
      };
      requestAnimationFrame(monitor);
      const phases: unknown[] = [];
      const phaseDuration = durationMs / 6;
      for (const mode of ['faithful', 'reading'] as const) {
        useUiStore.getState().set({ layoutMode: mode, rightOpen: false, leftOpen: false });
        await paint();
        for (const rate of [1, 5, 10]) {
          const phaseStart = performance.now(); const startSamples = presentation.length; const startLong = longTasks.length;
          let number = 0; let blockId: string | null = null; let segments: Segment[] = [];
          while (performance.now() - phaseStart < phaseDuration) {
            const tick = performance.now();
            const pane = document.querySelector<HTMLElement>(mode === 'faithful' ? '.source-pane' : '.reading')!;
            if (mode === 'faithful') {
              const follower = document.querySelector<HTMLElement>('.target-pane')!;
              const before = follower.scrollTop;
              const input = performance.now();
              const record = () => { if (follower.scrollTop !== before) sync.push(performance.now() - input); };
              follower.addEventListener('scroll', record, { once: true });
              pane.scrollTop += 24;
              await paint();
              follower.removeEventListener('scroll', record);
            } else { pane.scrollTop += 24; }
            if (++number % Math.max(2, rate * 2) === 0) {
              const pages = useDocumentStore.getState().pages.length;
              pageTurn = (pageTurn + 1) % pages;
              const page = mode === 'faithful' ? document.querySelector<HTMLElement>(`.source-pane [data-page="${pageTurn}"]`)
                : document.querySelector<HTMLElement>(`[data-reading-page="${pageTurn}"]`);
              page?.scrollIntoView({ block: 'start' });
              blockId = null; await paint();
            }
            if (!blockId || segments.length >= 8) {
              const root = [...document.querySelectorAll<HTMLElement>('[data-text-root]')].find((el) => {
                const r = el.getBoundingClientRect(); return r.top >= 100 && r.top < innerHeight - 100;
              });
              blockId = root?.dataset.textRoot ?? null; segments = [];
              if (blockId) useDocumentStore.setState((s) => ({ translations: { ...s.translations, [blockId!]: { state: 'translating', segments: [], revisionId: 'benchmark' } },
                pageVersions: s.pageVersions.map((v, page) => page === s.blocks[blockId!]!.pageIndex ? v + 1 : v) }));
            }
            if (blockId) {
              const b = useDocumentStore.getState().blocks[blockId]!;
              const segment: Segment = { index: segments.length, sentenceId: `s${segments.length}`, sourceRange: [0, b.sourceText.length],
                inlines: [{ type: 'text', text: `第${number}句译文展示了结构化双语阅读与同步滚动的效果。` }] };
              const entered = performance.now();
              emit({ type: 'segmentCommitted', docId, nodeId: blockId, revisionId: 'benchmark', segment });
              await paint();
              const visible = document.querySelector<HTMLElement>(`[data-text-root="${blockId}"] [data-seg="${segment.index}"]`);
              if (visible?.textContent === segmentText(segment)) presentation.push(performance.now() - entered);
              segments.push(segment);
              if (number % (rate * 3) === 0) {
                const a = useAnnotationStore.getState().add({ kind: 'highlight', color: 'yellow', side: 'source', nodeId: blockId,
                  span: [0, Math.min(5, b.sourceText.length)], quote: b.sourceText.slice(0, 5) });
                useAnnotationStore.getState().remove(a.id);
              }
              if (number % (rate * 5) === 0) useUiStore.getState().setZoom(number % 2 ? .9 : 1);
            }
            await wait(Math.max(0, 1000 / rate - (performance.now() - tick)));
          }
          phases.push({ mode, sentencesPerSecond: rate, presentation: stats(presentation.slice(startSamples)), longTasks: longTasks.length - startLong });
          console.log('[benchmark-phase]', mode, rate, 'completed');
        }
      }
      stopped = true; observer.disconnect(); synthetic = false;
      const result = { durationMs, phases, presentation: stats(presentation), syncFollowerScrollEvent: stats(sync), frameIntervals: stats(frames),
        longTasks: stats(longTasks), realEngineColdPresentation: stats(realPresentation.filter((s) => s.elapsed < 2000).map((s) => s.delay)),
        realEngineWarmPresentation: stats(realPresentation.filter((s) => s.elapsed >= 2000).map((s) => s.delay)),
        realEngineColdDelivery: stats(realPresentation.filter((s) => s.elapsed < 2000).map((s) => s.delivery)),
        realEngineColdRenderer: stats(realPresentation.filter((s) => s.elapsed < 2000).map((s) => s.renderer)),
        slowColdSamples: realPresentation.filter((s) => s.elapsed < 2000 && s.delay >= 75).slice(0, 20),
        startupLongTasks: stats(startupLongTasks),
        presentationTimeouts, firstSentenceReadySinceMountMs: firstReadyAt === null ? null : firstReadyAt - installedAt,
        maxMountedRowsOrPages: maxMounted, dpr: devicePixelRatio, viewport: [innerWidth, innerHeight],
        note: 'Cold window = first 2 seconds from first visible engine sentence (previous reports used renderer mount). DOM text is polled for up to 5 seconds; timeouts are failures. Presentation uses two animation frames as a paint proxy, not compositor telemetry. Synthetic phases cover scrolling/zoom/annotations; network latency is separate.' };
      console.log('[benchmark]', JSON.stringify(result));
      return result;
    },
    stores: { document: useDocumentStore, ui: useUiStore, annotations: useAnnotationStore, settings: useSettingsStore },
  };
  (window as unknown as { __babelBenchmark: typeof api }).__babelBenchmark = api;
}
