import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, segmentsText, type Block, type EngineMessage, type Segment } from '@babelpaper/core';
import {
  DocumentHarness,
  FakeModelDriver,
  ManagedLibrary,
  ProjectStore,
  SearchIndex,
  buildPrintablePagesFromBlocks,
  buildPrintableTranslationHtml,
  type DocumentLoader,
} from '../src/index';

function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'bp-p1-'));
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
      } catch {
        // Windows SQLite WAL handle release lag in tmpdir — ignore non-fatal cleanup error.
      }
    },
  };
}

describe('P1: library metadata, cross-doc search, inline edit, and PDF export', () => {
  it('persists pinned state, deduplicated tags, lastPage, and searches across multiple indexed documents', () => {
    const { dir, cleanup } = makeTempDir();
    try {
      const lib = ManagedLibrary.open(dir);
      try {
        lib.store.upsertDocument({
          docId: 'doc-mcu',
          fileName: 'stm32h7.pdf',
          title: 'STM32H7 Reference Manual',
          pageCount: 3329,
          sizeBytes: 1024,
        });
        lib.store.upsertDocument({
          docId: 'doc-paper',
          fileName: 'attention.pdf',
          title: 'Attention Is All You Need',
          pageCount: 15,
          sizeBytes: 512,
        });

        lib.store.updateDocumentMeta('doc-mcu', {
          pinned: true,
          tags: ['芯片', 'STM32', '芯片'],
          lastPage: 419,
        });
        lib.store.updateDocumentMeta('doc-paper', {
          tags: ['Transformer', 'AI'],
          lastPage: 4,
        });

        const tree = lib.store.listWorkspaceTree();
        expect(tree[0]?.docId).toBe('doc-mcu');
        expect(tree[0]?.pinned).toBe(true);
        expect(tree[0]?.tags).toEqual(['芯片', 'STM32']);
        expect(tree[0]?.lastPage).toBe(419);

        // Populate search.sqlite for both managed docs.
        const idxMcu = SearchIndex.open(lib.searchIndexPath('doc-mcu'));
        idxMcu.indexPages([
          {
            pageIndex: 133,
            text: 'SPI1_CR1 register configures clock polarity and DMA mode for peripheral SPI1.',
            heading: 'SPI Control Register',
          },
        ]);
        idxMcu.close();

        const idxPaper = SearchIndex.open(lib.searchIndexPath('doc-paper'));
        idxPaper.indexPages([
          {
            pageIndex: 3,
            text: 'Scaled Dot-Product Attention computes softmax(QK^T / sqrt(d_k)) V.',
            heading: '3.2.1 Attention',
          },
        ]);
        idxPaper.close();

        const resAll = lib.searchLibrary('SPI1_CR1', { mode: 'symbol' });
        expect(resAll.totalDocs).toBe(2);
        expect(resAll.indexedDocs).toBe(2);
        expect(resAll.matches[0]).toMatchObject({
          docId: 'doc-mcu',
          title: 'STM32H7 Reference Manual',
          pageIndex: 133,
        });

        const resTag = lib.searchLibrary('Attention', { tag: 'Transformer' });
        expect(resTag.totalDocs).toBe(1);
        expect(resTag.matches[0]?.docId).toBe('doc-paper');
        expect(resTag.matches[0]?.pageIndex).toBe(3);

        const resTagMiss = lib.searchLibrary('Attention', { tag: '芯片' });
        expect(resTagMiss.matches).toHaveLength(0);
      } finally {
        lib.close();
      }
    } finally {
      cleanup();
    }
  });

  it('commits inline manual edits as persisted revisions in project.babel and survives reopen', async () => {
    const { dir, cleanup } = makeTempDir();
    try {
      const fakeLoader: DocumentLoader = {
        async load() {
          return {
            title: 'Inline Edit Paper',
            pages: [{ index: 0, width: 600, height: 800 }],
            outline: [],
            async close() {},
            async analyzePage() {
              const blocks: Block[] = [
                {
                  id: 'n-p0-0',
                  pageIndex: 0,
                  order: 0,
                  kind: 'paragraph',
                  bbox: [40, 60, 560, 140],
                  sourceText: 'First sentence here. Second sentence here.',
                  lines: [],
                  fontSize: 11,
                },
              ];
              return blocks;
            },
          };
        },
      };

      const harness = new DocumentHarness({
        projectsDir: dir,
        loader: fakeLoader,
        driverFactory: async () => new FakeModelDriver({ latencyMs: 5, charsPerSecond: 10_000 }),
      });
      harness.configure({ profile: null, concurrency: 2 });
      const events: EngineMessage[] = [];
      const client = { send: (msg: EngineMessage) => events.push(msg) };

      const openRes = await harness.dispatch(
        {
          protocolVersion: PROTOCOL_VERSION,
          requestId: 'req-open',
          command: { type: 'openDocument', name: 'edit.pdf', data: new Uint8Array([37, 80, 68, 70, 1, 2, 3, 4]) },
        },
        client,
      );
      expect(openRes.ok).toBe(true);
      const docId = openRes.value?.type === 'opened' ? openRes.value.doc.docId : '';
      expect(docId).toBeTruthy();

      await harness.dispatch(
        { protocolVersion: PROTOCOL_VERSION, requestId: 'req-sub', command: { type: 'subscribe', docId, afterSeq: 0 } },
        client,
      );

      // Wait for initial page 0 analysis to finish.
      for (let i = 0; i < 100; i++) {
        if (events.some((m) => m.kind === 'event' && m.envelope.event.type === 'documentAnalyzed')) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const firstBlock = harness.getSession(docId)?.snapshot().pageBlocks[0]?.[0];
      expect(firstBlock).toBeTruthy();
      const targetNodeId = firstBlock!.id;

      // Commit a full-block manual edit directly.
      const editRes = await harness.dispatch(
        {
          protocolVersion: PROTOCOL_VERSION,
          requestId: 'req-edit',
          command: { type: 'editTranslation', docId, nodeId: targetNodeId, text: '这是用户手工校对后的精准译文。' },
        },
        client,
      );
      expect(editRes.ok).toBe(true);

      const committedEvt = events.find(
        (m) => m.kind === 'event' && m.envelope.event.type === 'blockCommitted' && m.envelope.event.nodeId === targetNodeId,
      );
      expect(committedEvt).toBeTruthy();

      // Now edit segment 0 specifically and verify persistence in project.babel.
      const segEditRes = await harness.dispatch(
        {
          protocolVersion: PROTOCOL_VERSION,
          requestId: 'req-edit-seg',
          command: { type: 'editTranslation', docId, nodeId: targetNodeId, text: '最终校对版译文。', segmentIndex: 0 },
        },
        client,
      );
      expect(segEditRes.ok).toBe(true);

      await harness.close();

      // Reopen raw SQLite store and verify active revision & getActiveSegmentsByNode().
      const ps = ProjectStore.open(join(dir, `${docId}.babel`));
      try {
        const activeMap = ps.getActiveSegmentsByNode();
        const segs = activeMap.get(targetNodeId) ?? [];
        expect(segmentsText(segs)).toBe('最终校对版译文。');
      } finally {
        ps.close();
      }
    } finally {
      cleanup();
    }
  });

  it('builds safe Chinese & bilingual printable HTML with page filters, figures, glossary, and annotations', () => {
    const blocks: Block[] = [
      {
        id: 'b1',
        pageIndex: 0,
        order: 0,
        kind: 'heading',
        level: 1,
        bbox: [0, 0, 500, 30],
        sourceText: '1. Introduction <Overview>',
        lines: [],
        fontSize: 16,
      },
      {
        id: 'b2',
        pageIndex: 0,
        order: 1,
        kind: 'paragraph',
        bbox: [0, 40, 500, 100],
        sourceText: 'The Transformer relies entirely on self-attention.',
        lines: [],
        fontSize: 11,
      },
      {
        id: 'b3',
        pageIndex: 1,
        order: 0,
        kind: 'paragraph',
        bbox: [0, 40, 500, 100],
        sourceText: 'Untranslated second page.',
        lines: [],
        fontSize: 11,
      },
    ];
    const segs = new Map<string, Segment[]>([
      ['b1', [{ index: 0, sourceRange: [0, 26], inlines: [{ type: 'text', text: '1. 引言' }] }]],
      ['b2', [{ index: 0, sourceRange: [0, 48], inlines: [{ type: 'text', text: 'Transformer 完全依赖自注意力机制。' }] }]],
    ]);

    const pages = buildPrintablePagesFromBlocks({
      blocks,
      segmentsByNodeId: segs,
      onlyTranslated: true,
    });
    expect(pages).toHaveLength(1);
    expect(pages[0]?.pageIndex).toBe(0);

    const bilingualHtml = buildPrintableTranslationHtml({
      title: 'Attention Paper',
      fileName: 'attention.pdf',
      mode: 'bilingual',
      totalPages: 2,
      onlyTranslated: true,
      pages,
      glossary: [{ source: 'self-attention', target: '自注意力' }],
      annotations: [{ quote: 'self-attention', note: '核心创新点', pageIndex: 0 }],
    });
    expect(bilingualHtml).toContain('双语对照版');
    expect(bilingualHtml).toContain('1. Introduction &lt;Overview&gt;');
    expect(bilingualHtml).toContain('Transformer 完全依赖自注意力机制。');
    expect(bilingualHtml).toContain('核心创新点');
    expect(bilingualHtml).toContain('bi-row');

    const targetHtml = buildPrintableTranslationHtml({
      title: 'Attention Paper',
      fileName: 'attention.pdf',
      mode: 'target',
      totalPages: 2,
      onlyTranslated: true,
      pages,
    });
    expect(targetHtml).toContain('中文译文精排版');
    expect(targetHtml).not.toContain('class="bi-row"');
  });
});
