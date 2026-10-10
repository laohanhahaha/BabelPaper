/**
 * In-process engine that analyses PDFs heuristically and streams placeholder
 * translations. It implements the same `EngineClient` contract the real
 * engine will, so the whole UI can be built and exercised without an LLM.
 */

import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist';
import {
  isTranslatable,
  segmentText,
  type Block,
  type CostEstimate,
  type DocumentInfo,
  type EngineClient,
  type EngineEvent,
  type NodeId,
  type OpenDocumentRequest,
  type PageInfo,
  type Segment,
  type TranslationPriority,
} from '@babelpaper/core';
import { analyzePage, createAnalysisState } from './analyze';
import { extractPage } from './extract';
import { mockTranslate } from './fakeTranslate';
import { pdfAssetOptions } from '../../pdf/pdfAssets';

/** Rough price used for the cost display, in CNY per million tokens. */
const PRICE_INPUT = 21;
const PRICE_OUTPUT = 105;
/** Fixed prompt overhead per block (instructions, glossary, context). */
const PROMPT_OVERHEAD_TOKENS = 350;

const PRIORITY_RANK: Record<TranslationPriority, number> = {
  visible: 0,
  nearby: 1,
  context: 2,
  background: 3,
};

export interface MockEngineOptions {
  /** Simulated LLM output speed in CJK characters per second. */
  charsPerSecond?: number;
  /** Simulated time to first token in ms. */
  latencyMs?: number;
  concurrency?: number;
  /** Fraction of blocks that fail once, to exercise retry UI. */
  failureRate?: number;
}

interface DocState {
  info: DocumentInfo;
  pdf: PDFDocumentProxy;
  blocks: Map<NodeId, Block>;
  figures: Map<string, NodeId>;
  /** Queued block -> best priority requested so far. */
  queue: Map<NodeId, TranslationPriority>;
  inFlight: Set<NodeId>;
  done: Set<NodeId>;
  failedOnce: Set<NodeId>;
  usage: { inputTokens: number; outputTokens: number; cost: number };
  /** Bumped by cancel(); in-flight jobs from an older generation stop. */
  generation: number;
  closed: boolean;
}

function estimateTokens(block: Block): { input: number; output: number } {
  // English ≈ 4 chars/token; Chinese output ≈ 0.55 chars per source char at ≈ 1.4 chars/token.
  const input = Math.ceil(block.sourceText.length / 4) + PROMPT_OVERHEAD_TOKENS;
  const output = Math.ceil((block.sourceText.length * 0.55) / 1.4) + 20;
  return { input, output };
}

function costOf(input: number, output: number): number {
  return (input * PRICE_INPUT + output * PRICE_OUTPUT) / 1e6;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class MockEngineClient implements EngineClient {
  readonly name = '模拟引擎';
  readonly simulated = true;

  private readonly listeners = new Set<(event: EngineEvent) => void>();
  private readonly docs = new Map<string, DocState>();
  private readonly options: Required<MockEngineOptions>;
  private nextDocId = 1;

  constructor(options: MockEngineOptions = {}) {
    this.options = {
      charsPerSecond: options.charsPerSecond ?? 90,
      latencyMs: options.latencyMs ?? 450,
      concurrency: options.concurrency ?? 3,
      failureRate: options.failureRate ?? 0.03,
    };
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: EngineEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async openDocument(req: OpenDocumentRequest): Promise<DocumentInfo> {
    if (!req.data) throw new Error('MockEngineClient needs the file bytes');
    // pdf.js transfers the buffer to its worker; keep the caller's copy intact.
    const pdf = await getDocument({ data: req.data.slice(), ...pdfAssetOptions() }).promise;
    const docId = `doc-${this.nextDocId++}`;
    const meta = await pdf.getMetadata().catch(() => null);
    const metaTitle = (meta?.info as { Title?: string } | undefined)?.Title?.trim();
    const fileName = req.path.split(/[\\/]/).pop() ?? req.path;
    const info: DocumentInfo = {
      docId,
      title: metaTitle || fileName.replace(/\.pdf$/i, ''),
      pageCount: pdf.numPages,
      sourceLang: 'en',
      targetLang: 'zh-CN',
    };

    const pages: PageInfo[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const viewport = (await pdf.getPage(i)).getViewport({ scale: 1 });
      pages.push({ index: i - 1, width: viewport.width, height: viewport.height });
    }

    const state: DocState = {
      info,
      pdf,
      blocks: new Map(),
      figures: new Map(),
      queue: new Map(),
      inFlight: new Set(),
      done: new Set(),
      failedOnce: new Set(),
      usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
      generation: 0,
      closed: false,
    };
    this.docs.set(docId, state);
    this.emit({ type: 'documentOpened', doc: info, pages });
    void this.analyze(state);
    return info;
  }

  private async analyze(state: DocState): Promise<void> {
    const { docId } = state.info;
    const analysis = createAnalysisState();
    try {
      for (let i = 1; i <= state.pdf.numPages; i++) {
        if (state.closed) return;
        const blocks = analyzePage(await extractPage(await state.pdf.getPage(i)), analysis);
        for (const block of blocks) {
          state.blocks.set(block.id, block);
          if ((block.kind === 'figure' || block.kind === 'table') && block.label && !state.figures.has(block.label)) {
            state.figures.set(block.label, block.id);
          }
        }
        this.emit({ type: 'pageLayoutReady', docId, pageIndex: i - 1, blocks });
        // Let the UI paint between pages, as a real engine streaming results would.
        await sleep(15);
      }
      const outline = [...state.blocks.values()]
        .filter((b) => b.kind === 'heading')
        .map((b) => ({ nodeId: b.id, title: b.sourceText, level: b.level ?? 1, pageIndex: b.pageIndex }));
      this.emit({ type: 'documentAnalyzed', docId, outline, references: analysis.references });
    } catch (error) {
      this.emit({
        type: 'error',
        docId,
        code: 'parse',
        message: `解析失败：${error instanceof Error ? error.message : String(error)}`,
        retryable: false,
      });
    }
  }

  async closeDocument(docId: string): Promise<void> {
    const state = this.docs.get(docId);
    if (!state) return;
    state.closed = true;
    state.queue.clear();
    this.docs.delete(docId);
    await state.pdf.loadingTask.destroy();
  }

  async requestTranslation(docId: string, nodeIds: NodeId[], priority: TranslationPriority): Promise<void> {
    const state = this.docs.get(docId);
    if (!state) return;
    for (const id of nodeIds) this.enqueue(state, id, priority);
    this.pump(state);
  }

  async reprioritize(docId: string, visible: NodeId[], nearby: NodeId[]): Promise<void> {
    const state = this.docs.get(docId);
    if (!state) return;
    // Previously visible blocks that scrolled away drop back to background.
    for (const [id, p] of state.queue) if (p === 'visible' || p === 'nearby') state.queue.set(id, 'background');
    for (const id of nearby) this.enqueue(state, id, 'nearby');
    for (const id of visible) this.enqueue(state, id, 'visible');
    this.pump(state);
  }

  async retranslate(docId: string, nodeId: NodeId): Promise<void> {
    const state = this.docs.get(docId);
    if (!state) return;
    state.done.delete(nodeId);
    state.failedOnce.add(nodeId); // never fail a manual retry
    this.enqueue(state, nodeId, 'visible');
    this.pump(state);
  }

  async estimateCost(docId: string, nodeIds: NodeId[] | 'all'): Promise<CostEstimate> {
    const state = this.docs.get(docId);
    if (!state) return { blocks: 0, inputTokens: 0, outputTokens: 0, cost: 0 };
    const ids = nodeIds === 'all' ? [...state.blocks.keys()] : nodeIds;
    let inputTokens = 0;
    let outputTokens = 0;
    let blocks = 0;
    for (const id of ids) {
      const block = state.blocks.get(id);
      if (!block || !isTranslatable(block.kind) || state.done.has(id)) continue;
      const t = estimateTokens(block);
      inputTokens += t.input;
      outputTokens += t.output;
      blocks += 1;
    }
    return { blocks, inputTokens, outputTokens, cost: costOf(inputTokens, outputTokens) };
  }

  async cancel(docId: string): Promise<void> {
    const state = this.docs.get(docId);
    if (!state) return;
    state.generation += 1;
    for (const id of [...state.queue.keys(), ...state.inFlight]) {
      this.emit({ type: 'blockState', docId, nodeId: id, state: 'pending' });
    }
    state.queue.clear();
  }

  private enqueue(state: DocState, id: NodeId, priority: TranslationPriority): void {
    const block = state.blocks.get(id);
    if (!block || !isTranslatable(block.kind) || state.done.has(id) || state.inFlight.has(id)) return;
    const current = state.queue.get(id);
    if (current === undefined || PRIORITY_RANK[priority] < PRIORITY_RANK[current]) state.queue.set(id, priority);
  }

  private nextJob(state: DocState): NodeId | null {
    let best: NodeId | null = null;
    let bestKey = Infinity;
    for (const [id, priority] of state.queue) {
      const order = state.blocks.get(id)?.order ?? 0;
      const key = PRIORITY_RANK[priority] * 1e6 + order;
      if (key < bestKey) {
        bestKey = key;
        best = id;
      }
    }
    return best;
  }

  private pump(state: DocState): void {
    while (!state.closed && state.inFlight.size < this.options.concurrency) {
      const id = this.nextJob(state);
      if (!id) return;
      state.queue.delete(id);
      state.inFlight.add(id);
      void this.translateBlock(state, id).finally(() => {
        state.inFlight.delete(id);
        this.pump(state);
      });
    }
  }

  private async translateBlock(state: DocState, id: NodeId): Promise<void> {
    const block = state.blocks.get(id)!;
    const { docId } = state.info;
    const generation = state.generation;
    const live = () => !state.closed && state.generation === generation;

    this.emit({ type: 'blockState', docId, nodeId: id, state: 'translating' });
    await sleep(this.options.latencyMs * (0.6 + Math.random() * 0.8));
    if (!live()) return;

    const segments = mockTranslate(block, (label) => state.figures.get(label) ?? null);
    const shouldFail = !state.failedOnce.has(id) && Math.random() < this.options.failureRate;
    const committed: Segment[] = [];
    for (const [i, segment] of segments.entries()) {
      await sleep((segmentText(segment).length / this.options.charsPerSecond) * 1000);
      if (!live()) return;
      if (shouldFail && i === Math.floor(segments.length / 2)) {
        state.failedOnce.add(id);
        this.emit({ type: 'blockState', docId, nodeId: id, state: 'failed' });
        this.emit({
          type: 'error',
          docId,
          nodeId: id,
          code: 'network',
          message: '连接中断（模拟）',
          retryable: true,
        });
        return;
      }
      committed.push(segment);
      this.emit({ type: 'segmentCommitted', docId, nodeId: id, segment });
    }

    state.done.add(id);
    this.emit({ type: 'blockCommitted', docId, nodeId: id, segments: committed });
    this.emit({ type: 'blockState', docId, nodeId: id, state: 'committed' });

    const tokens = estimateTokens(block);
    state.usage.inputTokens += tokens.input;
    state.usage.outputTokens += tokens.output;
    state.usage.cost += costOf(tokens.input, tokens.output);
    this.emit({ type: 'usage', docId, ...state.usage });
  }
}
