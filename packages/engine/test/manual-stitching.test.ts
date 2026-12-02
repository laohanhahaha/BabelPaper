import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Block, type CommandResult } from '@babelpaper/core';
import {
  DocumentHarness,
  type DocumentLoader,
  type ModelCall,
  type ModelCallResult,
  type ModelDriver,
} from '../src';
import { analyzePage, createAnalysisState } from '../src/analysis/analyze';

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bp-manual-stitch-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Cross-page Halo Stitching, Out-of-Order Neighbor Fix, & Page-Autonomous Layout in DocumentSession', () => {
  it('stitches ±1 boundary paragraphs on jump-to-page, passes committed leading Chinese to continuation, and runs per-page AI layout on >40p manuals', async () => {
    const dir = makeTmp();
    const promptsByBlockFirstWord = new Map<string, string>();
    const layoutPlannedPages: Array<{ pageIndex: number; mode: string }> = [];

    const loader: DocumentLoader = {
      async load() {
        const pages = Array.from({ length: 120 }, (_, index) => ({ index, width: 595, height: 842 }));
        return {
          title: 'BP32 Manual (120p Lazy)',
          pages,
          nativeOutline: [
            { title: '1. Overview', level: 1, pageIndex: 0 },
            { title: '12. SPI Interface', level: 1, pageIndex: 56 },
          ],
          async extractPageText(pageIndex) {
            return `Page ${pageIndex + 1} raw text`;
          },
          async analyzePage(pageIndex) {
            const mk = (id: string, order: number, sourceText: string, kind: Block['kind'] = 'paragraph'): Block => ({
              id,
              kind,
              pageIndex,
              order,
              bbox: [50, 80 + order * 60, 540, 125 + order * 60],
              fontSize: 10,
              sourceText,
              lines: [{ bbox: [50, 80 + order * 60, 540, 125 + order * 60], offset: 0, text: sourceText }],
            });

            if (pageIndex === 5) {
              // Page 6 (analyzed eagerly during initial 6-page boot window) — MUST NEVER leak into Page 58's prompt!
              return [mk('p5-b0', 50, 'POISON_PAGE_SIX_TEXT unrelated boot chapter.')];
            }
            if (pageIndex === 56) {
              // Page 57: unrelated first para + trailing split sentence continuing onto Page 58
              return [
                mk('p56-unrelated', 0, 'Unrelated paragraph on page 57 that ends cleanly.'),
                mk('p56-lead', 1, 'When the master clock prescaler is updated, the SPI peripheral'),
              ];
            }
            if (pageIndex === 57) {
              // Page 58 (the single page requested by user!): starts with continuation of Page 57, ends mid-sentence onto Page 59!
              return [
                mk('p57-head-cont', 0, 'resynchronizes the shift register on the next frame boundary.'),
                mk('p57-tail-lead', 1, 'Furthermore, DMA circular mode remains active unless'),
              ];
            }
            if (pageIndex === 58) {
              // Page 59: starts with continuation of Page 58 + another unrelated paragraph
              return [
                mk('p58-head-cont', 0, 'software clears the DMAEN control bit explicitly.'),
                mk('p58-unrelated', 1, 'Another standalone paragraph on page 59.'),
              ];
            }
            return [mk(`p${pageIndex}-b0`, 0, `Standalone paragraph on page ${pageIndex + 1}.`)];
          },
          async close() {},
        };
      },
    };

    const driver: ModelDriver = {
      provider: 'test',
      model: 'stitch-model',
      async call(req: ModelCall): Promise<ModelCallResult> {
        const usage = {
          input: 80,
          output: 30,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 110,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        if (req.user.startsWith('{"task":"targetLayout"')) {
          const parsed = JSON.parse(req.user) as { mode: string; blocks: Array<{ nodeId: string }> };
          layoutPlannedPages.push({ pageIndex: 57, mode: parsed.mode });
          const out = JSON.stringify({
            rules: parsed.blocks.map((b) => ({ nodeId: b.nodeId, preferredFontScale: 1, lineHeight: 1.5, gapBefore: 4 })),
          });
          req.onText(out);
          return { stopReason: 'stop', inputTokens: 80, outputTokens: 30, cacheReadTokens: 0 };
        }

        const body = /<sentences>\n([\s\S]*?)\n<\/sentences>/.exec(req.user)?.[1] ?? '';
        const lines = body
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { sentenceId: string; source: string });

        for (const s of lines) {
          const tag = s.source.split(/\s+/)[0]!;
          promptsByBlockFirstWord.set(tag, req.user);
        }

        const out = lines
          .map((s) => {
            let zh = `译：${s.source}`;
            if (s.source.startsWith('When')) zh = '当主时钟分频器更新时，SPI外设会';
            if (s.source.startsWith('resynchronizes')) zh = '在下一个帧边界重新同步移位寄存器。';
            if (s.source.startsWith('Furthermore,')) zh = '此外，除非';
            if (s.source.startsWith('software')) zh = '软件显式清零DMAEN控制位，否则DMA循环模式保持激活。';
            return JSON.stringify({ kind: 'segment', sentenceId: s.sentenceId, target: zh });
          })
          .join('\n');
        req.onText(out);
        return { stopReason: 'stop', inputTokens: 80, outputTokens: 30, cacheReadTokens: 0, assistant: undefined };
      },
    };

    const harness = new DocumentHarness({
      projectsDir: dir,
      loader,
      driverFactory: async () => driver,
    });
    harness.configure({
      profile: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: '', apiKey: 'k' },
      concurrency: 3, // Even at concurrency=3, continuation waits for its inflight leading half!
      layoutEnabled: true,
    });

    const opened = (await harness.dispatch(
      {
        protocolVersion: PROTOCOL_VERSION,
        requestId: 'open-manual',
        command: { type: 'openDocument', name: 'bp32.pdf', data: new Uint8Array([1, 2, 3]) },
      },
      { send() {} },
    )) as CommandResult;
    expect(opened.ok).toBe(true);
    const docId = opened.ok && opened.value?.type === 'opened' ? opened.value.doc.docId : '';
    const session = harness.getSession(docId)!;

    try {
      // Wait for initial 6-page eager window (which analyzes Page 6 with POISON_PAGE_SIX_TEXT)
      await new Promise((r) => setTimeout(r, 60));

      // User jumps straight to Page 58 (0-based 57) and clicks "Translate Page 58"!
      const res = await session.translatePages([57]);
      // Queued: p56-lead (1) + p57-head-cont (1) + p57-tail-lead (1) + p58-head-cont (1) = 4 blocks!
      // Unrelated paragraphs p56-unrelated and p58-unrelated are NOT translated!
      expect(res.queued).toBe(4);

      const p56Blocks = session.getPageBlocks(56)!;
      const p57Blocks = session.getPageBlocks(57)!;
      const p58Blocks = session.getPageBlocks(58)!;
      const p56UnrelatedId = p56Blocks[0]!.id;
      const p56LeadId = p56Blocks[1]!.id;
      const p57HeadContId = p57Blocks[0]!.id;
      const p57TailLeadId = p57Blocks[1]!.id;
      const p58HeadContId = p58Blocks[0]!.id;
      const p58UnrelatedId = p58Blocks[1]!.id;

      // Wait for all 4 blocks + per-page layout planning to settle
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (
          session.getTranslationText(p56LeadId) &&
          session.getTranslationText(p57HeadContId) &&
          session.getTranslationText(p57TailLeadId) &&
          session.getTranslationText(p58HeadContId) &&
          layoutPlannedPages.some((p) => p.pageIndex === 57 && p.mode === 'reading')
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(session.getTranslationText(p56UnrelatedId)).toBeNull();
      expect(session.getTranslationText(p58UnrelatedId)).toBeNull();

      // 1. Out-of-order bug is GONE: Page 6's text NEVER leaked into Page 58's prompt!
      const contPrompt = promptsByBlockFirstWord.get('resynchronizes') ?? '';
      expect(contPrompt).not.toContain('POISON_PAGE_SIX_TEXT');
      expect(contPrompt).toContain(
        'When the master clock prescaler is updated, the SPI peripheral resynchronizes the shift register',
      );

      // 2. Even under concurrency=3, p57-head-cont waited for p56-lead and received its EXACT committed Chinese prefix!
      expect(contPrompt).toContain('当主时钟分频器更新时，SPI外设会');

      // 3. Stitched Chinese across Page 57->58 and Page 58->59 reads seamlessly when concatenated in Manual View!
      const stitched57to58 = `${session.getTranslationText(p56LeadId)}${session.getTranslationText(p57HeadContId)}`;
      expect(stitched57to58).toBe('当主时钟分频器更新时，SPI外设会在下一个帧边界重新同步移位寄存器。');

      // 4. Page-autonomous AI layout unlocked on >40p manual without waiting for pages 1..56 or 60..120!
      const persistedLayouts = session.snapshot().targetLayouts;
      expect(persistedLayouts.some((p) => p.pageIndex === 57 && p.mode === 'reading')).toBe(true);
      expect(persistedLayouts.some((p) => p.pageIndex === 57 && p.mode === 'faithful')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('prevents jumping to References and jumping back to an earlier body page from misclassifying body text as reference', () => {
    const state = createAnalysisState();
    // Simulate user jumping to page 14 ("References") first
    const refBlocks = analyzePage(
      {
        index: 14,
        width: 595,
        height: 842,
        graphics: [],
        runs: [
          { str: 'References', x0: 60, x1: 160, baseline: 80, size: 14, font: 'Bold' },
          { str: '[1] Vaswani et al., Attention Is All You Need, 2017.', x0: 60, x1: 420, baseline: 110, size: 10, font: 'Roman' },
        ],
      },
      state,
    );
    expect(refBlocks.find((b) => b.sourceText.startsWith('[1]'))?.kind).toBe('reference');

    // Now user jumps BACK to page 5 (body page without a numbered section heading on that page)
    const bodyBlocks = analyzePage(
      {
        index: 5,
        width: 595,
        height: 842,
        graphics: [],
        runs: [
          {
            str: 'Multi-head attention allows the model to jointly attend to information from different subspaces.',
            x0: 60,
            x1: 520,
            baseline: 100,
            size: 10,
            font: 'Roman',
          },
        ],
      },
      state,
    );
    expect(bodyBlocks[0]?.kind).toBe('paragraph');
  });
});
