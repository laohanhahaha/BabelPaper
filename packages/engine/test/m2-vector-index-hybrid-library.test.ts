import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Block, type EngineMessage } from '@babelpaper/core';
import {
  DocumentHarness,
  ManagedLibrary,
  SearchIndex,
  ensureEmbeddingsIndexed,
  l2Normalize,
  type DocumentLoader,
  type EmbeddingProvider,
} from '../src/index';

function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'bp-m2-'));
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
      } catch {
        // Windows SQLite WAL handle lag.
      }
    },
  };
}

/** Deterministic semantic stub mapping concepts to orthogonal unit vectors (zero network). */
class MockSemanticEmbedding implements EmbeddingProvider {
  readonly id = 'mock:semantic';
  readonly model = 'mock-e5-small';

  private vectorFor(text: string): Float32Array {
    const t = text.toLowerCase();
    const v = [
      t.includes('attention') || t.includes('注意力') || t.includes('softmax') ? 1 : 0.05,
      t.includes('spi') || t.includes('clock') || t.includes('串行外设') || t.includes('polarity') ? 1 : 0.05,
      t.includes('revenue') || t.includes('财报') || t.includes('dividend') ? 1 : 0.05,
      0.1,
    ];
    return l2Normalize(v);
  }

  async embedQuery(query: string): Promise<Float32Array> {
    return this.vectorFor(query);
  }

  async embedPassages(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.vectorFor(t));
  }
}

describe('M2: full-doc vector indexing & cross-doc hybrid semantic library search', () => {
  it('runs background full-document vector indexing across all pages with status and clear support', async () => {
    const { dir, cleanup } = makeTempDir();
    try {
      const provider = new MockSemanticEmbedding();
      const loader: DocumentLoader = {
        async load() {
          const pages = Array.from({ length: 6 }, (_, i) => ({ index: i, width: 595, height: 842 }));
          return {
            title: 'Multi-page Manual',
            pages,
            async analyzePage(index: number) {
              const b: Block = {
                id: `b-${index}`,
                kind: 'paragraph',
                pageIndex: index,
                order: index,
                bbox: [40, 40, 500, 90],
                fontSize: 11,
                sourceText:
                  index === 4
                    ? 'SPI clock polarity and phase control registers.'
                    : `General architecture page ${index + 1} with attention details.`,
                lines: [],
              };
              return [b];
            },
            async close() {},
          };
        },
      };

      const harness = new DocumentHarness({
        projectsDir: join(dir, 'projects'),
        resolveSearchIndexPath: (docId) => join(dir, `${docId}-search.sqlite`),
        loader,
      });
      harness.configure({
        profile: null,
        concurrency: 1,
        embeddingProvider: provider,
      });

      const events: EngineMessage[] = [];
      const opened = await harness.dispatch(
        {
          protocolVersion: PROTOCOL_VERSION,
          requestId: 'open-1',
          command: { type: 'openDocument', name: 'manual.pdf', data: new Uint8Array([1, 2, 3, 4]) },
        },
        { send: (m) => events.push(m) },
      );
      expect(opened.ok).toBe(true);
      const docId = opened.value?.type === 'opened' ? opened.value.doc.docId : '';
      const session = harness.getSession(docId)!;

      const started = session.startFullVectorIndexing();
      expect(started.enabled).toBe(true);
      expect(started.model).toBe('mock-e5-small');

      for (let i = 0; i < 60 && session.getVectorIndexStatus().state === 'running'; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const done = session.getVectorIndexStatus();
      expect(done.state).toBe('done');
      expect(done.embeddedPages).toBe(6);
      expect(done.totalPages).toBe(6);

      const cleared = session.clearVectorIndex();
      expect(cleared.embeddedPages).toBe(0);
      expect(cleared.state).toBe('idle');

      await harness.close();
    } finally {
      cleanup();
    }
  });

  it('retrieves cross-language semantic matches across multiple managed library documents via RRF', async () => {
    const { dir, cleanup } = makeTempDir();
    try {
      const lib = ManagedLibrary.open(dir);
      const provider = new MockSemanticEmbedding();
      try {
        lib.store.upsertDocument({
          docId: 'doc-mcu',
          fileName: 'stm32.pdf',
          title: 'STM32 Reference Manual',
          pageCount: 2,
          sizeBytes: 1000,
        });
        lib.store.upsertDocument({
          docId: 'doc-ai',
          fileName: 'transformer.pdf',
          title: 'Attention Is All You Need',
          pageCount: 2,
          sizeBytes: 1000,
        });

        const idxMcu = SearchIndex.open(lib.searchIndexPath('doc-mcu'));
        idxMcu.indexPages([
          { pageIndex: 0, heading: 'Overview', text: 'General overview of peripheral bus.' },
          { pageIndex: 1, heading: 'SPI Register', text: 'SPI clock polarity controls idle clock level.' },
        ]);
        await ensureEmbeddingsIndexed(idxMcu, provider);
        idxMcu.close();

        const idxAi = SearchIndex.open(lib.searchIndexPath('doc-ai'));
        idxAi.indexPages([
          { pageIndex: 0, heading: 'Abstract', text: 'Scaled dot-product attention computes softmax weights.' },
        ]);
        await ensureEmbeddingsIndexed(idxAi, provider);
        idxAi.close();

        // Pure Chinese semantic query with zero lexical overlap against English pages!
        const res = await lib.searchLibraryHybrid('串行外设', { embeddingProvider: provider });
        expect(res.usedVector).toBe(true);
        expect(res.vectorDocs).toBe(2);
        expect(res.matches[0]?.docId).toBe('doc-mcu');
        expect(res.matches[0]?.pageIndex).toBe(1);
        expect(res.matches[0]?.matchedVia).toBe('vector');

        // Lexical + vector hybrid match.
        const hybridRes = await lib.searchLibraryHybrid('attention', { embeddingProvider: provider });
        expect(hybridRes.usedVector).toBe(true);
        expect(hybridRes.matches[0]?.docId).toBe('doc-ai');
        expect(hybridRes.matches[0]?.matchedVia).toBe('hybrid');
      } finally {
        lib.close();
      }
    } finally {
      cleanup();
    }
  });
});
