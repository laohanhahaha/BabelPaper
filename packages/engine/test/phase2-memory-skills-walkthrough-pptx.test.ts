import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Block, type EngineMessage } from '@babelpaper/core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import {
  DocumentAgent,
  DocumentHarness,
  ManagedLibrary,
  MemoryRepository,
  SkillRegistry,
  extractPptxSlides,
  generatePptxBuffer,
  parsePresentationArtifact,
  parseWalkthroughArtifact,
  readZipEntries,
  sniffImageDimensions,
  type AgentEvent,
  type DocumentLoader,
  type ModelCall,
  type ModelCallResult,
  type ModelDriver,
  type PresentationSpec,
} from '../src';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Minimal valid 4x2 PNG (2:1 aspect ratio) for deterministic figure-crop & OOXML aspect-ratio checks. */
function makeSolidPng(width: number, height: number): Uint8Array {
  // Build valid PNG with IHDR + empty uncompressed IDAT (deflate store) + IEND using CRC32-free minimal helper via canvas?
  // Even simpler: use `@napi-rs/canvas` which is already a core dependency of `@babelpaper/engine`!
  // We keep a sync helper using a tiny prebuilt valid PNG or dynamic canvas inside async tests.
  // Prebuilt 1x1 PNG patched? No, use a tiny valid 2x1 PNG or `@napi-rs/canvas` in async helper below.
  void width;
  void height;
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x7d, 0xd4, 0x9c, 0x3b,
    0x00, 0x00, 0x00, 0x0e, 0x49, 0x44, 0x41, 0x54,
    0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xc0, 0xc0, 0x00, 0x00, 0x06, 0x03, 0x01, 0x01,
    0x9b, 0x7f, 0x9b, 0xb1,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82,
  ]);
}

function makeFakeAssistant(text: string, toolCalls: ToolCall[] = []): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-responses',
    provider: 'openai',
    model: 'fake-phase2',
    timestamp: Date.now(),
    stopReason: toolCalls.length > 0 ? 'toolUse' : 'stop',
    content: [
      ...(text ? [{ type: 'text' as const, text }] : []),
      ...toolCalls,
    ],
    usage: {
      input: 1200,
      output: 180,
      cacheRead: 800,
      cacheWrite: 0,
      totalTokens: 1380,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

class ScriptedDriver implements ModelDriver {
  readonly provider = 'openai';
  readonly model = 'fake-phase2';
  readonly calls: ModelCall[] = [];
  private cursor = 0;

  constructor(private readonly script: Array<(call: ModelCall) => AssistantMessage>) {}

  async call(input: ModelCall): Promise<ModelCallResult> {
    this.calls.push({ ...input, messages: input.messages ? [...input.messages] : undefined });
    const fn = this.script[this.cursor++] ?? (() => makeFakeAssistant('完成。'));
    const assistant = fn(input);
    const text = assistant.content
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('');
    if (text) input.onText?.(text);
    return {
      stopReason: 'stop',
      inputTokens: assistant.usage.input,
      outputTokens: assistant.usage.output,
      cacheReadTokens: assistant.usage.cacheRead,
      assistant,
    };
  }
}

function makeSyntheticLoader(): DocumentLoader {
  const samplePngB64 = Buffer.from(makeSolidPng(2, 1)).toString('base64');
  return {
    async load(_data, fileName) {
      const pageTexts = [
        '1 Introduction\nTransformer replaces recurrence with Scaled Dot-Product Attention.\nFigure 1: Model Architecture.',
        '2 Method\nMulti-Head Attention computes Attention(Q, K, V) = softmax(QK^T / sqrt(d_k)) V.\nTable 1: BLEU scores on WMT 2014.',
        '3 Experiments\nOur big model achieves 28.4 BLEU on EN-DE and 41.8 BLEU on EN-FR.\nConclusion and future work.',
      ];
      return {
        title: fileName.replace(/\.pdf$/i, ''),
        pages: pageTexts.map((_, index) => ({ index, width: 612, height: 792 })),
        nativeOutline: [
          { title: '1 Introduction', level: 1, pageIndex: 0 },
          { title: '2 Method', level: 1, pageIndex: 1 },
          { title: '3 Experiments', level: 1, pageIndex: 2 },
        ],
        async analyzePage(pageIndex) {
          const text = pageTexts[pageIndex] ?? '';
          const block: Block = {
            id: `p${pageIndex}-b0`,
            kind: 'paragraph',
            pageIndex,
            order: pageIndex * 10,
            bbox: [72, 72, 540, 220],
            fontSize: 11,
            sourceText: text,
            lines: [{ bbox: [72, 72, 540, 220], text, offset: 0 }],
          };
          return [block];
        },
        async extractPageText(pageIndex) {
          return pageTexts[pageIndex] ?? '';
        },
        async previewPage() {
          return { data: samplePngB64, mimeType: 'image/png' };
        },
        async close() {},
      };
    },
  };
}

describe('Phase 2: 3-Layer Memory, Progressive Disclosure Skills, Walkthrough & PPTX', () => {
  it('manages 3-layer SQLite+FTS5 memories with keyed upsert, CJK/EN hybrid recall, and doc purge', () => {
    const repo = MemoryRepository.open(':memory:');
    try {
      // Layer 1: Profile keyed upsert overwrites cleanly instead of duplicating
      const p1 = repo.upsert({
        layer: 'profile',
        memKey: 'explanation_style',
        content: '讲解论文先给核心动机，再拆公式。',
        tags: ['风格', '公式'],
        pinned: true,
        source: 'user',
      });
      const p2 = repo.upsert({
        layer: 'profile',
        memKey: 'explanation_style',
        content: '先给直觉流程图，再拆解核心数学公式，保留英文缩写。',
        tags: ['风格', '直觉'],
        pinned: true,
        source: 'user',
      });
      expect(p2.id).toBe(p1.id);
      expect(repo.list({ layer: 'profile' })).toHaveLength(1);

      // Layer 2: Cross-document episodic memories
      repo.upsert({
        layer: 'episodic',
        docId: 'doc-other',
        content: '之前研读过 FlashAttention，重点关注 SRAM IO-awareness 与 tiling 优化。',
        tags: ['FlashAttention', 'Attention'],
      });

      // Layer 3: Current document working memory
      repo.upsert({
        layer: 'document',
        docId: 'doc-transformer',
        content: '本文核心缩放因子为 1/sqrt(d_k)，避免内积过大导致 softmax 梯度饱和。',
        citations: [1],
        tags: ['Attention', 'softmax'],
        pinned: true,
      });
      repo.upsert({
        layer: 'document',
        docId: 'doc-other',
        content: '另一篇论文的私有笔记，不应泄漏到 doc-transformer。',
        tags: ['Attention'],
      });

      // Hybrid recall on Chinese + English query
      const hits = repo.recall('Attention 缩放因子 softmax', {
        docId: 'doc-transformer',
        touchAccess: true,
      });
      expect(hits.length).toBeGreaterThanOrEqual(2);
      expect(hits[0]!.docId).toBe('doc-transformer');
      expect(hits[0]!.accessCount).toBe(1);

      // Turn memory context combines all 3 layers compactly without leaking other doc working memory
      const ctx = repo.buildTurnMemoryContext('doc-transformer', '分析 Attention 和 softmax');
      expect(ctx.counts.profile).toBe(1);
      expect(ctx.counts.document).toBe(1);
      expect(ctx.counts.episodic).toBe(1);
      expect(ctx.text).toContain('直觉流程图');
      expect(ctx.text).toContain('1/sqrt(d_k)');
      expect(ctx.text).toContain('FlashAttention');
      expect(ctx.text).not.toContain('不应泄漏');

      // Behavior stats tracking
      repo.recordBehaviorEvent('skill:guided-walkthrough', '交互式流程导读');
      repo.recordBehaviorEvent('skill:guided-walkthrough', '交互式流程导读');
      const stats = repo.listBehaviorStats();
      expect(stats[0]!.metricKey).toBe('skill:guided-walkthrough');
      expect(stats[0]!.count).toBe(2);

      // Purging a document cleans up ONLY that document's rows
      repo.purgeDocument('doc-transformer');
      expect(repo.list({ layer: 'document', docId: 'doc-transformer' })).toHaveLength(0);
      expect(repo.list({ layer: 'profile' })).toHaveLength(1);
    } finally {
      repo.close();
    }
  });

  it('supports Progressive Disclosure Skills: compact Tier 0 index, slash detection, and custom SKILL.md CRUD', () => {
    const dir = makeTempDir('bp-skills-');
    const lib = ManagedLibrary.open(dir);
    try {
      const registry = new SkillRegistry({ skillsDir: lib.skillsDir(), store: lib.store });
      const builtIns = registry.listDefinitions();
      expect(builtIns.length).toBe(6);

      // Tier 0 catalog must stay compact and NOT inline full SOP instructions
      const tier0 = registry.buildTier0PromptCatalog();
      expect(tier0).toContain('guided-walkthrough');
      expect(tier0).toContain('/ppt');
      expect(tier0.length).toBeLessThan(2000);
      expect(tier0).not.toContain('# 技能 SOP：');

      // Explicit slash trigger detection
      const detected = registry.detectExplicitSlashSkill('/walkthrough 帮我快速过一遍方法部分');
      expect(detected?.skill.id).toBe('guided-walkthrough');
      expect(detected?.cleanedPrompt).toBe('帮我快速过一遍方法部分');

      // Custom skill creation persists real Markdown file on disk
      const saved = registry.saveCustomSkill({
        name: '实验复现清单',
        slashCommand: '/repro',
        category: 'research',
        description: '提取数据集、超参数与开源复现依赖清单。',
        instructions: '# SOP\n1. 读取实验设置页\n2. 列出 GPU 与超参数表',
      });
      expect(saved.builtIn).toBe(false);
      expect(saved.slashCommand).toBe('/repro');
      expect(existsSync(join(lib.skillsDir(), `${saved.id}.md`))).toBe(true);

      // Toggle disable removes from Tier 0 catalog and slash detection
      registry.setSkillEnabled(saved.id, false);
      expect(registry.buildTier0PromptCatalog()).not.toContain('/repro');
      expect(registry.detectExplicitSlashSkill('/repro 检查本文')).toBeNull();

      // Re-enable & delete custom skill
      registry.setSkillEnabled(saved.id, true);
      expect(registry.detectExplicitSlashSkill('/repro 检查本文')?.skill.id).toBe(saved.id);
      expect(registry.deleteCustomSkill(saved.id)).toBe(true);
      expect(existsSync(join(lib.skillsDir(), `${saved.id}.md`))).toBe(false);
    } finally {
      lib.close();
    }
  });

  it('generates standards-compliant 16:9 OOXML .pptx with aspect-ratio-safe PNG figure embedding and speaker notes', () => {
    const png = makeSolidPng(2, 1);
    expect(sniffImageDimensions(png)).toEqual({ width: 2, height: 1 });

    const spec: PresentationSpec = {
      version: 1,
      docId: 'doc-1',
      docTitle: 'Attention Is All You Need',
      title: 'Transformer 核心机制汇报',
      subtitle: '纯自注意力序列建模范式',
      theme: 'academic',
      embeddedFigureCount: 1,
      createdAt: '2026-12-02T00:00:00.000Z',
      slides: [
        {
          index: 1,
          layout: 'title',
          title: 'Transformer 核心机制汇报',
          subtitle: '彻底抛弃 RNN 与 CNN 的并行序列建模',
          bullets: [],
          citations: [],
          speakerNotes: '大家好，今天分享经典的 Transformer 论文。',
        },
        {
          index: 2,
          layout: 'figure_split',
          section: '核心架构',
          title: 'Encoder-Decoder 与自注意力模块',
          callout: 'Scaled Dot-Product Attention 支持完全并行矩阵运算',
          bullets: ['使用 1/sqrt(d_k) 防止梯度消失', '8 头多头注意力捕捉不同子空间特征'],
          citations: [0, 1],
          figureCrop: { pageIndex: 0, region: [0.1, 0.1, 0.9, 0.55], caption: 'Figure 1: Transformer 架构图' },
          speakerNotes: '请看右侧原论文 Figure 1，左侧是编码器，右侧是解码器。',
        },
        {
          index: 3,
          layout: 'summary',
          section: '核心结论',
          title: '主要实验成果与启发',
          bullets: ['WMT14 EN-DE 达到 28.4 BLEU', '训练耗时大幅缩减'],
          citations: [2],
          speakerNotes: '感谢聆听，欢迎提问。',
        },
      ],
    };

    const images = new Map([[2, { bytes: png, mimeType: 'image/png' as const, caption: 'Figure 1: Transformer 架构图' }]]);
    const pptx = generatePptxBuffer(spec, images);

    // Round-trip inspect with our own ZIP & PPTX parser!
    const entries = readZipEntries(pptx);
    expect(entries.has('[Content_Types].xml')).toBe(true);
    expect(entries.has('ppt/presentation.xml')).toBe(true);
    expect(entries.has('ppt/notesMasters/notesMaster1.xml')).toBe(true);
    expect(entries.has('ppt/slides/slide1.xml')).toBe(true);
    expect(entries.has('ppt/slides/slide2.xml')).toBe(true);
    expect(entries.has('ppt/slides/slide3.xml')).toBe(true);
    expect(entries.has('ppt/notesSlides/notesSlide2.xml')).toBe(true);
    expect(entries.has('ppt/media/image1.png')).toBe(true);

    // Embedded PNG bytes match verbatim
    const embeddedPng = entries.get('ppt/media/image1.png')!;
    expect(embeddedPng[0]).toBe(0x89);
    expect(embeddedPng[1]).toBe(0x50);
    expect(embeddedPng.byteLength).toBe(png.byteLength);

    // Verify picture geometry preserves 2:1 aspect ratio inside slide2.xml
    const slide2Xml = new TextDecoder().decode(entries.get('ppt/slides/slide2.xml')!);
    const picExt = /<p:pic>[\s\S]*?<a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(slide2Xml);
    expect(picExt).not.toBeNull();
    const ratio = Number(picExt![1]) / Number(picExt![2]);
    expect(ratio).toBeGreaterThan(1.95);
    expect(ratio).toBeLessThan(2.05);

    // Verify extractPptxSlides reads back our slides & embedded figure cleanly
    const parsedDeck = extractPptxSlides(pptx);
    expect(parsedDeck.slides).toHaveLength(3);
    expect(parsedDeck.embeddedImages).toContain('image1.png');
    expect(parsedDeck.slides[0]!.text).toContain('Transformer 核心机制汇报');
    expect(parsedDeck.slides[1]!.text).toContain('Scaled Dot-Product Attention');
    expect(parsedDeck.slides[2]!.text).toContain('28.4 BLEU');
  });

  it('runs end-to-end Agent tools (save_memory, load_skill, create_walkthrough, create_presentation) while keeping Prompt Cache prefix pinned', async () => {
    const dir = makeTempDir('bp-agent-p2-');
    const lib = ManagedLibrary.open(dir);
    const loader = makeSyntheticLoader();

    const driver = new ScriptedDriver([
      // Turn 1 Step 1: Agent calls save_memory + load_skill + create_walkthrough
      () =>
        makeFakeAssistant('', [
          {
            type: 'toolCall',
            id: 'tc-mem',
            name: 'save_memory',
            arguments: {
              layer: 'profile',
              memKey: 'audience',
              content: '用户偏好 5 分钟以内的直觉式论文导读并附原图。',
              pinned: true,
            },
          },
          {
            type: 'toolCall',
            id: 'tc-skill',
            name: 'load_skill',
            arguments: { skillId: 'guided-walkthrough' },
          },
          {
            type: 'toolCall',
            id: 'tc-wt',
            name: 'create_walkthrough',
            arguments: {
              title: 'Transformer 3 分钟速览导读',
              subtitle: '纯自注意力替代循环网络的核心机制',
              estimatedMinutes: 3,
              steps: [
                {
                  title: '背景与动机',
                  badge: '问题痛点',
                  summary: 'RNN 顺序依赖导致训练难以并行。',
                  explanation: '传统序列模型需要按时间步逐步计算，难以充分利用 GPU 并行算力 [p.1]。',
                  keyPoints: ['摒弃循环与卷积', '采用 Scaled Dot-Product Attention'],
                  page: 1,
                  figureCrop: { page: 1, region: [0.1, 0.1, 0.9, 0.5], caption: 'Figure 1 架构图' },
                  question: '为什么自注意力更容易并行化？',
                  answer: '所有 token 间的相关性可通过一次矩阵乘法同时计算。',
                },
                {
                  title: '关键实验结论',
                  badge: '实验验证',
                  summary: 'WMT14 英德翻译达到 28.4 BLEU。',
                  explanation: '大版本模型在 EN-DE 达到 28.4 BLEU，EN-FR 达到 41.8 BLEU [p.3]。',
                  keyPoints: ['28.4 BLEU (EN-DE)', '41.8 BLEU (EN-FR)'],
                  page: 3,
                },
              ],
            },
          },
        ]),
      // Turn 1 Step 2: Final reply
      () => makeFakeAssistant('已为你生成交互式导读并记住你的阅读偏好 [p.1][p.3]。'),
      // Turn 2 Step 1: User asks for PPT; verify saved memory was recalled AND system prefix stayed byte-identical!
      () =>
        makeFakeAssistant('', [
          {
            type: 'toolCall',
            id: 'tc-ppt',
            name: 'create_presentation',
            arguments: {
              title: 'Transformer 组会汇报',
              subtitle: 'Attention Is All You Need',
              theme: 'dark',
              slides: [
                { layout: 'title', title: 'Transformer 组会汇报', subtitle: 'Attention Is All You Need', pages: [1] },
                {
                  layout: 'figure_split',
                  section: '核心架构',
                  title: '自注意力架构图拆解',
                  bullets: ['Encoder-Decoder 堆叠', '缩放点积注意力'],
                  pages: [1, 2],
                  figureCrop: { page: 1, region: [0.08, 0.12, 0.92, 0.56], caption: 'Figure 1 原论文架构图' },
                  speakerNotes: '右侧为直接从论文第 1 页裁剪的高清架构图。',
                },
                {
                  layout: 'summary',
                  section: '总结',
                  title: '实验成果',
                  bullets: ['EN-DE 28.4 BLEU [p.3]'],
                  pages: [3],
                },
              ],
            },
          },
        ]),
      // Turn 2 Step 2: Final reply
      () => makeFakeAssistant('已生成带原图裁剪的 3 页汇报 PPT [p.1][p.3]。'),
    ]);

    const harness = new DocumentHarness({
      projectsDir: lib.docsDir,
      resolveProjectPath: (docId) => lib.projectDbPath(docId),
      resolveSearchIndexPath: (docId) => lib.searchIndexPath(docId),
      loader,
      driverFactory: async () => driver,
    });

    try {
      const dummyPdf = new TextEncoder().encode('%PDF-1.4\n%%EOF');
      const clientMessages: EngineMessage[] = [];
      const openRes = await harness.dispatch(
        {
          protocolVersion: PROTOCOL_VERSION,
          requestId: 'open-1',
          command: { type: 'openDocument', name: 'Attention.pdf', data: dummyPdf },
        },
        { send: (m) => clientMessages.push(m) },
      );
      expect(openRes.ok).toBe(true);
      const docId = openRes.ok && openRes.value?.type === 'opened' ? openRes.value.doc.docId : '';
      expect(docId).toBeTruthy();

      const agent = new DocumentAgent(harness, lib.store, { library: lib, pdfLoader: loader });
      const sess = lib.store.createSession(docId, 'Phase 2 E2E');

      // Turn 1: Walkthrough + Memory + Skill
      const events1: AgentEvent[] = [];
      await agent.run(
        { sessionId: sess.id, docId, prompt: '帮我做一个交互式导读并记住我的偏好', currentPage: 0 },
        (e) => events1.push(e),
      );

      const wtArtifactEvent = events1.find(
        (e): e is Extract<AgentEvent, { type: 'artifact_saved' }> =>
          e.type === 'artifact_saved' && e.artifact.kind === 'walkthrough',
      );
      expect(wtArtifactEvent).toBeDefined();
      const wtSpec = parseWalkthroughArtifact(wtArtifactEvent!.artifact.markdown);
      expect(wtSpec?.steps).toHaveLength(2);
      expect(wtSpec?.steps[0]!.figureCrop?.pageIndex).toBe(0);

      // Verify `ui_action: open_artifact` and `memories_updated` emitted
      expect(events1.some((e) => e.type === 'ui_action' && e.action.kind === 'open_artifact')).toBe(true);
      expect(events1.some((e) => e.type === 'ui_action' && e.action.kind === 'memories_updated')).toBe(true);

      // Export Walkthrough directly to `.pptx` with real cropped figure!
      const wtExport = await agent.exportArtifactToPptx(wtArtifactEvent!.artifact.id, 'minimal');
      expect(wtExport.embeddedFigureCount).toBe(1);
      expect(wtExport.fileName.endsWith('.pptx')).toBe(true);
      expect(readZipEntries(wtExport.buffer).has('ppt/media/image1.png')).toBe(true);

      // Turn 2: Presentation with real cropped PDF figure + explicit `/ppt` skill
      const events2: AgentEvent[] = [];
      await agent.run(
        { sessionId: sess.id, docId, prompt: '/ppt 生成汇报 PPT', currentPage: 1 },
        (e) => events2.push(e),
      );

      const pptArtifactEvent = events2.find(
        (e): e is Extract<AgentEvent, { type: 'artifact_saved' }> =>
          e.type === 'artifact_saved' && e.artifact.kind === 'presentation',
      );
      expect(pptArtifactEvent).toBeDefined();
      const pptSpec = parsePresentationArtifact(pptArtifactEvent!.artifact.markdown);
      expect(pptSpec?.slides).toHaveLength(3);
      expect(pptSpec?.embeddedFigureCount).toBe(1);
      expect(pptSpec?.pptxFilePath).toBeTruthy();

      // Check real `.pptx` file materialized on disk inside ManagedLibrary
      const diskPptxPath = join(lib.docDir(docId), pptSpec!.pptxFilePath!);
      expect(existsSync(diskPptxPath)).toBe(true);
      const diskBytes = new Uint8Array(readFileSync(diskPptxPath));
      const zipEntries = readZipEntries(diskBytes);
      expect(zipEntries.has('ppt/media/image1.png')).toBe(true);
      expect(extractPptxSlides(diskBytes).slides).toHaveLength(3);

      // CRITICAL: Verify Prompt Cache invariant — `system` prefix stayed 100% byte-identical between Turn 1 and Turn 2!
      expect(driver.calls.length).toBe(4);
      expect(driver.calls[0]!.system).toBe(driver.calls[2]!.system);

      // Verify Turn 2's dynamic user message received BOTH recalled Layer 1 Profile memory AND Tier 1 `/ppt` SOP!
      const turn2UserMsg = driver.calls[2]!.messages!.at(-1)!;
      const turn2Text = typeof turn2UserMsg.content === 'string' ? turn2UserMsg.content : '';
      expect(turn2Text).toContain('5 分钟以内的直觉式论文导读');
      expect(turn2Text).toContain('学术/技术汇报 PPT');
    } finally {
      await harness.close();
      lib.close();
    }
  });
});
