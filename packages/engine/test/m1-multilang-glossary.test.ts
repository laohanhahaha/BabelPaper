import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  normalizeTranslationConfig,
  segmentsText,
  type Block,
  type EngineMessage,
} from '@babelpaper/core';
import {
  AgentStore,
  DocumentHarness,
  buildSystemPrompt,
  exportGlossaryToCsv,
  exportGlossaryToJson,
  mergeGlossaries,
  parseGlossaryImport,
  type DocumentLoader,
  type ModelCall,
  type ModelDriver,
} from '../src/index';

function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'bp-m1-'));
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

describe('M1: multi-language translation & global glossary', () => {
  it('builds dynamic system prompts across languages, styles, and custom instructions', () => {
    const jpToEn = buildSystemPrompt({
      sourceLang: 'ja',
      targetLang: 'en',
      style: 'technical',
      customInstructions: 'Keep all pin names uppercase.',
    });
    expect(jpToEn).toContain('from Japanese into English (en)');
    expect(jpToEn).toContain('technical documentation style');
    expect(jpToEn).toContain('Keep all pin names uppercase.');
    expect(jpToEn).toContain('Never duplicate a figure/table label');

    const fallback = normalizeTranslationConfig({ sourceLang: 'invalid-lang', targetLang: 'bad' });
    expect(fallback.sourceLang).toBe('auto');
    expect(fallback.targetLang).toBe('zh-CN');
  });

  it('round-trips CSV/TSV/JSON glossaries and lets document entries override global entries', () => {
    const csv = 'source,target,domain,note\n"Attention","注意力机制","AI","Core"\n"DMA, Channel","DMA 通道","MCU",""\n';
    const parsedCsv = parseGlossaryImport(csv);
    expect(parsedCsv.format).toBe('csv');
    expect(parsedCsv.entries).toHaveLength(2);
    expect(parsedCsv.entries[1]?.source).toBe('DMA, Channel');

    const exportedCsv = exportGlossaryToCsv(
      parsedCsv.entries.map((e, i) => ({ id: `g-${i}`, ...e })),
    );
    expect(parseGlossaryImport(exportedCsv).entries).toHaveLength(2);

    const exportedJson = exportGlossaryToJson(
      parsedCsv.entries.map((e, i) => ({ id: `g-${i}`, ...e })),
    );
    const parsedJson = parseGlossaryImport(exportedJson);
    expect(parsedJson.format).toBe('json');
    expect(parsedJson.entries[0]?.domain).toBe('AI');

    const merged = mergeGlossaries(
      [{ id: 'd1', source: 'attention', target: '文档自定义注意力' }],
      [
        { id: 'g1', source: 'Attention', target: '全局注意力' },
        { id: 'g2', source: 'Transformer', target: '变换器' },
      ],
    );
    expect(merged.find((m) => m.source.toLowerCase() === 'attention')?.target).toBe('文档自定义注意力');
    expect(merged.find((m) => m.source === 'Transformer')?.target).toBe('变换器');
  });

  it('persists global glossary in AgentStore and injects merged terms + target language into DocumentHarness translation', async () => {
    const { dir, cleanup } = makeTempDir();
    try {
      const store = AgentStore.open(join(dir, 'library.sqlite'));
      store.bulkUpsertGlobalGlossary([
        { source: 'FlashAttention', target: '闪存注意力', domain: 'AI', targetLang: 'zh-CN' },
        { source: 'FlashAttention', target: 'FlashAttention-EN', domain: 'AI', targetLang: 'en' },
        { source: 'KV Cache', target: '键值缓存', domain: 'AI', targetLang: '' },
      ]);
      expect(store.listGlobalGlossary({ targetLang: 'zh-CN' }).map((e) => e.target)).toEqual(
        expect.arrayContaining(['闪存注意力', '键值缓存']),
      );
      expect(store.listGlobalGlossary({ targetLang: 'zh-CN' }).some((e) => e.target === 'FlashAttention-EN')).toBe(false);
      expect(store.listGlossaryDomains()).toEqual(['AI']);

      const calls: ModelCall[] = [];
      const captureDriver: ModelDriver = {
        provider: 'openai',
        model: 'test-model',
        async call(input) {
          calls.push(input);
          const m = /"sentenceId":"([^"]+)"/.exec(input.user);
          const sid = m?.[1] ?? 's0';
          const out = JSON.stringify({ kind: 'segment', sentenceId: sid, target: '⟦T1⟧ 加速了 ⟦T2⟧ 推理。' });
          input.onText?.(out);
          return { text: out, stopReason: 'stop', inputTokens: 10, outputTokens: 10, cacheReadTokens: 0 };
        },
      };

      const blocks: Block[] = [
        {
          id: 'blk-1',
          kind: 'paragraph',
          pageIndex: 0,
          order: 0,
          bbox: [40, 40, 500, 90],
          fontSize: 11,
          sourceText: 'FlashAttention accelerates KV Cache inference.',
          lines: [{ bbox: [40, 40, 500, 58], offset: 0, text: 'FlashAttention accelerates KV Cache inference.' }],
        },
      ];
      const loader: DocumentLoader = {
        async load() {
          return {
            title: 'FlashAttention Paper',
            pages: [{ index: 0, width: 595, height: 842 }],
            async analyzePage() {
              return blocks;
            },
            async close() {},
          };
        },
      };

      const harness = new DocumentHarness({
        projectsDir: join(dir, 'projects'),
        loader,
        driverFactory: async () => captureDriver,
        getGlobalGlossary: (targetLang) => store.listGlobalGlossaryForTarget(targetLang),
      });
      harness.configure({
        profile: { provider: 'openai', model: 'test-model', baseUrl: '', apiKey: 'test-key' },
        concurrency: 1,
        translationConfig: {
          sourceLang: 'en',
          targetLang: 'zh-CN',
          style: 'technical',
          customInstructions: 'Prefer concise hardware terminology.',
        },
      });

      const events: EngineMessage[] = [];
      const client = { send: (msg: EngineMessage) => events.push(msg) };
      const opened = await harness.dispatch(
        {
          protocolVersion: PROTOCOL_VERSION,
          requestId: 'c1',
          command: { type: 'openDocument', name: 'fa.pdf', data: new Uint8Array([1, 2, 3]) },
        },
        client,
      );
      expect(opened.ok).toBe(true);
      const docId = opened.value?.type === 'opened' ? opened.value.doc.docId : '';
      const session = harness.getSession(docId)!;

      // Wait for page analysis to settle and grab the persisted stable block ID.
      let targetNodeId = '';
      for (let i = 0; i < 60; i++) {
        const first = session.snapshot().pageBlocks[0]?.[0];
        if (first) {
          targetNodeId = first.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(targetNodeId).toBeTruthy();

      // Override one term locally while inheriting the other from global glossary.
      session.saveGlossaryEntry({ id: 'doc-term-1', source: 'FlashAttention', target: '文档版闪存注意力' });
      session.requestTranslation([targetNodeId], 'visible');

      for (let i = 0; i < 60 && !session.getTranslationText(targetNodeId); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(calls).toHaveLength(1);
      expect(calls[0]!.system).toContain('technical documentation style');
      expect(calls[0]!.system).toContain('Prefer concise hardware terminology.');
      const committed = session.snapshot().translations[targetNodeId];
      expect(committed).toBeDefined();
      const text = segmentsText(committed!.segments);
      expect(text).toContain('文档版闪存注意力');
      expect(text).toContain('键值缓存');

      await harness.close();
      store.close();
    } finally {
      cleanup();
    }
  });
});
