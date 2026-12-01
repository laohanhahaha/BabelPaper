/** Tests for ultra-long (1000-page) lazy analysis, full-manual search, on-demand translation, and DocumentAgent tool loop. */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Block, type CommandResult, type EngineEvent } from '@babelpaper/core';
import type { Message } from '@earendil-works/pi-ai';
import {
  AgentStore,
  DocumentAgent,
  DocumentHarness,
  FakeModelDriver,
  ManagedLibrary,
  SearchIndex,
  compactConversationHistory,
  extractDocxContent,
  extractPptxSlides,
  pruneStaleToolResults,
  queryJsonPath,
  queryTabularAttachment,
  sniffImageDimensions,
  summarizeAttachmentBytes,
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
  const dir = mkdtempSync(join(tmpdir(), 'babel-agent-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeChipManualLoader(totalPages: number): { loader: DocumentLoader; analyzedCalls: number[] } {
  const analyzedCalls: number[] = [];
  const loader: DocumentLoader = {
    async load() {
      const pages = Array.from({ length: totalPages }, (_, index) => ({ index, width: 595, height: 842 }));
      return {
        title: 'STM32H7xx Reference Manual (Synthetic 1000p)',
        pages,
        nativeOutline: [
          { title: '1. Memory and Bus Architecture', level: 1, pageIndex: 0 },
          { title: '28. Serial Peripheral Interface (SPI)', level: 1, pageIndex: 840 },
          { title: '28.5.1 SPI Control Register 1 (SPI_CR1)', level: 2, pageIndex: 841 },
        ],
        async extractPageText(pageIndex) {
          if (pageIndex === 841) {
            return 'Section 28.5.1 SPI_CR1 Control Register 1. Base address: 0x40013000. Address offset: 0x00. Reset value: 0x0000 0000. Bit 0 SPE: Serial peripheral enable. Max SCK frequency: 150 MHz.';
          }
          if (pageIndex === 842) {
            return 'Section 28.5.2 SPI_CR2 Control Register 2. Address offset: 0x04. Reset value: 0x0000 0000. Table 42 SPI timing constraints.';
          }
          return `Page ${pageIndex + 1} general reference content.`;
        },
        async getPageDimensions(pageIndex) {
          return pageIndex === 500 ? { width: 842, height: 595 } : { width: 595, height: 842 };
        },
        async analyzePage(pageIndex) {
          analyzedCalls.push(pageIndex);
          const text =
            pageIndex === 841
              ? 'SPI_CR1 Control Register 1 controls serial peripheral enable (SPE) and supports up to 150 MHz SCK clock.'
              : `Reference manual page ${pageIndex + 1} overview paragraph.`;
          const block: Block = {
            id: `p${pageIndex}-b0`,
            pageIndex,
            order: pageIndex * 10,
            kind: 'paragraph',
            bbox: [50, 80, 540, 120],
            fontSize: 10,
            sourceText: text,
            lines: [{ bbox: [50, 80, 540, 120], text, offset: 0 }],
          };
          return [block];
        },
        async previewPage() {
          return { data: 'iVBORw0KGgo=', mimeType: 'image/png' };
        },
        async close() {},
      };
    },
  };
  return { loader, analyzedCalls };
}

describe('Ultra-long chip manual engine + DocumentAgent', () => {
  it('opens a 1000-page manual lazily with instant native TOC, fast full-book search, and targeted page translation', async () => {
    const dir = makeTmp();
    const { loader, analyzedCalls } = makeChipManualLoader(1000);
    const harness = new DocumentHarness({
      projectsDir: dir,
      loader,
      driverFactory: async () => new FakeModelDriver({ charsPerSecond: 100_000, latencyMs: 1 }),
    });
    cleanups.push(() => harness.close());
    const client = { send() {} };

    const t0 = Date.now();
    const opened = (await harness.dispatch(
      { protocolVersion: PROTOCOL_VERSION, requestId: 'open-1', command: { type: 'openDocument', name: 'stm32h7.pdf', data: new Uint8Array([1, 2, 3, 4]) } },
      client,
    )) as CommandResult;
    const openMs = Date.now() - t0;

    expect(opened.ok).toBe(true);
    expect(openMs).toBeLessThan(1000);
    const docId = opened.ok && opened.value?.type === 'opened' ? opened.value.doc.docId : '';
    const session = harness.getSession(docId)!;

    // Native bookmarks appear immediately without parsing 1000 pages.
    const snap = session.snapshot();
    expect(snap.pages.length).toBe(1000);
    expect(snap.outline.length).toBe(3);
    expect(snap.outline[2]?.pageIndex).toBe(841);

    // Wait briefly for initial 6-page window; should NOT eagerly analyze all 1000 pages.
    await new Promise((r) => setTimeout(r, 80));
    expect(analyzedCalls.length).toBeLessThan(20);

    // Search across all 1000 pages finds SPI_CR1 on page 842 (index 841) fast.
    const search = await session.searchDocument('SPI_CR1', 10);
    expect(search.scannedPages).toBe(1000);
    expect(search.matches.some((m) => m.pageIndex === 841 && m.snippet.includes('150 MHz'))).toBe(true);

    // On-demand targeted translation of page 842 only queues page 842 (no whole-book burn).
    const tr = await session.translatePages([841]);
    expect(tr.pageIndices).toEqual([841]);
    expect(tr.queued).toBe(1);
    expect(analyzedCalls).toContain(841);
    expect(analyzedCalls.length).toBeLessThan(20);

    await harness.close();
  });

  it('runs a multi-turn DocumentAgent tool loop, creates a persisted Artifact, and emits navigation + citations', async () => {
    const dir = makeTmp();
    const { loader } = makeChipManualLoader(1000);
    let turn = 0;

    const scriptedDriver: ModelDriver = {
      provider: 'openai',
      model: 'gpt-6.1-sol',
      async call(req: ModelCall): Promise<ModelCallResult> {
        turn++;
        const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
        if (turn === 1) {
          return {
            stopReason: 'stop',
            inputTokens: 100,
            outputTokens: 40,
            cacheReadTokens: 0,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'openai',
              model: 'gpt-6.1-sol',
              timestamp: Date.now(),
              stopReason: 'toolUse',
              content: [{ type: 'toolCall', id: 'tc-1', name: 'search_document', arguments: { query: 'SPI_CR1' } }],
              usage,
            },
          };
        }
        if (turn === 2) {
          return {
            stopReason: 'stop',
            inputTokens: 120,
            outputTokens: 60,
            cacheReadTokens: 0,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'openai',
              model: 'gpt-6.1-sol',
              timestamp: Date.now(),
              stopReason: 'toolUse',
              content: [
                { type: 'toolCall', id: 'tc-2', name: 'read_pages', arguments: { startPage: 842, endPage: 842 } },
                {
                  type: 'toolCall',
                  id: 'tc-3',
                  name: 'create_artifact',
                  arguments: {
                    title: 'SPI_CR1 寄存器速查表',
                    kind: 'table',
                    markdown: '| 寄存器 | 位域 | 频率上限 | 页码 |\n|---|---|---|---|\n| SPI_CR1 | SPE (Bit 0) | 150 MHz | [p.842] |',
                    citations: [842],
                  },
                },
                { type: 'toolCall', id: 'tc-4', name: 'navigate_to_page', arguments: { page: 842 } },
              ],
              usage,
            },
          };
        }
        const reply = '已定位 `SPI_CR1` 控制寄存器（最高 SCK 150 MHz）[p.842]，并生成了右侧速查表产物。';
        req.onText(reply);
        return {
          stopReason: 'stop',
          inputTokens: 150,
          outputTokens: 45,
          cacheReadTokens: 0,
          assistant: {
            role: 'assistant',
            api: 'openai-responses',
            provider: 'openai',
            model: 'gpt-6.1-sol',
            timestamp: Date.now(),
            stopReason: 'stop',
            content: [{ type: 'text', text: reply }],
            usage,
          },
        };
      },
    };

    const harness = new DocumentHarness({ projectsDir: dir, loader, driverFactory: async () => scriptedDriver });
    const store = AgentStore.open(join(dir, 'agent.sqlite'));
    const agent = new DocumentAgent(harness, store);
    const opened = await harness.dispatch(
      { protocolVersion: PROTOCOL_VERSION, requestId: 'open-2', command: { type: 'openDocument', name: 'stm32h7.pdf', data: new Uint8Array([5, 6, 7, 8]) } },
      { send() {} },
    );
    const docId = opened.ok && opened.value?.type === 'opened' ? opened.value.doc.docId : '';
    const agSession = store.createSession(docId, '新对话');

    const events: AgentEvent[] = [];
    const reply = await agent.run(
      { sessionId: agSession.id, docId, prompt: '查一下 SPI_CR1 寄存器并做成速查表', currentPage: 0 },
      (e) => events.push(e),
    );

    expect(reply.citations).toEqual([841]);
    expect(reply.toolTraces.length).toBe(4);
    expect(reply.toolTraces.every((t) => t.status === 'done')).toBe(true);
    expect(reply.artifactIds.length).toBe(1);
    expect(events.some((e) => e.type === 'navigate' && e.pageIndex === 841)).toBe(true);
    expect(events.some((e) => e.type === 'artifact_saved')).toBe(true);

    const savedArtifacts = store.listArtifacts(docId);
    expect(savedArtifacts.length).toBe(1);
    expect(savedArtifacts[0]?.title).toBe('SPI_CR1 寄存器速查表');
    expect(savedArtifacts[0]?.citations).toEqual([841]);

    // Session auto-titled from the first user prompt.
    expect(store.getSession(agSession.id)?.title).toContain('SPI_CR1');

    // Workspace documents tree groups each document with its nested sessions.
    store.upsertDocument({ docId, fileName: 'stm32h7.pdf', title: 'STM32H7xx Manual', source: 'upload', pageCount: 1000, sizeBytes: 12_000_000 });
    store.upsertDocument({ docId: 'doc-second', fileName: 'safmn.pdf', title: 'SAFMN Paper', source: 'sample', pageCount: 10, sizeBytes: 5_000_000 });
    store.renameDocument(docId, 'STM32H7 手册');
    const tree = store.listWorkspaceTree();
    expect(tree.length).toBe(2);
    const stm = tree.find((d) => d.docId === docId)!;
    expect(stm.title).toBe('STM32H7 手册');
    expect(stm.sessions.length).toBe(1);
    expect(stm.sessions[0]?.id).toBe(agSession.id);
    store.removeDocument('doc-second');
    expect(store.listWorkspaceTree().length).toBe(1);

    store.close();
    await harness.close();
  });

  it('manages self-contained document folders with SHA-256 PDF deduplication, disk Markdown artifacts, bundle export, and purge', () => {
    const root = makeTmp();
    const lib = ManagedLibrary.open(root);
    const bytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10]); // %PDF-1.7\n

    const first = lib.importPdfBytes(bytes);
    const second = lib.importPdfBytes(bytes);
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.docId).toBe(first.docId);
    expect(existsSync(lib.sourcePdfPath(first.docId))).toBe(true);
    expect(lib.readSourcePdf(first.docId)?.byteLength).toBe(bytes.byteLength);

    lib.store.upsertDocument({
      docId: first.docId,
      fileName: 'stm32h7.pdf',
      title: 'STM32H7 Reference Manual',
      source: 'upload',
      pageCount: 1000,
      sizeBytes: bytes.byteLength,
    });

    const art = lib.store.saveArtifact({
      docId: first.docId,
      title: 'SPI 寄存器速查',
      kind: 'table',
      markdown: '| Register | Offset |\n|---|---|\n| SPI_CR1 | 0x00 |',
      citations: [841],
    });
    expect(art.filePath).toMatch(/^artifacts\/SPI-寄存器速查-.*\.md$/);
    const diskMdPath = join(lib.docDir(first.docId), art.filePath!);
    expect(existsSync(diskMdPath)).toBe(true);
    expect(readFileSync(diskMdPath, 'utf8')).toContain('SPI_CR1');

    const bundle = lib.buildMarkdownBundle(first.docId, {
      glossary: [{ source: 'Prescaler', target: '预分频器' }],
    });
    expect(bundle?.markdown).toContain('STM32H7 Reference Manual');
    expect(bundle?.markdown).toContain('Prescaler');
    expect(bundle?.markdown).toContain('SPI 寄存器速查');

    const stats = lib.getStats();
    expect(stats.documentCount).toBe(1);
    expect(stats.artifactCount).toBe(1);
    expect(stats.pdfBytes).toBe(bytes.byteLength);

    // Purge removes folder + SQLite records cleanly.
    lib.removeDocument(first.docId, true);
    expect(existsSync(lib.docDir(first.docId))).toBe(false);
    expect(lib.store.listWorkspaceTree().length).toBe(0);
    lib.close();
  });

  it('indexes 1000 pages in persistent SQLite FTS5 + symbol index with exact register, prefix, range, and quote verification', () => {
    const dir = makeTmp();
    const dbPath = join(dir, 'search.sqlite');
    const idx = SearchIndex.open(dbPath);

    const pages = Array.from({ length: 1000 }, (_, pageIndex) => {
      if (pageIndex === 120) {
        return {
          pageIndex,
          heading: '7.1 Overview',
          text: 'General note mentioning SPI_CR1 briefly in the architecture overview.',
        };
      }
      if (pageIndex === 841) {
        return {
          pageIndex,
          heading: '28.5.1 SPI_CR1 Control Register 1',
          text: 'SPI_CR1 control register.\nBase address: 0x40013000\nAddress offset: 0x00\nReset value: 0x00000000\nMax SCK frequency: 150 MHz.\nFigure 28.1 SPI block diagram.',
        };
      }
      if (pageIndex === 842) {
        return {
          pageIndex,
          heading: '28.5.2 SPI_CR2 Control Register 2',
          text: 'SPI_CR2 control register.\nAddress offset: 0x04\nTable 42 SPI electrical characteristics.',
        };
      }
      return { pageIndex, heading: `Chapter ${Math.floor(pageIndex / 50) + 1}`, text: `Reference page ${pageIndex + 1} body text.` };
    });

    idx.indexPages(pages);
    expect(idx.indexedCount()).toBe(1000);
    idx.close();

    // Reopen from disk — zero re-indexing needed, sub-50ms query on 1000 pages.
    const reopened = SearchIndex.open(dbPath);
    expect(reopened.indexedCount()).toBe(1000);

    const t0 = Date.now();
    const hits = reopened.search('SPI_CR1', { mode: 'auto', maxResults: 10 });
    expect(Date.now() - t0).toBeLessThan(100);
    // Heading-weighted BM25 puts the definition page (841) ahead of the passing mention (120).
    expect(hits[0]?.pageIndex).toBe(841);

    // Prefix wildcard matches both SPI_CR1 and SPI_CR2.
    const prefixHits = reopened.search('SPI_*', { mode: 'auto', maxResults: 10 });
    expect(prefixHits.map((h) => h.pageIndex)).toContain(841);
    expect(prefixHits.map((h) => h.pageIndex)).toContain(842);

    // Page-range scoping restricts search to chapter 28 (excludes page 120).
    const scoped = reopened.search('SPI_CR1', { mode: 'auto', startPage: 840, endPage: 850 });
    expect(scoped.map((h) => h.pageIndex)).toEqual([841]);

    // Technical symbol table indexes registers, hex addresses, and Figure/Table anchors.
    const syms = reopened.lookupSymbol('SPI_*');
    expect(syms.map((s) => s.symbol)).toEqual(expect.arrayContaining(['SPI_CR1', 'SPI_CR2']));
    const hexHits = reopened.lookupSymbol('0x40013000');
    expect(hexHits[0]?.pageIndex).toBe(841);
    expect(hexHits[0]?.kind).toBe('hex');

    // Deterministic anti-hallucination quote verification.
    const okQuote = reopened.verifyQuote(841, '0x40013000');
    expect(okQuote.found).toBe(true);
    expect(okQuote.exactLine).toContain('0x40013000');
    const badQuote = reopened.verifyQuote(841, '0xDEADBEEF');
    expect(badQuote.found).toBe(false);

    reopened.close();
  });

  it('compacts long multi-turn conversation history and prunes stale images & verbose tool dumps', () => {
    const longHistory: AgentMessage[] = Array.from({ length: 18 }, (_, i) => ({
      id: `m-${i}`,
      sessionId: 's-1',
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `${i % 2 === 0 ? 'Question' : 'Answer'} turn ${i}: ${'detail '.repeat(120)}`,
      citations: [10 + i],
      toolTraces: [],
      artifactIds: [],
      createdAt: new Date(1700000000000 + i * 1000).toISOString(),
    }));

    const compacted = compactConversationHistory(longHistory, 2500);
    expect(compacted.foldedTurnCount).toBeGreaterThan(0);
    expect(compacted.recentMessages.length).toBeGreaterThanOrEqual(4);
    expect(compacted.foldedSummary).toContain('早期对话摘要');
    expect(compacted.foldedSummary).toContain('[p.11]');

    // Tool-result pruning replaces older base64 images & huge older read_pages outputs while keeping the latest 4 verbatim.
    const loopMsgs: Message[] = [
      { role: 'user', timestamp: 1, content: 'Inspect SPI registers' },
      {
        role: 'toolResult',
        toolCallId: 'tc-img-old',
        toolName: 'inspect_page_image',
        timestamp: 2,
        isError: false,
        content: [
          { type: 'text', text: 'High-resolution image of [p.842].' },
          { type: 'image', data: 'A'.repeat(20_000), mimeType: 'image/png' },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'tc-read-old',
        toolName: 'read_pages',
        timestamp: 3,
        isError: false,
        content: [{ type: 'text', text: '=== Page [p.841] ===\n' + 'X'.repeat(5000) }],
      },
      // 4 recent tool results stay intact:
      ...Array.from({ length: 4 }, (_, k) => ({
        role: 'toolResult' as const,
        toolCallId: `tc-recent-${k}`,
        toolName: 'read_pages',
        timestamp: 10 + k,
        isError: false,
        content: [{ type: 'text' as const, text: `Recent evidence #${k}` }],
      })),
    ];

    const pruned = pruneStaleToolResults(loopMsgs, { keepRecentToolResults: 4 });
    expect(pruned.prunedCount).toBe(2);
    const oldImg = pruned.messages[1]!;
    expect(oldImg.role === 'toolResult' && oldImg.content.some((p) => p.type === 'image')).toBe(false);
    const oldRead = pruned.messages[2]!;
    expect(oldRead.role === 'toolResult' && oldRead.content[0]?.type === 'text' && oldRead.content[0].text.includes('Archived read_pages')).toBe(true);
    const newest = pruned.messages[pruned.messages.length - 1]!;
    expect(newest.role === 'toolResult' && newest.content[0]?.type === 'text' && newest.content[0].text).toBe('Recent evidence #3');
  });

  it('updates mixed landscape page dimensions dynamically and records auditable evidencePages on Agent replies', async () => {
    const dir = makeTmp();
    const { loader } = makeChipManualLoader(1000);
    const eventsEmitted: EngineEvent[] = [];
    let turn = 0;

    const scriptedDriver: ModelDriver = {
      provider: 'openai',
      model: 'gpt-6.1-sol',
      async call(req: ModelCall): Promise<ModelCallResult> {
        turn++;
        const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
        if (turn === 1) {
          return {
            stopReason: 'stop',
            inputTokens: 100,
            outputTokens: 30,
            cacheReadTokens: 0,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'openai',
              model: 'gpt-6.1-sol',
              timestamp: Date.now(),
              stopReason: 'toolUse',
              content: [
                { type: 'toolCall', id: 'tc-sym', name: 'lookup_symbol', arguments: { symbol: 'SPI_*' } },
                { type: 'toolCall', id: 'tc-rd', name: 'read_pages', arguments: { startPage: 842, endPage: 842 } },
                { type: 'toolCall', id: 'tc-img', name: 'inspect_page_image', arguments: { page: 842 } },
                { type: 'toolCall', id: 'tc-ver', name: 'verify_quote', arguments: { page: 842, phrase: '0x40013000' } },
              ],
              usage,
            },
          };
        }
        const reply = '核验完毕：`SPI_CR1` 基地址 `0x40013000`，最高 SCK 150 MHz [p.842]。';
        req.onText(reply);
        return {
          stopReason: 'stop',
          inputTokens: 120,
          outputTokens: 40,
          cacheReadTokens: 0,
          assistant: {
            role: 'assistant',
            api: 'openai-responses',
            provider: 'openai',
            model: 'gpt-6.1-sol',
            timestamp: Date.now(),
            stopReason: 'stop',
            content: [{ type: 'text', text: reply }],
            usage,
          },
        };
      },
    };

    const harness = new DocumentHarness({
      projectsDir: dir,
      loader,
      resolveSearchIndexPath: (docId) => join(dir, `${docId}.search.sqlite`),
      driverFactory: async () => scriptedDriver,
    });
    cleanups.push(() => harness.close());
    const client = {
      send(msg: { kind: string; envelope?: { event: EngineEvent } }) {
        if (msg.kind === 'event' && msg.envelope) eventsEmitted.push(msg.envelope.event);
      },
    };
    const opened = await harness.dispatch(
      { protocolVersion: PROTOCOL_VERSION, requestId: 'open-mixed', command: { type: 'openDocument', name: 'stm32h7.pdf', data: new Uint8Array([9, 8, 7, 6]) } },
      client,
    );
    const docId = opened.ok && opened.value?.type === 'opened' ? opened.value.doc.docId : '';
    await harness.dispatch({ protocolVersion: PROTOCOL_VERSION, requestId: 'sub-1', command: { type: 'subscribe', docId, afterSeq: 0 } }, client);

    const session = harness.getSession(docId)!;
    // Page 500 is a landscape foldout schematic (842x595); analyzing it must update stored page size & emit `page` on pageLayoutReady.
    await session.ensurePageAnalyzed(500);
    expect(session.snapshot().pages[500]).toEqual({ index: 500, width: 842, height: 595 });
    expect(eventsEmitted.some((e) => e.type === 'pageLayoutReady' && e.pageIndex === 500 && e.page?.width === 842)).toBe(true);

    const store = AgentStore.open(join(dir, 'agent.sqlite'));
    const agent = new DocumentAgent(harness, store);
    const agSession = store.createSession(docId, '新对话');

    const msg = await agent.run({ sessionId: agSession.id, docId, prompt: '核实 SPI_CR1 基地址', currentPage: 0 }, () => {});
    expect(msg.evidencePages).toEqual([{ pageIndex: 841, methods: ['read', 'image', 'verify'] }]);
    // Re-reading from SQLite preserves evidencePages across restarts.
    const persisted = store.listMessages(agSession.id).find((m) => m.id === msg.id);
    expect(persisted?.evidencePages).toEqual([{ pageIndex: 841, methods: ['read', 'image', 'verify'] }]);

    store.close();
    await harness.close();
  });

  it('parses CSV/XLSX/DOCX/PPTX/JSON/PNG attachments and enforces read-only SQLite queries', () => {
    // 1. Minimal valid stored-ZIP builder for testing OOXML (.xlsx / .docx / .pptx) with zero external deps.
    const makeStoredZip = (files: Record<string, string>): Uint8Array => {
      const enc = new TextEncoder();
      const localParts: Uint8Array[] = [];
      const cdParts: Uint8Array[] = [];
      let offset = 0;

      for (const [name, content] of Object.entries(files)) {
        const nameBytes = enc.encode(name);
        const dataBytes = enc.encode(content);
        const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(8, 0, true); // stored
        lv.setUint32(18, dataBytes.length, true);
        lv.setUint32(22, dataBytes.length, true);
        lv.setUint16(26, nameBytes.length, true);
        local.set(nameBytes, 30);
        local.set(dataBytes, 30 + nameBytes.length);
        localParts.push(local);

        const cd = new Uint8Array(46 + nameBytes.length);
        const cv = new DataView(cd.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(10, 0, true);
        cv.setUint32(20, dataBytes.length, true);
        cv.setUint32(24, dataBytes.length, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint32(42, offset, true);
        cd.set(nameBytes, 46);
        cdParts.push(cd);

        offset += local.length;
      }

      const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
      const eocd = new Uint8Array(22);
      const ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, cdParts.length, true);
      ev.setUint16(10, cdParts.length, true);
      ev.setUint32(12, cdSize, true);
      ev.setUint32(16, offset, true);

      const total = offset + cdSize + eocd.length;
      const out = new Uint8Array(total);
      let pos = 0;
      for (const p of [...localParts, ...cdParts, eocd]) {
        out.set(p, pos);
        pos += p.length;
      }
      return out;
    };

    // CSV deterministic SQL query + SQL safety guard
    const csvBytes = new TextEncoder().encode(
      'Pin,Signal,MaxMHz,Speed\nPA5,SPI1_SCK,150,HIGH\nPA6,SPI1_MISO,150,HIGH\nPB3,SPI3_SCK,80,MEDIUM\n',
    );
    const csvSummary = summarizeAttachmentBytes('pinmux.csv', 'text/csv', csvBytes);
    expect(csvSummary.kind).toBe('table');
    expect(csvSummary.summary.rowCount).toBe(3);
    expect(csvSummary.summary.columns?.find((c) => c.sqlName === 'MaxMHz')?.type).toBe('number');

    const sqlRes = queryTabularAttachment(csvBytes, 'pinmux.csv', {
      sql: 'SELECT row_num, Pin, Signal, MaxMHz FROM data WHERE MaxMHz >= 100 ORDER BY row_num',
    });
    expect(sqlRes.returnedRows).toBe(2);
    expect(sqlRes.rows[0]).toMatchObject({ row_num: 1, Pin: 'PA5', Signal: 'SPI1_SCK', MaxMHz: 150 });
    expect(() => queryTabularAttachment(csvBytes, 'pinmux.csv', { sql: 'DELETE FROM data' })).toThrow(/只读/);
    expect(() => queryTabularAttachment(csvBytes, 'pinmux.csv', { sql: 'SELECT * FROM data; DROP TABLE data' })).toThrow(/单条/);

    // XLSX built-in ZIP+XML sheet parsing + SQL query
    const xlsxBytes = makeStoredZip({
      'xl/sharedStrings.xml': '<sst><si><t>Rail</t></si><si><t>VoltageV</t></si><si><t>VDD_CORE</t></si><si><t>VDD_IO</t></si></sst>',
      'xl/workbook.xml': '<workbook><sheets><sheet name="PowerRails"/></sheets></workbook>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1.2</v></c></row>' +
        '<row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>3.3</v></c></row>' +
        '</sheetData></worksheet>',
    });
    const xlsxRes = queryTabularAttachment(xlsxBytes, 'power.xlsx', {
      sql: 'SELECT sheet_max FROM (SELECT MAX(VoltageV) AS sheet_max FROM data)',
    });
    expect(xlsxRes.sheetName).toBe('PowerRails');
    expect(xlsxRes.rows[0]?.sheet_max).toBe(3.3);

    // DOCX paragraphs + Markdown table extraction
    const docxBytes = makeStoredZip({
      'word/document.xml':
        '<w:document><w:body><w:p><w:r><w:t>Board Spec v2</w:t></w:r></w:p>' +
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Signal</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Limit</w:t></w:r></w:p></w:tc></w:tr>' +
        '<w:tr><w:tc><w:p><w:r><w:t>SPI_CLK</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>120 MHz</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
        '</w:body></w:document>',
      'word/media/image1.png': 'PNGDATA',
    });
    const docx = extractDocxContent(docxBytes);
    expect(docx.text).toContain('Board Spec v2');
    expect(docx.text).toContain('| SPI_CLK | 120 MHz |');
    expect(docx.embeddedImages).toEqual(['image1.png']);

    // PPTX slide extraction
    const pptxBytes = makeStoredZip({
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Clock Tree Review</a:t></a:r></a:p></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>PLL1 = 480 MHz</a:t></a:r></a:p></p:sld>',
    });
    const pptx = extractPptxSlides(pptxBytes);
    expect(pptx.slides.length).toBe(2);
    expect(pptx.slides[1]?.text).toContain('480 MHz');

    // JSON path + PNG header sniffing
    expect(queryJsonPath('{"peripherals":{"SPI1":{"maxMHz":150}}}', 'peripherals.SPI1.maxMHz')).toEqual({ found: true, value: 150 });
    const pngHeader = new Uint8Array(24);
    pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    new DataView(pngHeader.buffer).setUint32(16, 1280, false);
    new DataView(pngHeader.buffer).setUint32(20, 720, false);
    expect(sniffImageDimensions(pngHeader)).toEqual({ width: 1280, height: 720 });
  });

  it('runs multimodal attachments (inline PNG + CSV SQL + JSON path) and cross-library PDF search inside DocumentAgent', async () => {
    const dir = makeTmp();
    const lib = ManagedLibrary.open(join(dir, 'lib'));
    cleanups.push(() => lib.close());

    const { loader } = makeChipManualLoader(100);
    let capturedFirstTurnHasImage = false;
    let turn = 0;

    // Seed a second PDF into the Managed Library (e.g. an Errata sheet) with its own FTS5 index!
    const errataPdfBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 1, 2, 3]);
    const errataImported = lib.importPdfBytes(errataPdfBytes);
    lib.store.upsertDocument({
      docId: errataImported.docId,
      fileName: 'STM32H7_Errata.pdf',
      title: 'STM32H7 Errata Rev.5',
      source: 'upload',
      pageCount: 12,
      sizeBytes: errataPdfBytes.byteLength,
    });
    const errataIdx = SearchIndex.open(lib.searchIndexPath(errataImported.docId));
    errataIdx.indexPages([
      { pageIndex: 3, heading: '2.15.1 SPI DMA Limitation', text: 'Errata ES0392: SPI1 fails above 100 MHz on Revision Y silicon when DMA is active.' },
    ]);
    errataIdx.close();

    let csvAttId = '';
    let jsonAttId = '';
    let imgAttId = '';

    const scriptedDriver: ModelDriver = {
      provider: 'openai',
      model: 'gpt-6.1-sol',
      async call(req: ModelCall): Promise<ModelCallResult> {
        turn++;
        const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
        if (turn === 1) {
          const lastUser = req.messages?.[req.messages.length - 1];
          capturedFirstTurnHasImage =
            !!lastUser &&
            lastUser.role === 'user' &&
            Array.isArray(lastUser.content) &&
            lastUser.content.some((p) => p.type === 'image');
          return {
            stopReason: 'stop',
            inputTokens: 100,
            outputTokens: 40,
            cacheReadTokens: 0,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'openai',
              model: 'gpt-6.1-sol',
              timestamp: Date.now(),
              stopReason: 'toolUse',
              content: [
                { type: 'toolCall', id: 'tc-src', name: 'list_project_sources', arguments: {} },
                {
                  type: 'toolCall',
                  id: 'tc-sql',
                  name: 'query_attachment_table',
                  arguments: { attachmentId: csvAttId, sql: "SELECT row_num, Pin, Speed FROM data WHERE Signal = 'SPI1_SCK'" },
                },
                {
                  type: 'toolCall',
                  id: 'tc-json',
                  name: 'read_attachment',
                  arguments: { sourceId: jsonAttId, jsonPath: 'spi1.clockMHz' },
                },
                {
                  type: 'toolCall',
                  id: 'tc-errata',
                  name: 'search_attachment',
                  arguments: { sourceId: errataImported.docId, query: 'Revision Y' },
                },
              ],
              usage,
            },
          };
        }
        const reply = '核验发现冲突：`pinmux.csv` 第 1 行 `PA5` 配置了 `LOW_SPEED`，而 `config.json` 请求 120 MHz，且《STM32H7 Errata Rev.5》p.4 指出 Revision Y 芯片开启 DMA 时超过 100 MHz 会失败。';
        req.onText(reply);
        return {
          stopReason: 'stop',
          inputTokens: 120,
          outputTokens: 60,
          cacheReadTokens: 0,
          assistant: {
            role: 'assistant',
            api: 'openai-responses',
            provider: 'openai',
            model: 'gpt-6.1-sol',
            timestamp: Date.now(),
            stopReason: 'stop',
            content: [{ type: 'text', text: reply }],
            usage,
          },
        };
      },
    };

    const harness = new DocumentHarness({
      projectsDir: lib.docsDir,
      resolveProjectPath: (docId) => lib.projectDbPath(docId),
      resolveSearchIndexPath: (docId) => lib.searchIndexPath(docId),
      loader,
      driverFactory: async () => scriptedDriver,
    });
    cleanups.push(() => harness.close());

    const opened = await harness.dispatch(
      { protocolVersion: PROTOCOL_VERSION, requestId: 'open-main', command: { type: 'openDocument', name: 'STM32H7_RM.pdf', data: new Uint8Array([37, 80, 68, 70, 99]) } },
      { send() {} },
    );
    const mainDocId = opened.ok && opened.value?.type === 'opened' ? opened.value.doc.docId : '';
    const agSession = lib.store.createSession(mainDocId, 'SPI 排查');

    // Upload 3 attachments into this PDF project's conversation: PNG waveform, pinmux.csv, config.json
    const pngBytes = new Uint8Array(24);
    pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    new DataView(pngBytes.buffer).setUint32(16, 800, false);
    new DataView(pngBytes.buffer).setUint32(20, 600, false);
    imgAttId = 'att-img-1';
    const imgPath = lib.saveAttachmentFile(mainDocId, imgAttId, 'spi_wave.png', pngBytes);
    lib.store.saveAttachment({
      id: imgAttId,
      docId: mainDocId,
      sessionId: agSession.id,
      fileName: 'spi_wave.png',
      mimeType: 'image/png',
      kind: 'image',
      sizeBytes: pngBytes.byteLength,
      filePath: imgPath,
      summary: summarizeAttachmentBytes('spi_wave.png', 'image/png', pngBytes).summary,
    });

    const csvBytes = new TextEncoder().encode('Pin,Signal,Speed\nPA5,SPI1_SCK,LOW_SPEED\nPA6,SPI1_MISO,HIGH\n');
    csvAttId = 'att-csv-1';
    const csvPath = lib.saveAttachmentFile(mainDocId, csvAttId, 'pinmux.csv', csvBytes);
    lib.store.saveAttachment({
      id: csvAttId,
      docId: mainDocId,
      sessionId: agSession.id,
      fileName: 'pinmux.csv',
      mimeType: 'text/csv',
      kind: 'table',
      sizeBytes: csvBytes.byteLength,
      filePath: csvPath,
      summary: summarizeAttachmentBytes('pinmux.csv', 'text/csv', csvBytes).summary,
    });

    const jsonBytes = new TextEncoder().encode('{"spi1":{"clockMHz":120,"dma":true}}');
    jsonAttId = 'att-json-1';
    const jsonPath = lib.saveAttachmentFile(mainDocId, jsonAttId, 'config.json', jsonBytes);
    lib.store.saveAttachment({
      id: jsonAttId,
      docId: mainDocId,
      sessionId: agSession.id,
      fileName: 'config.json',
      mimeType: 'application/json',
      kind: 'structured',
      sizeBytes: jsonBytes.byteLength,
      filePath: jsonPath,
      summary: summarizeAttachmentBytes('config.json', 'application/json', jsonBytes).summary,
    });

    const agent = new DocumentAgent(harness, lib.store, { library: lib, pdfLoader: loader });
    const msg = await agent.run(
      {
        sessionId: agSession.id,
        docId: mainDocId,
        prompt: '结合我上传的示波器图、pinmux.csv、config.json 和库里的勘误表，帮我查 SPI1 异常原因',
        attachmentIds: [imgAttId, csvAttId, jsonAttId],
        currentPage: 0,
      },
      () => {},
    );

    expect(capturedFirstTurnHasImage).toBe(true);
    expect(msg.toolTraces.length).toBe(4);
    expect(msg.toolTraces.every((t) => t.status === 'done')).toBe(true);
    expect(msg.evidenceSources?.map((s) => s.label)).toEqual(
      expect.arrayContaining(['spi_wave.png', 'pinmux.csv', 'config.json', 'STM32H7 Errata Rev.5']),
    );
    expect(msg.evidenceSources?.find((s) => s.label === 'pinmux.csv')?.methods).toContain('sql');

    // Verify user message persisted attachmentIds and assistant message persisted evidenceSources in SQLite.
    const msgs = lib.store.listMessages(agSession.id);
    expect(msgs[0]?.attachmentIds).toEqual([imgAttId, csvAttId, jsonAttId]);
    expect(msgs[1]?.evidenceSources?.length).toBe(4);
  });
});
