/**
 * Phase 1 unit & integration tests for:
 * 1. Context Engineering: ObservationStore lossless offloading, Prompt-Cache
 *    immutable L0 prefix pinning, evidence-preserving rolling compaction, and
 *    live `context_stats` telemetry.
 * 2. App-Control Agent: `read_observation`, `add_reader_annotation`,
 *    `control_reader_view`, `open_library_document`, and SSRF-safe
 *    `import_paper_from_url` with SHA-256 deduplication.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Block, type CommandResult, type EngineEvent } from '@babelpaper/core';
import type { Message } from '@earendil-works/pi-ai';
import {
  AgentStore,
  DocumentAgent,
  DocumentHarness,
  ManagedLibrary,
  ObservationStore,
  buildPinnedDocumentSkeleton,
  compactConversationHistory,
  normalizeAndValidatePaperPdfUrl,
  pruneStaleToolResults,
  type AgentEvent,
  type AgentMessage,
  type DocumentLoader,
  type ModelCall,
  type ModelCallResult,
  type ModelDriver,
} from '../src';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'babel-phase1-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeSyntheticLoader(options: { title?: string; verbosePage?: boolean } = {}): DocumentLoader {
  return {
    async load() {
      const pages = Array.from({ length: 12 }, (_, index) => ({ index, width: 595, height: 842 }));
      return {
        title: options.title ?? 'Deep Residual Learning for Image Recognition',
        pages,
        nativeOutline: [
          { title: '1. Introduction', level: 1, pageIndex: 0 },
          { title: '3. Deep Residual Learning', level: 1, pageIndex: 2 },
          { title: '3.1 Residual Learning', level: 2, pageIndex: 2 },
        ],
        async extractPageText(pageIndex) {
          if (pageIndex === 1) {
            return 'Figure 2. Residual learning: a building block. We explicitly let these layers fit a residual mapping.';
          }
          if (pageIndex === 2) {
            return 'Formally, denoting the desired underlying mapping as H(x), we let the stacked nonlinear layers fit another mapping of F(x) := H(x) - x.';
          }
          return `Synthetic page ${pageIndex + 1} body text.`;
        },
        async analyzePage(pageIndex) {
          if (options.verbosePage && pageIndex === 0) {
            const hugeLines = Array.from({ length: 120 }, (_, i) =>
              i === 85
                ? `Register entry 85: SPI_CR1 base address 0x40013000 [p.1] exact reset 0x0000.`
                : `Line ${i + 1}: verbose engineering specification detail padding text for offload test.`,
            ).join('\n');
            const block: Block = {
              id: 'p0-huge',
              pageIndex: 0,
              order: 0,
              kind: 'paragraph',
              bbox: [40, 60, 540, 780],
              fontSize: 10,
              sourceText: hugeLines,
              lines: [{ bbox: [40, 60, 540, 780], text: hugeLines, offset: 0 }],
            };
            return [block];
          }
          const text =
            pageIndex === 1
              ? 'We address the degradation problem by introducing a deep residual learning framework.'
              : `Synthetic paragraph on page ${pageIndex + 1}.`;
          const block: Block = {
            id: `p${pageIndex}-b0`,
            pageIndex,
            order: pageIndex * 10,
            kind: 'paragraph',
            bbox: [40, 60, 540, 120],
            fontSize: 10,
            sourceText: text,
            lines: [{ bbox: [40, 60, 540, 120], text, offset: 0 }],
          };
          return [block];
        },
        async close() {},
      };
    },
  };
}

function makeScriptedDriver(
  steps: Array<(call: ModelCall) => { text?: string; toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>; cacheReadTokens?: number }>,
): { driver: ModelDriver; calls: ModelCall[] } {
  const calls: ModelCall[] = [];
  let idx = 0;
  const driver: ModelDriver = {
    provider: 'openai',
    model: 'gpt-5',
    async call(request): Promise<ModelCallResult> {
      calls.push(request);
      const stepFn = steps[Math.min(idx++, steps.length - 1)]!;
      const out = stepFn(request);
      if (out.text) request.onText(out.text);
      const content = [
        ...(out.text ? [{ type: 'text' as const, text: out.text }] : []),
        ...(out.toolCalls ?? []).map((tc) => ({
          type: 'toolCall' as const,
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments as Record<string, any>,
        })),
      ];
      return {
        stopReason: 'stop',
        inputTokens: 1200,
        outputTokens: 120,
        cacheReadTokens: out.cacheReadTokens ?? 0,
        assistant: {
          role: 'assistant',
          api: 'openai-responses',
          provider: 'openai',
          model: 'gpt-5',
          timestamp: Date.now(),
          stopReason: out.toolCalls?.length ? 'toolUse' : 'stop',
          content,
          usage: {
            input: 1200,
            output: 120,
            cacheRead: out.cacheReadTokens ?? 0,
            cacheWrite: 0,
            totalTokens: 1320,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      };
    },
  };
  return { driver, calls };
}

describe('Phase 1A — Context Engineering primitives', () => {
  it('offloads large outputs into ObservationStore with anchor extraction, disk mirror, grep & line slicing', () => {
    const dir = makeTmp();
    const store = new ObservationStore({ diskDir: join(dir, 'obs'), maxInlineChars: 500, maxInlineLines: 20, maxEntries: 3 });

    const short = store.maybeOffload('verify_quote', 'Short verbatim match');
    expect(short.offloaded).toBe(false);
    expect(short.text).toBe('Short verbatim match');

    const lines = Array.from({ length: 45 }, (_, i) =>
      i === 24 ? 'Line 25: [p.12] SPI_CR1 at 0x40013000 ref 10.1109/CVPR.2016.90' : `Line ${i + 1}: specification data`,
    ).join('\n');
    const offloaded = store.maybeOffload('read_pages', lines);
    expect(offloaded.offloaded).toBe(true);
    expect(offloaded.refId).toBe('obs-001');
    expect(offloaded.text).toContain('obs-001');
    expect(offloaded.text).toContain('[p.12]');
    expect(offloaded.text).toContain('0x40013000');
    expect(existsSync(join(dir, 'obs', 'obs-001.txt'))).toBe(true);

    const grepped = store.read('obs-001', { query: '0x40013000' })!;
    expect(grepped.matchCount).toBe(1);
    expect(grepped.content).toContain('L25:');
    expect(grepped.content).toContain('L23:'); // ±2 context lines

    const sliced = store.read('obs-001', { startLine: 10, maxLines: 5 })!;
    expect(sliced.startLine).toBe(10);
    expect(sliced.endLine).toBe(14);
    expect(sliced.content).toContain('L10:');

    // FIFO eviction respects maxEntries = 3
    store.put('t2', 'payload 2');
    store.put('t3', 'payload 3');
    store.put('t4', 'payload 4');
    expect(store.size).toBe(3);
    expect(store.read('obs-001')).toBeNull();
  });

  it('preserves evidence pages, paper URLs, and artifact IDs during history compaction & offloads stale tool results', () => {
    const history: AgentMessage[] = Array.from({ length: 10 }, (_, i) => ({
      id: `m-${i}`,
      sessionId: 's1',
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turn ${i}: ${'detailed analysis '.repeat(35)}`,
      citations: i === 1 ? [2] : [],
      evidencePages: i === 1 ? [{ pageIndex: 2, methods: ['verify'] }] : [],
      evidenceSources:
        i === 1
          ? [{ sourceId: 'arxiv:1603.05027', label: 'ResNet v2', kind: 'paper', methods: ['literature'], url: 'https://arxiv.org/abs/1603.05027' }]
          : [],
      toolTraces: [],
      artifactIds: i === 1 ? ['art-001'] : [],
      createdAt: new Date(1700000000000 + i * 1000).toISOString(),
    }));

    const compacted = compactConversationHistory(history, 400);
    expect(compacted.foldedTurnCount).toBeGreaterThan(0);
    expect(compacted.foldedSummary).toContain('[p.3]');
    expect(compacted.foldedSummary).toContain('https://arxiv.org/abs/1603.05027');
    expect(compacted.foldedSummary).toContain('art-001');

    const obs = new ObservationStore();
    const msgs: Message[] = [
      { role: 'toolResult', toolCallId: 'c1', toolName: 'read_pages', isError: false, timestamp: 1, content: [{ type: 'text', text: 'A'.repeat(2500) + ' 0x40013000' }] },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'read_pages', isError: false, timestamp: 2, content: [{ type: 'text', text: 'recent' }] },
    ];
    const pruned = pruneStaleToolResults(msgs, { keepRecentToolResults: 1, staleTextThreshold: 500, observationStore: obs });
    expect(pruned.prunedCount).toBe(1);
    expect(pruned.offloadedCount).toBe(1);
    const stubText = (pruned.messages[0] as any).content[0].text as string;
    expect(stubText).toContain('obs-001');
    expect(stubText).toContain('read_observation');
    expect(obs.read('obs-001', { query: '0x40013000' })?.matchCount).toBe(1);
  });

  it('builds a deterministic L0 skeleton and keeps system prefix byte-identical across compacted turns', async () => {
    const dir = makeTmp();
    const lib = ManagedLibrary.open(join(dir, 'lib'));
    cleanups.push(() => lib.close());

    const { driver, calls } = makeScriptedDriver([
      () => ({ text: 'First reply [p.2]', cacheReadTokens: 0 }),
      () => ({ text: 'Second reply [p.3]', cacheReadTokens: 980 }),
    ]);
    const harness = new DocumentHarness({
      projectsDir: join(dir, 'projects'),
      loader: makeSyntheticLoader(),
      driverFactory: async () => driver,
    });
    harness.configure({
      profile: {
        provider: 'openai',
        model: 'gpt-5',
        baseUrl: '',
        apiKey: 'test',
        contextWindowTokens: 64_000,
      },
      concurrency: 2,
    });
    cleanups.push(() => harness.close());
    const opened = (await harness.dispatch(
      { protocolVersion: PROTOCOL_VERSION, requestId: 'o1', command: { type: 'openDocument', name: 'resnet.pdf', data: new Uint8Array([37, 80, 68, 70, 45]) } },
      { send() {} },
    )) as CommandResult;
    const docId = opened.ok && opened.value?.type === 'opened' ? opened.value.doc.docId : '';
    const agent = new DocumentAgent(harness, lib.store, { library: lib });
    const sess = lib.store.createSession(docId, 'Cache Pinning Test');

    // Seed enough older turns so rolling compaction triggers between runs
    for (let i = 0; i < 6; i++) {
      lib.store.appendMessage({ sessionId: sess.id, role: i % 2 === 0 ? 'user' : 'assistant', content: `History ${i} ${'x'.repeat(2000)}` });
    }

    const events1: AgentEvent[] = [];
    await agent.run({ sessionId: sess.id, docId, prompt: 'Question 1', currentPage: 0 }, (e) => events1.push(e));
    // Add more history to force different foldedSummary on run 2
    for (let i = 0; i < 6; i++) {
      lib.store.appendMessage({ sessionId: sess.id, role: i % 2 === 0 ? 'user' : 'assistant', content: `More History ${i} ${'y'.repeat(2500)}` });
    }
    const events2: AgentEvent[] = [];
    const saved2 = await agent.run({ sessionId: sess.id, docId, prompt: 'Question 2', currentPage: 4 }, (e) => events2.push(e));

    // Pinned system prefix stays 100% byte-identical despite changing currentPage & rolling compaction!
    expect(calls).toHaveLength(2);
    expect(calls[0]!.system).toBe(calls[1]!.system);
    expect(calls[0]!.system).toContain('Deep Residual Learning for Image Recognition');
    expect(calls[0]!.system).toContain('3.1 Residual Learning');
    expect(events2.some((e) => e.type === 'context_stats')).toBe(true);
    expect(saved2.contextStats?.cacheReadTokens).toBe(980);
    expect(saved2.contextStats?.compactedMessages).toBeGreaterThan(0);

    const skel = buildPinnedDocumentSkeleton({ docId: 'd1', title: 'T', pageCount: 5 }, []);
    expect(skel).toContain('总页数：5 页');
  });
});

describe('Phase 1B — App-Control Agent tools & PDF URL import security', () => {
  it('validates & normalizes paper PDF URLs while blocking SSRF private/loopback hosts', () => {
    expect(normalizeAndValidatePaperPdfUrl('https://arxiv.org/abs/1603.05027')).toBe('https://arxiv.org/pdf/1603.05027.pdf');
    expect(normalizeAndValidatePaperPdfUrl('https://arxiv.org/html/2302.13800v2')).toBe('https://arxiv.org/pdf/2302.13800v2.pdf');
    expect(normalizeAndValidatePaperPdfUrl('https://arxiv.org/pdf/1603.05027')).toBe('https://arxiv.org/pdf/1603.05027.pdf');
    expect(() => normalizeAndValidatePaperPdfUrl('http://example.com/a.pdf')).toThrow(/HTTPS/);
    expect(() => normalizeAndValidatePaperPdfUrl('https://127.0.0.1/secret.pdf')).toThrow(/安全策略/);
    expect(() => normalizeAndValidatePaperPdfUrl('https://169.254.169.254/latest/meta-data')).toThrow(/安全策略/);
    expect(() => normalizeAndValidatePaperPdfUrl('https://localhost:8080/a.pdf')).toThrow(/安全策略/);
  });

  it('executes read_observation, add_reader_annotation, control_reader_view, open_library_document, and import_paper_from_url end-to-end', async () => {
    const dir = makeTmp();
    const lib = ManagedLibrary.open(join(dir, 'lib'));
    cleanups.push(() => lib.close());

    // Pre-populate a second PDF in ManagedLibrary so `open_library_document` can switch to it
    const otherBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 1, 2, 3]);
    const otherImp = lib.importPdfBytes(otherBytes);
    lib.store.upsertDocument({
      docId: otherImp.docId,
      fileName: 'attention.pdf',
      title: 'Attention Is All You Need',
      source: 'sample',
      pageCount: 15,
      sizeBytes: otherBytes.byteLength,
    });

    const remotePdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 9, 8, 7, 6]);
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://arxiv.org/pdf/1603.05027.pdf') {
        return new Response(remotePdfBytes, {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      }
      return new Response('<html>not a pdf</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    };

    const { driver } = makeScriptedDriver([
      // Turn 0: trigger oversized read_pages (auto-offloads to obs-001) + add_reader_annotation + control_reader_view
      () => ({
        toolCalls: [
          { id: 'tc-1', name: 'read_pages', arguments: { startPage: 1, endPage: 1 } },
          {
            id: 'tc-2',
            name: 'add_reader_annotation',
            arguments: {
              page: 2,
              quote: 'deep residual learning framework',
              kind: 'highlight',
              color: 'blue',
              note: 'Core contribution of ResNet',
            },
          },
          {
            id: 'tc-3',
            name: 'control_reader_view',
            arguments: { workspaceMode: 'split', theme: 'dark', brightness: 78, zoom: 1.15 },
          },
        ],
      }),
      // Turn 1: zoom into offloaded handle obs-001 + import arXiv paper + open library doc
      () => ({
        toolCalls: [
          { id: 'tc-4', name: 'read_observation', arguments: { refId: 'obs-001', query: '0x40013000' } },
          {
            id: 'tc-5',
            name: 'import_paper_from_url',
            arguments: { url: 'https://arxiv.org/abs/1603.05027', title: 'ResNet v2', openAfterImport: false },
          },
          {
            id: 'tc-6',
            name: 'open_library_document',
            arguments: { docId: 'Attention Is All You Need', page: 4 },
          },
        ],
      }),
      // Turn 2: final answer
      () => ({ text: '已核验寄存器 `0x40013000` [p.1]，在第 2 页添加蓝色高亮批注 [p.2]，导入 ResNet v2，并为您切换至 Attention 论文第 4 页。' }),
    ]);

    const loader = makeSyntheticLoader({ verbosePage: true });
    const harness = new DocumentHarness({
      projectsDir: join(dir, 'projects'),
      loader,
      driverFactory: async () => driver,
    });
    harness.configure({
      profile: null,
      concurrency: 2,
      searchConfig: {
        webProvider: 'native',
        literatureSources: ['openalex', 'arxiv'],
        maxResults: 6,
        apiKeys: {},
        fetch: mockFetch,
      },
    });
    cleanups.push(() => harness.close());

    const engineEvents: EngineEvent[] = [];
    const client = { send: (m: any) => { if (m.kind === 'event') engineEvents.push(m.envelope.event); } };
    const opened = (await harness.dispatch(
      { protocolVersion: PROTOCOL_VERSION, requestId: 'o1', command: { type: 'openDocument', name: 'resnet.pdf', data: new Uint8Array([37, 80, 68, 70, 45, 50]) } },
      client,
    )) as CommandResult;
    const docId = opened.ok && opened.value?.type === 'opened' ? opened.value.doc.docId : '';
    await harness.dispatch(
      { protocolVersion: PROTOCOL_VERSION, requestId: 'sub1', command: { type: 'subscribe', docId, afterSeq: 0 } },
      client,
    );
    const agent = new DocumentAgent(harness, lib.store, { library: lib, pdfLoader: loader });
    const sess = lib.store.createSession(docId, 'App-Control E2E');

    const events: AgentEvent[] = [];
    const saved = await agent.run(
      { sessionId: sess.id, docId, prompt: '读第1页并标注第2页核心句，顺便下载 ResNet v2 并打开 Attention 第4页' },
      (e) => events.push(e),
    );

    // 1. Oversized read_pages was auto-offloaded to obs-001 and read_observation succeeded
    const obsTrace = saved.toolTraces.find((t) => t.name === 'read_observation');
    expect(obsTrace?.status).toBe('done');
    expect(obsTrace?.resultPreview).toContain('obs-001');
    expect(saved.contextStats?.offloadedObservations).toBeGreaterThanOrEqual(1);

    // 2. Real persisted Annotation saved in DocumentSession & broadcast via annotationSaved
    expect(engineEvents.some((e) => e.type === 'annotationSaved')).toBe(true);
    const annAction = events.find((e) => e.type === 'ui_action' && e.action.kind === 'annotation_added');
    expect(annAction).toBeDefined();

    // 3. control_reader_view emitted exact sanitized ui_action
    const viewAction = events.find((e) => e.type === 'ui_action' && e.action.kind === 'control_view');
    expect(viewAction && viewAction.type === 'ui_action' ? viewAction.action : null).toMatchObject({
      kind: 'control_view',
      workspaceMode: 'split',
      theme: 'dark',
      brightness: 78,
      zoom: 1.15,
    });

    // 4. import_paper_from_url downloaded, validated %PDF-, deduplicated into ManagedLibrary & registered in AgentStore
    const importedDoc = lib.store.listWorkspaceTree().find((d) => d.title === 'ResNet v2');
    expect(importedDoc).toBeDefined();
    expect(lib.hasSourcePdf(importedDoc!.docId)).toBe(true);
    expect(events.some((e) => e.type === 'ui_action' && e.action.kind === 'library_updated')).toBe(true);

    // 5. open_library_document emitted open_document with 0-based pageIndex = 3
    const openAction = events.find((e) => e.type === 'ui_action' && e.action.kind === 'open_document');
    expect(openAction && openAction.type === 'ui_action' ? openAction.action : null).toMatchObject({
      kind: 'open_document',
      docId: otherImp.docId,
      fileName: 'attention.pdf',
      pageIndex: 3,
    });
  });
});
