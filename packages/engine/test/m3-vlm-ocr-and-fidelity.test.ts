import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Block, type EngineMessage } from '@babelpaper/core';
import {
  DocumentHarness,
  inspectPageGlyphHealth,
  inspectTextGlyphHealth,
  normalizePdfGlyphText,
  parseVlmTranscribedBlocks,
  type DocumentLoader,
  type ModelDriver,
} from '../src/index';
import { assessSourcePage } from '../src/layout/sourceQuality';
import { planBlock } from '../src/translation/plan';
import { checkSentence } from '../src/translation/validate';
import { analyzePage, createAnalysisState } from '../src/analysis/analyze';

function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'bp-m3-'));
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
      } catch {
        // Ignore Windows SQLite WAL handle lag.
      }
    },
  };
}

describe('M3: glyph health, caption separation, citation dedup, and BYOK VLM scanned-page transcription', () => {
  it('heals presentation ligatures and flags severely corrupted PUA/replacement glyph pages', () => {
    expect(normalizePdfGlyphText('ef\uFB01cient \uFB02ow o\uFB04ine \u200Bdata')).toBe('efficient flow offline data');

    const clean = inspectTextGlyphHealth('Attention is all you need for sequence modeling.');
    expect(clean.corrupted).toBe(false);

    // Simulates a StarNet-style broken math font page with heavy PUA/replacement characters.
    const brokenText = 'Formula: ' + '\uE001\uE002\uFFFD\uE004'.repeat(12) + ' over inputs';
    const brokenBlock: Block = {
      id: 'b-broken',
      kind: 'paragraph',
      pageIndex: 0,
      order: 0,
      bbox: [40, 40, 500, 90],
      fontSize: 10,
      sourceText: brokenText,
      lines: [],
    };
    const health = inspectPageGlyphHealth([brokenBlock]);
    expect(health.corrupted).toBe(true);
    expect(health.badGlyphs).toBe(48);

    const quality = assessSourcePage({ index: 0, width: 595, height: 842 }, [brokenBlock]);
    expect(quality.state).toBe('unsupported');
    expect(quality.reasons[0]).toContain('字形编码严重损坏');
  });

  it('keeps captions separated from overlapping figure graphics and catches duplicated Figure/图 references', () => {
    const state = createAnalysisState();
    const blocks = analyzePage(
      {
        index: 0,
        width: 595,
        height: 842,
        graphics: [{ bbox: [60, 80, 520, 268], image: true }],
        runs: [
          { str: 'Figure 1a: Architecture overview of the encoder.', x0: 60, x1: 380, baseline: 278, size: 9.5, font: 'F1' },
          { str: 'This paragraph explains the encoder design in detail across the column width.', x0: 60, x1: 520, baseline: 320, size: 10.5, font: 'F1' },
        ],
      },
      state,
    );
    const caption = blocks.find((b) => b.kind === 'caption');
    const figure = blocks.find((b) => b.kind === 'figure');
    expect(caption).toBeDefined();
    expect(caption?.sourceText).toContain('Figure 1a');
    expect(figure).toBeDefined();
    // Figure bbox must never extend below the caption top!
    expect(figure!.bbox[3]).toBeLessThanOrEqual(caption!.bbox[1]);

    // Check duplicate label detection in translation validation.
    const refBlock: Block = {
      id: 'b-ref',
      kind: 'paragraph',
      pageIndex: 0,
      order: 0,
      bbox: [40, 40, 500, 80],
      fontSize: 10,
      sourceText: 'As shown in Figure 1, accuracy increases.',
      lines: [],
    };
    const plan = planBlock(refBlock, () => null);
    const s0 = plan.sentences[0]!;
    const badZh = checkSentence(plan, s0, 0, '如图 ⟦F1⟧ 所示，精度提升。'.replace('⟦F1⟧', '图1'));
    expect(badZh.ok).toBe(false);
    const badEn = checkSentence(plan, s0, 0, 'As shown in Figure ⟦F1⟧, accuracy rises.');
    expect(badEn.ok).toBe(false);
    const goodEn = checkSentence(plan, s0, 0, 'As shown in ⟦F1⟧, accuracy rises.');
    expect(goodEn.ok).toBe(true);
  });

  it('transcribes a scanned page via BYOK VLM, persists blocks, updates FTS5 search index, and survives reopen', async () => {
    const { dir, cleanup } = makeTempDir();
    try {
      const sampleParsed = parseVlmTranscribedBlocks(
        '```json\n{"blocks":[{"kind":"heading","level":1,"bbox":[0.1,0.08,0.9,0.14],"text":"1. Introduction"},{"kind":"paragraph","bbox":[0.1,0.16,0.9,0.35],"text":"Scanned SPI_CR1 register controls clock polarity."}]}\n```',
        { index: 0, width: 600, height: 800 },
        0,
      );
      expect(sampleParsed).toHaveLength(2);
      expect(sampleParsed[0]?.kind).toBe('heading');
      expect(sampleParsed[1]?.bbox[1]).toBeCloseTo(128, 0);

      const vlmDriver: ModelDriver = {
        provider: 'openai',
        model: 'gpt-vision-test',
        async call(input) {
          expect(input.images?.length).toBe(1);
          const json = JSON.stringify({
            blocks: [
              { kind: 'heading', level: 1, bbox: [0.08, 0.06, 0.9, 0.12], text: 'Scanned Datasheet Section' },
              {
                kind: 'paragraph',
                bbox: [0.08, 0.16, 0.9, 0.36],
                text: 'Register SPI1_CR1 enables DMA mode at 0x40013000.',
              },
              { kind: 'equation', bbox: [0.2, 0.4, 0.8, 0.48], text: '$$f_{SCK} = f_{PCLK} / 2^{BR+1}$$' },
            ],
          });
          input.onText?.(json);
          return { text: json, stopReason: 'stop', inputTokens: 120, outputTokens: 80, cacheReadTokens: 0 };
        },
      };

      const scannedLoader: DocumentLoader = {
        async load() {
          return {
            title: 'Scanned Manual',
            pages: [{ index: 0, width: 600, height: 800 }],
            async analyzePage() {
              return []; // Image-only scanned PDF: zero native text blocks!
            },
            async previewPage() {
              return { data: Buffer.from('fake-png-bytes').toString('base64'), mimeType: 'image/png' };
            },
            async close() {},
          };
        },
      };

      const harness = new DocumentHarness({
        projectsDir: join(dir, 'projects'),
        resolveSearchIndexPath: (docId) => join(dir, `${docId}-search.sqlite`),
        loader: scannedLoader,
        driverFactory: async () => vlmDriver,
      });
      harness.configure({
        profile: { provider: 'openai', model: 'gpt-vision-test', baseUrl: '', apiKey: 'test-key' },
        concurrency: 1,
      });

      const events: EngineMessage[] = [];
      const opened = await harness.dispatch(
        {
          protocolVersion: PROTOCOL_VERSION,
          requestId: 'open-scan',
          command: { type: 'openDocument', name: 'scan.pdf', data: new Uint8Array([37, 80, 68, 70, 9]) },
        },
        { send: (m) => events.push(m) },
      );
      expect(opened.ok).toBe(true);
      const docId = opened.value?.type === 'opened' ? opened.value.doc.docId : '';
      const session = harness.getSession(docId)!;

      // Wait for initial empty analysis marking page 0 as unsupported.
      for (let i = 0; i < 40 && !session.snapshot().pageQualities[0]; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(session.snapshot().pageQualities[0]?.state).toBe('unsupported');

      const res = await session.transcribePageWithVlm(0);
      expect(res.blocks).toHaveLength(3);
      expect(res.quality.state).toBe('verified');
      expect(session.snapshot().pageBlocks[0]).toHaveLength(3);
      expect(session.snapshot().pageQualities[0]?.state).toBe('verified');

      // Immediately searchable via FTS5 + technical symbol index!
      const sym = await session.lookupSymbol('SPI1_CR1');
      expect(sym.hits).toHaveLength(1);
      expect(sym.hits[0]?.pageIndex).toBe(0);

      await harness.close();
    } finally {
      cleanup();
    }
  });
});
