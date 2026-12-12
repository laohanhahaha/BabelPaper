/**
 * DocumentSession: the runtime of one open project.
 *
 * It owns the document's analysis, the translation job queue and every
 * commit. All state changes go through `ProjectStore.transaction`, so what
 * the UI sees is exactly what was persisted, in outbox order; transient
 * progress (block states while running, usage totals) is published
 * separately and never replaces a committed fact.
 */

import {
  isTranslatable,
  compareBlocksInDocumentOrder,
  findCrossPageParagraphPair,
  isMidSentenceContinuation,
  joinStitchedSourceText,
  normalizeModelExecutionLimits,
  normalizeTranslationConfig,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  reasoningForTask,
  type ModelExecutionLimits,
  type TranslationConfig,
  mapSpan,
  segmentsText,
  type Annotation,
  type GlossaryEntry,
  type Block,
  type BlockState,
  type DocumentInfo,
  type DocumentSnapshot,
  type EngineEvent,
  type ErrorCode,
  type EventEnvelope,
  type NodeId,
  type OutlineEntry,
  type Segment,
  type TranslationPriority,
  type UsageTotals,
  type SessionActivity,
  targetPlanKey,
  type TargetLayoutMode,
  type PageQuality,
  type EvidenceRenderInput,
  type RenderedEvidence,
  type TargetLayoutPlan,
} from '@babelpaper/core';
import { createAnalysisState, type AnalysisState, type NativeOutlineItem, type OpenedSource } from '../pdf/source';
import type { EmbeddingProvider } from '../index/embeddingProvider';
import { ensureEmbeddingsIndexed, hybridSearch } from '../index/hybridSearch';
import { SearchIndex, type SearchHit, type SearchOptions, type SymbolHit } from '../index/SearchIndex';
import type { VectorIndexStatus } from '../agent/types';
import { ModelUnavailableError, type ModelCall, type ModelDriver, type ModelError } from '../providers/ModelDriver';
import { SegmentStreamDecoder } from '../translation/decoder';
import { chunkSentences, planBlock, type PlannedSentence, type TranslationPlan } from '../translation/plan';
import { buildSystemPrompt, buildUserPrompt, PROMPT_VERSION, type CrossPagePromptInfo } from '../translation/prompt';
import { mergeGlossaries } from '../library/glossaryCodec';
import { checkSentence } from '../translation/validate';
import type { ProjectStore, RevisionRow } from '../store/ProjectStore';
import { InvalidCommandError, validateAnnotation, validateGlossary, validSpan } from '../store/validation';
import { makeTargetInput, targetPrompt, TARGET_SYSTEM, validateTargetPlan, type TargetPlanInput } from '../layout/targetPlan';
import { assessSourcePage, SOURCE_SYSTEM, validateSourceRepair } from '../layout/sourceQuality';
import {
  buildVlmTranscribeUserPrompt,
  parseVlmTranscribedBlocks,
  VLM_TRANSCRIBE_SYSTEM,
} from '../layout/vlmTranscribe';
import { errorMessage, hashOf, newId, nowIso, sleep } from '../util';
import { JobQueue, type QueuedJob, type RequestGate } from './scheduling';
import { reviewDefects } from '../layout/reviewDefects';
import { REVIEW_PROMPT_VERSION } from '../layout/reviewPrompts';
import { contextPageLimit } from '../layout/reviewBudget';

/** Sentences per request are capped by source size, so a long paragraph streams in bounded chunks. */
const MAX_CHUNK_CHARS = 2400;
/** Attempts per job, counting the first; repairs of invalid output count too. */
const MAX_ATTEMPTS = 4;
/** Documents longer than this switch to lazy on-demand page analysis instead of parsing every page eagerly. */
const LAZY_ANALYSIS_THRESHOLD = 40;
/** Number of leading pages analyzed automatically on open for ultra-long manuals. */
const INITIAL_LAZY_PAGES = 6;
export interface SessionSettings {
  layoutEnabled: boolean;
  sourceRepairEnabled: boolean;
  layoutModelKey: string;
  visualReviewEnabled?: boolean;
  executionLimits?: Partial<ModelExecutionLimits>;
  translationExecutionLimits?: Partial<ModelExecutionLimits>;
  translationConfig?: Partial<TranslationConfig>;
  layoutContextWindowTokens?: number;
}

export interface SessionDeps {
  store: ProjectStore;
  /** Optional disk path for persistent SQLite FTS5 + symbol + vector search index (`search.sqlite`). */
  searchIndexPath?: string;
  /** Optional Dense Embedding provider for SQLite Hybrid Search. */
  embeddingProvider?: () => EmbeddingProvider | null;
  /** Optional cross-document global glossary lookup (document glossary takes precedence). */
  globalGlossary?: (targetLang?: string) => GlossaryEntry[];
  gate: RequestGate;
  /** Returns the model to use now, or an error explaining why none is available. */
  driver(): Promise<ModelDriver>;
  layoutDriver(): Promise<ModelDriver>;
  settings(): SessionSettings;
  publish(envelope: EventEnvelope): void;
  renderEvidence?(input: EvidenceRenderInput, signal: AbortSignal): Promise<RenderedEvidence>;
}

/** Why the queue is paused; cleared by `resume`. */
type PauseReason = { code: ErrorCode; message: string } | null;

interface Inflight {
  job: QueuedJob;
  controller: AbortController;
  done: Promise<void>;
  activity: SessionActivity['requests'][number];
}

class JobFailure extends Error {
  constructor(
    readonly error: ModelError,
    /** Pause the whole document (auth, quota) instead of failing the block. */
    readonly pause = false,
  ) {
    super(error.message);
  }
}

export class DocumentSession {
  private userPaused = false;
  private lastActivity = '';
  private layoutActivity: SessionActivity['layout'] = null;
  private layoutFallback: SessionActivity['layoutFallback'] = null;
  readonly docId: string;
  private readonly store: ProjectStore;
  private source: OpenedSource | null = null;
  private blocks = new Map<NodeId, Block>();
  private readonly figures = new Map<string, NodeId>();
  private readonly queue = new JobQueue();
  private readonly inflight = new Map<NodeId, Inflight>();
  /** Aborted runs of retranslated blocks that have not wound down yet. */
  private readonly orphans = new Set<Inflight>();
  /** Block states that are not derivable from the store (queued, running, failed this run). */
  private readonly states = new Map<NodeId, BlockState>();
  private readonly generations = new Map<NodeId, number>();
  private readonly activeRevisions = new Map<NodeId, string | null>();
  private translateAll = false;
  private paused: PauseReason = null;
  private closed = false;
  private analysis: Promise<void> = Promise.resolve();
  private readonly releaseGate: () => void;
  private readonly pendingLayouts = new Map<string, TargetPlanInput>();
  private readonly triedLayouts = new Set<string>();
  private layoutRun: { controller: AbortController; done: Promise<void> } | null = null;
  private completedLayoutRevision: string | null = null;
  private readonly analysisController = new AbortController();
  private readonly urgentPages: number[] = [];
  private urgentWake: (() => void) | null = null;
  private readonly pageLocks = new Map<number, Promise<Block[]>>();
  private readonly rawTextCache = new Map<number, string>();
  private analysisState: AnalysisState | null = null;
  private readonly searchIndex: SearchIndex;
  private backgroundIndexing: Promise<void> = Promise.resolve();
  private vectorJob: {
    controller: AbortController;
    done: Promise<void>;
    state: VectorIndexStatus['state'];
    model: string | null;
    embeddedPages: number;
    totalChunks: number;
    error?: string;
  } | null = null;

  constructor(private readonly deps: SessionDeps) {
    this.store = deps.store;
    this.searchIndex = SearchIndex.open(deps.searchIndexPath ?? ':memory:');
    const project = this.store.getProject();
    if (!project) throw new Error('project not initialised');
    this.docId = project.docId;
    this.userPaused = this.store.getUserPaused();
    this.translateAll = this.store.getTranslateAll();
    this.releaseGate = deps.gate.onAvailable(() => this.pump());
    for (const head of this.store.getHeads()) {
      this.generations.set(head.nodeId, head.generation);
      this.activeRevisions.set(head.nodeId, head.activeRevision);
    }
    for (const block of this.store.getBlocks()) this.addBlock(block);
  }

  get info(): DocumentInfo {
    const project = this.store.getProject()!;
    return {
      docId: project.docId,
      title: project.title,
      pageCount: project.pageCount,
      sourceLang: project.sourceLang,
      targetLang: project.targetLang,
    };
  }

  /**
   * Restores in-memory state after the project was opened: settles attempts
   * a crash left open, re-queues unfinished jobs and resumes analysis.
   */
  start(source: OpenedSource): void {
    this.source = source;
    this.recover();
    this.analysis = this.analyze().catch((error: unknown) => {
      if (!this.closed) this.notify({ code: 'parse', message: `解析失败：${errorMessage(error)}`, retryable: false });
    });
    if (this.deps.searchIndexPath) {
      this.backgroundIndexing = this.indexRemainingPagesInBackground().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.analysisController.abort();
    this.wakeAnalyzer();
    this.releaseGate();
    const running = [...this.inflight.values(), ...this.orphans];
    for (const { controller } of running) controller.abort();
    this.layoutRun?.controller.abort();
    // Running jobs settle their attempts (usage is recorded even when aborted) before the store closes.
    await Promise.all(running.map((r) => r.done));
    await this.layoutRun?.done;
    await this.analysis;
    this.vectorJob?.controller.abort();
    await this.vectorJob?.done;
    await this.backgroundIndexing;
    await this.source?.close();
    this.searchIndex.close();
    this.store.close();
  }

  // ------------------------------------------------------------- analysis

  private wakeAnalyzer(): void {
    const wake = this.urgentWake;
    this.urgentWake = null;
    wake?.();
  }

  private getOrInitAnalysisState(): AnalysisState {
    if (!this.analysisState) {
      const project = this.store.getProject();
      this.analysisState = project?.analysisState
        ? (JSON.parse(project.analysisState) as AnalysisState)
        : createAnalysisState();
    }
    return this.analysisState;
  }

  private addBlock(block: Block): void {
    this.blocks.set(block.id, block);
    if ((block.kind === 'figure' || block.kind === 'table') && block.label && !this.figures.has(block.label)) {
      this.figures.set(block.label, block.id);
    }
  }

  private async analyzeOnePage(pageIndex: number): Promise<Block[]> {
    const existingLock = this.pageLocks.get(pageIndex);
    if (existingLock) return existingLock;
    const run = this.doAnalyzeOnePage(pageIndex).finally(() => {
      this.pageLocks.delete(pageIndex);
    });
    this.pageLocks.set(pageIndex, run);
    return run;
  }

  private async doAnalyzeOnePage(pageIndex: number): Promise<Block[]> {
    const page = this.store.getPages()[pageIndex];
    if (!page) return [];
    if (page.analyzed) {
      return [...this.blocks.values()].filter((b) => b.pageIndex === pageIndex).sort((a, b) => a.order - b.order);
    }
    const source = this.source;
    if (!source || this.closed) return [];
    let updatedPage: { index: number; width: number; height: number } | undefined;
    if (source.getPageDimensions) {
      const dims = await source.getPageDimensions(page.index).catch(() => null);
      if (dims && (Math.abs(dims.width - page.width) > 1 || Math.abs(dims.height - page.height) > 1)) {
        updatedPage = { index: page.index, width: dims.width, height: dims.height };
      }
    }
    const state = this.getOrInitAnalysisState();
    const raw = await source.analyzePage(page.index, state);
    if (this.closed) return [];
    // Stable identities: ids are assigned once, here, and persisted; they no longer depend on order.
    const saved = this.store.getBlocks().filter((b) => b.pageIndex === page.index);
    const ids = new Map(raw.map((b) => [b.id, saved.find((s) => s.sourceText === b.sourceText && JSON.stringify(s.bbox) === JSON.stringify(b.bbox))?.id ?? newId()]));
    let blocks: Block[] = raw.map((b) => ({ ...b, id: ids.get(b.id)!, captionOf: b.captionOf && ids.get(b.captionOf) }));
    for (const ref of state.references) {
      const mapped = ids.get(ref.nodeId);
      if (mapped) ref.nodeId = mapped;
    }
    let quality = assessSourcePage(updatedPage ? { ...page, ...updatedPage } : page, blocks);
    if (quality.state === 'uncertain' && this.deps.settings().sourceRepairEnabled && source.previewPage) {
      // Persist stable IDs before the operation, while keeping the page unanalysed.
      this.store.transaction(() => this.store.insertPageBlocks(page.index, blocks, false));
      const repaired = await this.repairSourcePage(page.index, blocks);
      if (repaired) {
        blocks = repaired;
        quality = { state: 'verified', reasons: ['模型检查了阅读顺序、块分类和图注关联；文字及原页坐标保持不变'] };
        const pageIds = new Set(blocks.map((b) => b.id));
        state.references = state.references.filter((r) => !pageIds.has(r.nodeId));
        for (const b of blocks.filter((b) => b.kind === 'reference')) {
          const key = /^\s*\[(\d+)\]/.exec(b.sourceText)?.[1];
          if (key) state.references.push({ key, nodeId: b.id, text: b.sourceText });
        }
      }
    }
    if (this.closed) return [];
    if (quality.state === 'unsupported') this.notify({ code: 'parse', message: `第 ${page.index + 1} 页没有可用的原生文本层，保留原页阅读。`, retryable: false });
    this.commit((emit) => {
      if (updatedPage) this.store.updatePageSize(updatedPage.index, updatedPage.width, updatedPage.height);
      this.store.insertPageBlocks(page.index, blocks);
      this.store.setPageQuality(page.index, quality);
      this.store.setAnalysisState(JSON.stringify(state));
      emit({ type: 'pageLayoutReady', docId: this.docId, pageIndex: page.index, blocks, quality, ...(updatedPage ? { page: updatedPage } : {}) });
    });
    // Also index this analyzed page (with heading metadata) into the FTS5 search index without clobbering richer raw table/diagram text.
    const headingText = blocks.filter((b) => b.kind === 'heading' || b.kind === 'title').map((b) => b.sourceText).join(' · ');
    const blockText = blocks.map((b) => b.sourceText).filter(Boolean).join('\n');
    const existingText = this.rawTextCache.get(page.index) ?? this.searchIndex.getPageContent(page.index) ?? '';
    const fullText = existingText.length > blockText.length ? existingText : blockText;
    this.rawTextCache.set(page.index, fullText);
    this.searchIndex.indexPages([{ pageIndex: page.index, heading: headingText || this.headingHintForPage(page.index), text: fullText }]);
    for (const block of blocks) {
      this.addBlock(block);
      this.generations.set(block.id, 0);
      this.activeRevisions.set(block.id, null);
    }
    // Whole-document intent also covers pages parsed after the initial request.
    if (this.translateAll) for (const block of blocks) this.enqueue(block.id, 'background', 'explicit');
    this.pump();
    return blocks;
  }

  /** Jump analysis priority to a page (plus adjacent neighbor) for instant navigation in long manuals. */
  prioritizePage(pageIndex: number): void {
    const pages = this.store.getPages();
    const candidates = [pageIndex, pageIndex + 1, pageIndex - 1].filter(
      (i) => i >= 0 && i < pages.length && !pages[i]!.analyzed,
    );
    for (const idx of candidates.reverse()) {
      const existing = this.urgentPages.indexOf(idx);
      if (existing >= 0) this.urgentPages.splice(existing, 1);
      this.urgentPages.unshift(idx);
    }
    if (candidates.length > 0) this.wakeAnalyzer();
  }

  /** Ensures a page is analyzed and committed right away; returns its blocks in reading order. */
  async ensurePageAnalyzed(pageIndex: number): Promise<Block[]> {
    return this.analyzeOnePage(pageIndex);
  }

  private async analyze(): Promise<void> {
    const project = this.store.getProject()!;
    if (project.analyzed) return;
    const pages = this.store.getPages();
    const lazyLong = pages.length > LAZY_ANALYSIS_THRESHOLD;

    if (lazyLong) {
      // For ultra-long chip manuals (>40 pages), publish native bookmarks immediately and analyze on demand.
      const native = this.getNativeOutline();
      if (native.length > 0 && project.outline.length === 0) {
        const outline: OutlineEntry[] = native.map((entry, idx) => ({
          nodeId: `native-p${entry.pageIndex}-${idx}`,
          title: entry.title,
          level: entry.level,
          pageIndex: entry.pageIndex,
        }));
        this.publishTransient({ type: 'documentAnalyzed', docId: this.docId, outline, references: [] });
      }
      const initialEnd = Math.min(INITIAL_LAZY_PAGES, pages.length);
      for (let i = 0; i < initialEnd; i++) {
        if (!pages[i]!.analyzed) this.urgentPages.push(i);
      }
      while (!this.closed) {
        if (this.urgentPages.length === 0) {
          await new Promise<void>((resolve) => {
            if (this.closed || this.urgentPages.length > 0) return resolve();
            this.urgentWake = resolve;
          });
          continue;
        }
        const nextIndex = this.urgentPages.shift()!;
        if (this.store.getPages()[nextIndex]?.analyzed) continue;
        await this.analyzeOnePage(nextIndex);
        await sleep(0);
      }
      return;
    }

    // Standard documents (<=40 pages): prioritize any urgent pages, then complete full analysis.
    const remaining = new Set(pages.filter((p) => !p.analyzed).map((p) => p.index));
    while (remaining.size > 0 && !this.closed) {
      let nextIndex: number | undefined;
      while (this.urgentPages.length > 0) {
        const candidate = this.urgentPages.shift()!;
        if (remaining.has(candidate)) { nextIndex = candidate; break; }
      }
      if (nextIndex === undefined) nextIndex = remaining.values().next().value;
      if (nextIndex === undefined) break;
      remaining.delete(nextIndex);
      await this.analyzeOnePage(nextIndex);
      await sleep(0);
    }
    if (this.closed) return;
    const state = this.getOrInitAnalysisState();
    const outline: OutlineEntry[] = [...this.blocks.values()]
      .filter((b) => b.kind === 'heading')
      .sort((a, b) => a.order - b.order)
      .map((b) => ({ nodeId: b.id, title: b.sourceText, level: b.level ?? 1, pageIndex: b.pageIndex }));
    const nativeFallback: OutlineEntry[] = outline.length > 0 ? outline : this.getNativeOutline().map((entry, idx) => ({
      nodeId: `native-p${entry.pageIndex}-${idx}`,
      title: entry.title,
      level: entry.level,
      pageIndex: entry.pageIndex,
    }));
    this.commit((emit) => {
      this.store.setAnalyzed(nativeFallback, state.references);
      emit({ type: 'documentAnalyzed', docId: this.docId, outline: nativeFallback, references: state.references });
    });
    this.pump();
  }

  // ------------------------------------------------------------- publishing

  private commit(fn: (emit: (event: EngineEvent) => void) => void, requestId?: string): void {
    const { envelopes } = this.store.transaction((emit) => {
      fn((event) => emit(event, requestId));
      this.store.pruneOutbox();
    });
    for (const envelope of envelopes) this.deps.publish(envelope);
  }

  private publishTransient(event: EngineEvent): void {
    if (this.closed) return;
    this.deps.publish({
      protocolVersion: 2,
      docId: this.docId,
      seq: this.store.lastSeq,
      transient: true,
      emittedAt: nowIso(),
      event,
    });
  }

  private setState(nodeId: NodeId, state: BlockState): void {
    if (this.states.get(nodeId) === state) return;
    this.states.set(nodeId, state);
    this.publishTransient({ type: 'blockState', docId: this.docId, nodeId, state });
  }

  private notify(error: { code: ErrorCode; message: string; retryable: boolean; nodeId?: NodeId }): void {
    this.publishTransient({ type: 'error', docId: this.docId, ...error });
  }

  private usageTotals(): UsageTotals {
    const sums = this.store.usageSums();
    return {
      inputTokens: sums.inputTokens,
      outputTokens: sums.outputTokens,
    };
  }

  private publishUsage(): void {
    this.publishTransient({ type: 'usage', docId: this.docId, ...this.usageTotals() });
  }

  private activity(): SessionActivity {
    return { paused: this.userPaused ? 'user' : this.paused?.code ?? null, queued: this.queue.size,
      requests: [...this.inflight.values()].map((run) => ({ ...run.activity })), layout: this.layoutActivity, layoutFallback: this.layoutFallback };
  }

  private publishActivity(): void {
    const activity = this.activity();
    const key = JSON.stringify(activity);
    if (key === this.lastActivity) return;
    this.lastActivity = key;
    this.publishTransient({ type: 'sessionActivity', docId: this.docId, activity });
  }

  private requestPhase(job: QueuedJob, phase: SessionActivity['requests'][number]['phase'], retryAt?: number): void {
    const run = this.inflight.get(job.nodeId);
    if (!run || run.job !== job) return;
    const since = phase === 'receiving' || phase === 'streaming' ? run.activity.since : Date.now();
    run.activity = { nodeId: job.nodeId, phase, since, retryAt };
    this.publishActivity();
  }

  // --------------------------------------------------------------- snapshot

  private blockState(nodeId: NodeId): BlockState {
    return this.states.get(nodeId) ?? (this.activeRevisions.get(nodeId) ? 'committed' : 'pending');
  }

  snapshot(): DocumentSnapshot {
    const project = this.store.getProject()!;
    const pages = this.store.getPages();
    const byPage: (Block[] | null)[] = pages.map((p) => (p.analyzed ? [] : null));
    for (const block of [...this.blocks.values()].sort((a, b) => a.order - b.order)) byPage[block.pageIndex]?.push(block);

    const translations: DocumentSnapshot['translations'] = {};
    const candidates = new Map(this.store.getCandidates().map((r) => [r.nodeId, r]));
    for (const block of this.blocks.values()) {
      if (!isTranslatable(block.kind)) continue;
      const active = this.activeRevisions.get(block.id);
      const candidate = candidates.get(block.id);
      const state = this.blockState(block.id);
      // Keep an active revision visible until the replacement block is complete.
      const shown = active ?? candidate?.revisionId;
      translations[block.id] = {
        state,
        segments: shown ? this.store.getSegments(shown) : [],
        revisionId: shown ?? undefined,
        activeRevisionId: active ?? undefined,
        candidateRevisionId: active && candidate ? candidate.revisionId : undefined,
        candidateSegments: active && candidate ? this.store.getSegments(candidate.revisionId) : undefined,
      };
    }
    const outline: OutlineEntry[] =
      project.outline.length > 0
        ? project.outline
        : (this.source?.nativeOutline ?? []).map((entry, idx) => ({
            nodeId: `native-p${entry.pageIndex}-${idx}`,
            title: entry.title,
            level: entry.level,
            pageIndex: entry.pageIndex,
          }));
    return {
      seq: this.store.lastSeq,
      activity: this.activity(),
      doc: this.info,
      pages: pages.map(({ index, width, height }) => ({ index, width, height })),
      pageBlocks: byPage,
      analyzed: project.analyzed,
      outline,
      references: project.references,
      translations,
      usage: this.usageTotals(),
      annotations: this.store.getAnnotations(),
      glossary: this.store.getGlossary(),
      targetLayouts: this.store.getTargetLayouts().filter((plan) =>
        this.targetInput(plan.pageIndex, plan.mode)?.layoutInputHash === plan.layoutInputHash),
      pageQualities: pages.map((p) => p.quality),
      visualReviews: this.store.getVisualReviews(),
    };
  }

  eventsAfter(seq: number): EventEnvelope[] | null {
    return this.store.eventsAfter(seq);
  }

  // --------------------------------------------------------------- commands

  private async repairSourcePage(pageIndex: number, blocks: Block[]): Promise<Block[] | null> {
    const signal = this.analysisController.signal;
    if (!await this.deps.gate.acquire(signal)) return null;
    const jobId = newId();
    this.store.insertJob({ jobId, nodeId: blocks[0]!.id, kind: 'source_layout', status: 'running', priority: 'context', origin: 'viewport', generation: 0 });
    try {
      const image = await this.source!.previewPage!(pageIndex);
      if (signal.aborted) return null;
      const user = JSON.stringify({ task: 'sourceLayout', blocks: blocks.map((b) => ({ nodeId: b.id, kind: b.kind, bbox: b.bbox, source: b.sourceText, captionOf: b.captionOf })) });
      const limits = normalizeModelExecutionLimits(this.deps.settings().executionLimits);
      const { text } = await this.auxiliaryCall(jobId, { system: SOURCE_SYSTEM, user, images: [image],
        maxOutputTokens: limits.reviewMaxOutputTokens, reasoningEffort: reasoningForTask(limits, 'complex-repair') }, signal);
      if (signal.aborted) return null;
      const repaired = validateSourceRepair(text, blocks);
      const page = this.store.getPages()[pageIndex]!;
      const check = assessSourcePage(page, repaired);
      // Metadata repair cannot claim to have fixed overlaps or impossible coordinates.
      if (check.state === 'uncertain' || check.state === 'unsupported') throw new Error(check.reasons.join('；'));
      this.store.updateJob(jobId, { status: 'succeeded' });
      return repaired;
    } catch (error) {
      this.store.updateJob(jobId, { status: signal.aborted ? 'cancelled' : 'failed', error: errorMessage(error) });
      if (!signal.aborted && !this.closed) this.notify({ code: 'internal', message: `第 ${pageIndex + 1} 页结构检查未通过，保留原生解析结果：${errorMessage(error)}`, retryable: false });
      return null;
    } finally {
      if (signal.aborted) this.store.updateJob(jobId, { status: 'cancelled' });
      this.deps.gate.release();
    }
  }

  /** All auxiliary recipes use the same slot, attempt ledger and cancellation. */
  private async auxiliaryCall(jobId: string, request: Omit<ModelCall, 'signal' | 'onText'>, signal: AbortSignal) {
    const driver = await this.deps.layoutDriver();
    if (signal.aborted) throw new Error('操作已取消');
    const attemptId = newId();
    this.store.insertAttempt({ attemptId, jobId, provider: driver.provider, model: driver.model });
    let text = ''; let tooLarge = false; let result;
    try {
      result = await driver.call({ ...request, signal, onText: (delta) => {
        if (text.length + delta.length > 128_000) tooLarge = true;
        if (!tooLarge) text += delta;
      }});
    } catch (error) {
      this.store.transaction(() => this.store.finishAttempt(attemptId, 'unknown_outcome', { error: errorMessage(error) }));
      throw error;
    }
    this.store.transaction(() => {
      this.store.finishAttempt(attemptId, result.stopReason === 'aborted' ? 'aborted' : result.stopReason === 'error' ? 'failed' : 'succeeded', { responseId: result.responseId, error: result.error?.message });
      this.store.insertUsage({ attemptId, provider: driver.provider, model: driver.model, ...result });
    });
    this.publishUsage();
    if (result.stopReason !== 'stop' || tooLarge) {
      const failure = result.error ?? { code: 'internal' as const, message: '模型规划未完整返回', retryable: false };
      throw new JobFailure(failure, failure.code === 'auth' || failure.code === 'quota');
    }
    return { text, driver, result };
  }

  private targetInput(pageIndex: number, mode: TargetLayoutMode): TargetPlanInput | null {
    const page = this.store.getPages().find((p) => p.index === pageIndex);
    if (!page?.analyzed) return null;
    const blocks = [...this.blocks.values()].filter((b) => b.pageIndex === pageIndex).sort((a, b) => a.order - b.order);
    if (!blocks.length) return null;
    const translations: TargetPlanInput['translations'] = [];
    for (const b of blocks) {
      if (!isTranslatable(b.kind)) continue;
      const revisionId = this.activeRevisions.get(b.id);
      if (!revisionId) return null;
      translations.push({ nodeId: b.id, revisionId, text: segmentsText(this.store.getSegments(revisionId)) });
    }
    return makeTargetInput({ docId: this.docId, pageIndex, mode, width: page.width, height: page.height, blocks, translations,
      plannerKey: hashOf([this.deps.settings().layoutModelKey, this.visualReady(pageIndex) ? `visual-review-v${REVIEW_PROMPT_VERSION}` : 'metrics',
        this.store.getAnnotations().filter((a) => blocks.some((b) => b.id === a.nodeId)), this.store.getGlossary()]) });
  }

  private visualReady(targetPageIndex?: number): boolean {
    if (!this.deps.settings().visualReviewEnabled || !this.deps.renderEvidence) return false;
    if (this.queue.size || this.inflight.size || this.orphans.size) return false;
    const pages = this.store.getPages();
    if (pages.length > LAZY_ANALYSIS_THRESHOLD && targetPageIndex !== undefined) {
      const page = pages[targetPageIndex];
      if (!page?.analyzed) return false;
      const pageTranslatables = [...this.blocks.values()].filter(
        (b) => b.pageIndex === targetPageIndex && isTranslatable(b.kind),
      );
      return pageTranslatables.length > 0 && pageTranslatables.every((b) => !!this.activeRevisions.get(b.id));
    }
    return !!this.store.getProject()?.analyzed
      && [...this.blocks.values()].filter((b) => isTranslatable(b.kind)).every((b) => !!this.activeRevisions.get(b.id));
  }

  private reviewFence(): string {
    return hashOf([this.deps.settings(), [...this.blocks.values()], [...this.activeRevisions], [...this.generations], this.store.getAnnotations(), this.store.getGlossary()]);
  }

  requestTargetLayout(pageIndex: number, mode: TargetLayoutMode, force = false): void {
    if (!Number.isSafeInteger(pageIndex) || pageIndex < 0 || !['faithful', 'reading'].includes(mode)) throw new InvalidCommandError('排版页码或模式无效');
    if (!this.deps.settings().layoutEnabled || this.closed) return;
    const input = this.targetInput(pageIndex, mode);
    if (!input) return;
    this.enqueueLayout(input, force);
    this.pump();
  }

  private enqueueLayout(input: TargetPlanInput, force = false): void {
    const { pageIndex, mode } = input;
    const key = targetPlanKey(pageIndex, mode);
    if (!force && (this.triedLayouts.has(input.layoutInputHash) || this.store.getTargetLayouts().some((p) => p.layoutInputHash === input.layoutInputHash))) return;
    if (force) this.triedLayouts.delete(input.layoutInputHash);
    this.pendingLayouts.set(key, input);
  }

  /** Cover every translated page in both reading modes, including on recovery
   * without a renderer. Revision hashes avoid repeating completed model work.
   */
  private enqueueCompletedDocumentLayouts(): void {
    if (!this.deps.settings().layoutEnabled || this.queue.size || this.inflight.size || this.orphans.size) return;
    const allPages = this.store.getPages();
    if (allPages.length > LAZY_ANALYSIS_THRESHOLD) {
      // Page-autonomous AI layout for long on-demand manuals (>40p): schedule any analyzed page
      // whose translatable blocks are 100% committed without waiting for the other 1,499 pages.
      for (const page of allPages) {
        if (!page.analyzed) continue;
        const pageBlocks = [...this.blocks.values()].filter(
          (b) => b.pageIndex === page.index && isTranslatable(b.kind),
        );
        if (!pageBlocks.length) continue;
        if (pageBlocks.some((b) => !this.activeRevisions.get(b.id) || this.states.get(b.id) === 'failed')) continue;
        for (const mode of ['faithful', 'reading'] as const) {
          const input = this.targetInput(page.index, mode);
          if (input) this.enqueueLayout(input);
        }
      }
      return;
    }
    if (!this.store.getProject()?.analyzed) return;
    const blocks = [...this.blocks.values()].filter((b) => isTranslatable(b.kind));
    if (!blocks.length || blocks.some((b) => !this.activeRevisions.get(b.id) || this.states.get(b.id) === 'failed')) return;
    const revision = this.reviewFence();
    if (revision === this.completedLayoutRevision) return;
    this.completedLayoutRevision = revision;
    const pages = new Set(blocks.map((b) => b.pageIndex));
    for (const pageIndex of [...pages].sort((a, b) => a - b)) {
      for (const mode of ['faithful', 'reading'] as const) {
        const input = this.targetInput(pageIndex, mode);
        if (input) this.enqueueLayout(input);
      }
    }
  }

  /** Low-priority bounded recipe inside the harness; translation gets the gate first. */
  private pumpLayouts(): void {
    if (this.layoutRun || this.closed || this.paused || this.userPaused || !this.deps.settings().layoutEnabled || !this.pendingLayouts.size || this.queue.size) return;
    if (!this.deps.gate.tryAcquire()) return;
    const [key, input] = this.pendingLayouts.entries().next().value!;
    const inputs = [input];
    if (this.visualReady(input.pageIndex)) {
      const limits = normalizeModelExecutionLimits(this.deps.settings().executionLimits);
      // Reserve initial source/two-view images plus two candidate views per page.
      // Actual image bytes are still accounted by the review recipe before each image is sent.
      const pageLimit = Math.max(1, Math.min(4, Math.floor(limits.reviewMaxScreenshots / 8),
        Math.floor(limits.reviewMaxImageBytes / (8 * 1024 * 1024)),
        contextPageLimit(this.deps.settings().layoutContextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS, limits.reviewMaxOutputTokens)));
      const pages = new Set([input.pageIndex]);
      let sourceChars = input.blocks.reduce((total, block) => total + block.sourceText.length, 0);
      for (const [otherKey, other] of this.pendingLayouts) {
        if (otherKey === key) continue;
        if (!pages.has(other.pageIndex)) {
          const nextChars = other.blocks.reduce((total, block) => total + block.sourceText.length, 0);
          // A large available context is not a requirement to audit a whole long paper per turn.
          // A scan is a short triage task. Repair receives a separate local context.
          if (pages.size >= pageLimit || sourceChars + nextChars > 16_000) break;
          sourceChars += nextChars;
        }
        pages.add(other.pageIndex); inputs.push(other);
      }
    }
    for (const entry of inputs) { this.pendingLayouts.delete(targetPlanKey(entry.pageIndex, entry.mode)); this.triedLayouts.add(entry.layoutInputHash); }
    const controller = new AbortController();
    const run = { controller, done: Promise.resolve() };
    this.layoutRun = run;
    this.layoutActivity = { pageIndex: input.pageIndex, mode: input.mode, pageIndices: [...new Set(inputs.map(entry => entry.pageIndex))],
      modes: [...new Set(inputs.map(entry => entry.mode))], since: Date.now(), visual: this.visualReady(input.pageIndex) };
    run.done = this.planTarget(input, controller.signal, inputs).finally(() => {
      if (this.layoutRun === run) this.layoutRun = null;
      this.layoutActivity = null;
      this.deps.gate.release();
    });
  }

  private async planTarget(input: TargetPlanInput, signal: AbortSignal, inputs = [input]): Promise<void> {
    const jobId = newId();
    this.store.insertJob({ jobId, nodeId: input.blocks[0]!.id, kind: 'target_layout', status: 'running',
      priority: 'background', origin: 'viewport', generation: 0 });
    try {
      if (signal.aborted) throw new Error('排版请求已取消');
      if (this.visualReady(input.pageIndex)) {
        await this.reviewTarget(jobId, inputs, signal);
        return;
      }
      const user = targetPrompt(input);
      const limits = normalizeModelExecutionLimits(this.deps.settings().executionLimits);
      const maxOutputTokens = limits.reviewMaxOutputTokens;
      const { text, driver } = await this.auxiliaryCall(jobId, { system: TARGET_SYSTEM, user, maxOutputTokens,
        reasoningEffort: reasoningForTask(limits, 'repair'), timeoutMs: limits.requestTimeoutMs }, signal);
      if (signal.aborted || this.closed) return;
      const plan = validateTargetPlan(text, input, driver.provider, driver.model);
      // A newer active translation/settings invalidates a late plan; never apply stale geometry.
      if (!this.deps.settings().layoutEnabled || this.targetInput(input.pageIndex, input.mode)?.layoutInputHash !== input.layoutInputHash) {
        this.store.updateJob(jobId, { status: 'cancelled' });
        return;
      }
      this.commit((emit) => {
        this.store.saveTargetLayout(plan);
        this.store.updateJob(jobId, { status: 'succeeded' });
        emit({ type: 'targetLayoutReady', docId: this.docId, plan });
      });
      if (this.layoutFallback?.pageIndex === input.pageIndex && this.layoutFallback.mode === input.mode) this.layoutFallback = null;
    } catch (error) {
      this.store.updateJob(jobId, { status: signal.aborted ? 'cancelled' : 'failed', error: errorMessage(error) });
      if (!signal.aborted && error instanceof JobFailure && error.pause) {
        this.paused = { code: error.error.code, message: error.error.message };
        for (const entry of inputs) { this.triedLayouts.delete(entry.layoutInputHash); this.pendingLayouts.set(targetPlanKey(entry.pageIndex, entry.mode), entry); }
        this.notify({ ...error.error, retryable: false });
        this.publishActivity();
        return;
      }
      if (signal.aborted && !this.closed) {
        for (const entry of inputs) {
          this.triedLayouts.delete(entry.layoutInputHash);
          const current = this.targetInput(entry.pageIndex, entry.mode);
          if (current) this.pendingLayouts.set(targetPlanKey(entry.pageIndex, entry.mode), current);
        }
      }
      if (!signal.aborted) this.layoutFallback = { pageIndex: input.pageIndex, mode: input.mode };
      if (!signal.aborted && !this.closed) this.notify({ code: 'internal', message: `第 ${input.pageIndex + 1} 页模型排版未应用，继续使用本地排版：${errorMessage(error)}`, retryable: true });
    } finally {
      if (signal.aborted) this.store.updateJob(jobId, { status: 'cancelled' });
    }
  }

  private async reviewTarget(jobId: string, inputs: TargetPlanInput[], signal: AbortSignal): Promise<void> {
    const limits = normalizeModelExecutionLimits(this.deps.settings().executionLimits);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), limits.reviewTimeoutMs);
    const reviewSignal = AbortSignal.any([signal, deadline.signal]);
    try {
      // Pending work can refer to a revision replaced by another mode's review.
      inputs = inputs.map(input => {
        const current = this.targetInput(input.pageIndex, input.mode);
        if (!current) throw new Error('页面尚未完成翻译');
        return current;
      });
      const fence = this.reviewFence();
      const snapshot = this.snapshot();
      const driver = await this.deps.layoutDriver();
      const plans = new Map<string, TranslationPlan>();
      for (const [id, translation] of Object.entries(snapshot.translations)) {
        const revision = translation.activeRevisionId && this.store.getRevision(translation.activeRevisionId);
        if (revision) plans.set(id, JSON.parse(revision.plan));
      }
      const candidate = await reviewDefects({ inputs, snapshot, plans, limits, provider: driver.provider, model: driver.model, signal: reviewSignal,
        call: async (request) => {
          for (let attempt = 0; ; attempt++) {
            try { return (await this.auxiliaryCall(jobId, request, reviewSignal)).result; }
            catch (error) {
              if (reviewSignal.aborted || !(error instanceof JobFailure) || !error.error.retryable
                || !['network', 'rate_limit'].includes(error.error.code) || attempt >= 2) throw error;
              await sleep(error.error.retryAfterMs ?? (attempt + 1) * 5000, reviewSignal);
            }
          }
        },
        render: async (state, request) => {
          const data = this.store.getAsset(this.store.getProject()!.fileHash);
          if (!data) throw new Error('原 PDF 不可用');
          return this.deps.renderEvidence!({ data, snapshot: state, request }, reviewSignal);
        },
        progress: (round, phase) => { if (this.layoutActivity) this.layoutActivity = { ...this.layoutActivity, visual: true, round, phase }; this.publishActivity(); },
      });
      if (reviewSignal.aborted || this.closed || this.userPaused || fence !== this.reviewFence()) throw new Error('检查期间文档或设置已变化，候选未提交');
      // One SQLite transaction publishes all revised blocks, reanchored notes,
      // the final plan and its report. No candidate can leak into live reading.
      const heads = new Map(this.activeRevisions);
      const previousBlocks = new Map(this.blocks);
      const finalPlans: TargetLayoutPlan[] = [];
      try {
        this.commit((emit) => {
          for (const block of candidate.blocks ?? []) this.blocks.set(block.id, block);
          for (const pageIndex of new Set((candidate.blocks ?? []).map(block => block.pageIndex))) {
            const pageBlocks = [...this.blocks.values()].filter(block => block.pageIndex === pageIndex).sort((a, b) => a.order - b.order);
            const quality = assessSourcePage(snapshot.pages[pageIndex]!, pageBlocks);
            this.store.insertPageBlocks(pageIndex, pageBlocks);
            this.store.setPageQuality(pageIndex, quality);
            emit({ type: 'pageLayoutReady', docId: this.docId, pageIndex, blocks: pageBlocks, quality });
          }
          if (candidate.blocks?.length) {
            const outline = [...this.blocks.values()].filter(block => block.kind === 'heading').sort((a, b) => a.order - b.order)
              .map(block => ({ nodeId: block.id, title: block.sourceText, level: block.level ?? 1, pageIndex: block.pageIndex }));
            const references = snapshot.references.filter(ref => this.blocks.get(ref.nodeId)?.kind === 'reference');
            this.store.setAnalyzed(outline, references);
            emit({ type: 'documentAnalyzed', docId: this.docId, outline, references });
          }
          for (const [id, segments] of candidate.segments) {
            const oldId = this.activeRevisions.get(id);
            const old = oldId ? this.store.getRevision(oldId) : null;
            const translationPlan = candidate.translationPlans?.get(id);
            if (!old && !translationPlan) throw new Error('补译候选缺少保护句子计划');
            const revisionId = newId();
            this.store.insertRevision({ nodeId: id, sourceRevision: old?.sourceRevision ?? 1, generation: this.generations.get(id) ?? 0,
              promptVersion: old?.promptVersion ?? PROMPT_VERSION, plan: translationPlan ? JSON.stringify(translationPlan) : old!.plan,
              revisionId, status: 'candidate', inputHash: hashOf([old?.inputHash, this.blocks.get(id), segments, 'visual-review-structure-v1']), provider: driver.provider, model: driver.model });
            for (const segment of segments) this.store.insertSegment(revisionId, segment);
            this.store.activateRevision(id, revisionId);
            this.activeRevisions.set(id, revisionId);
            emit({ type: 'blockCommitted', docId: this.docId, nodeId: id, segments, revisionId });
            for (const annotation of this.store.getAnnotations(id)) {
              if (annotation.side !== 'target') continue;
              const updated = { ...annotation, span: mapSpan(annotation.sourceSpan ?? null, 'source', segments).span, revisionId, reanchored: true };
              this.store.saveAnnotation(updated); emit({ type: 'annotationSaved', docId: this.docId, annotation: updated });
            }
          }
          for (const plan of candidate.plans) {
            const finalInput = this.targetInput(plan.pageIndex, plan.mode)!;
            const finalPlan = validateTargetPlan(JSON.stringify(plan), finalInput, driver.provider, driver.model);
            const report = candidate.reports.find(report => report.pageIndex === plan.pageIndex && report.mode === plan.mode)!;
            report.inputHash = finalInput.layoutInputHash;
            this.store.saveTargetLayout(finalPlan); this.store.saveVisualReview(report); finalPlans.push(finalPlan);
            emit({ type: 'targetLayoutReady', docId: this.docId, plan: finalPlan });
            emit({ type: 'visualReviewReady', docId: this.docId, report });
          }
          this.store.updateJob(jobId, { status: 'succeeded' });
        });
      } catch (error) {
        this.activeRevisions.clear(); for (const [id, revision] of heads) this.activeRevisions.set(id, revision);
        this.blocks.clear(); for (const [id, block] of previousBlocks) this.blocks.set(id, block);
        throw error;
      }
      for (const id of candidate.segments.keys()) this.states.set(id, 'committed');
      for (const plan of finalPlans) this.triedLayouts.add(plan.layoutInputHash);
      // Our own accepted changes must not start an endless document review cycle.
      this.completedLayoutRevision = this.reviewFence();
      for (const id of candidate.segments.keys()) {
        const pageIndex = this.blocks.get(id)!.pageIndex;
        if (!finalPlans.some(plan => plan.pageIndex === pageIndex && plan.mode === 'reading')) {
          const reading = this.targetInput(pageIndex, 'reading');
          if (reading) this.enqueueLayout(reading);
        }
      }
      if (inputs.some(input => this.layoutFallback?.pageIndex === input.pageIndex && this.layoutFallback.mode === input.mode)) this.layoutFallback = null;
    } finally { clearTimeout(timer); }
  }

  saveAnnotation(input: Annotation): void {
    validateAnnotation(input);
    const block = this.blocks.get(input.nodeId);
    if (!block) throw new InvalidCommandError('批注所属段落不存在');
    let annotation = { ...input };
    if (input.side === 'source') validSpan(input.span, block.sourceText.length);
    else {
      const revisionId = input.revisionId ?? this.activeRevisions.get(input.nodeId);
      const revision = revisionId ? this.store.getRevision(revisionId) : null;
      if (!revision || revision.nodeId !== input.nodeId) throw new InvalidCommandError('批注所属译文不存在');
      const segments = this.store.getSegments(revision.revisionId);
      validSpan(input.span, segmentsText(segments).length);
      const sourceSpan = mapSpan(input.span, 'target', segments).span;
      annotation = { ...annotation, sourceSpan, revisionId: revision.revisionId };
      const active = this.activeRevisions.get(input.nodeId);
      if (active && active !== revision.revisionId) {
        annotation = { ...annotation, span: mapSpan(sourceSpan, 'source', this.store.getSegments(active)).span,
          revisionId: active, reanchored: true };
      }
    }
    this.commit((emit) => {
      this.store.saveAnnotation(annotation);
      emit({ type: 'annotationSaved', docId: this.docId, annotation });
    });
  }

  deleteAnnotation(annotationId: string): void {
    this.commit((emit) => {
      this.store.deleteAnnotation(annotationId);
      emit({ type: 'annotationDeleted', docId: this.docId, annotationId });
    });
  }

  saveGlossaryEntry(input: GlossaryEntry): void {
    const entry = validateGlossary(input);
    const glossary = this.store.getGlossary();
    if (glossary.some((e) => e.id !== entry.id && e.source.toLowerCase() === entry.source.toLowerCase())) {
      throw new InvalidCommandError('该原文术语已经存在，请编辑已有条目');
    }
    if (glossary.length >= 1000 && !glossary.some((e) => e.id === entry.id)) throw new InvalidCommandError('每个文档最多保存 1000 个术语');
    this.commit((emit) => {
      this.store.saveGlossaryEntry(entry);
      emit({ type: 'glossaryUpdated', docId: this.docId, entries: this.store.getGlossary() });
    });
  }

  deleteGlossaryEntry(entryId: string): void {
    this.commit((emit) => {
      this.store.deleteGlossaryEntry(entryId);
      emit({ type: 'glossaryUpdated', docId: this.docId, entries: this.store.getGlossary() });
    });
  }

  /** Whole-document requests persist, including pages that have not been parsed yet. */
  requestTranslation(nodeIds: readonly NodeId[] | 'all', priority: TranslationPriority): void {
    if (nodeIds === 'all') {
      this.store.setTranslateAll();
      this.translateAll = true;
    }
    for (const nodeId of nodeIds === 'all' ? this.blocks.keys() : nodeIds) this.enqueue(nodeId, priority, 'explicit');
    this.pump();
  }

  /** Compatibility with older renderers: reading position never changes the queue. */
  reprioritize(_visible: readonly NodeId[], _nearby: readonly NodeId[]): void {}

  retranslate(nodeId: NodeId): void {
    const block = this.blocks.get(nodeId);
    if (!block || !isTranslatable(block.kind)) return;
    const existing = this.queue.get(nodeId);
    if (existing) {
      this.queue.delete(nodeId);
      this.finishQueuedJob(existing, 'cancelled');
    }
    // A new generation fences off any in-flight attempt and its candidate.
    const generation = (this.generations.get(nodeId) ?? 0) + 1;
    this.generations.set(nodeId, generation);
    const running = this.inflight.get(nodeId);
    if (running) {
      running.controller.abort();
      this.inflight.delete(nodeId);
      this.orphans.add(running);
    }
    this.store.transaction(() => {
      this.store.setHeadGeneration(nodeId, generation);
      const stale = this.store.findCandidate(nodeId, generation - 1);
      if (stale) this.store.setRevisionStatus(stale.revisionId, 'discarded');
    });
    this.states.delete(nodeId);
    this.enqueue(nodeId, 'visible', 'explicit', true);
    this.pump();
  }

  /**
   * Commits a user's manual edit to a block (or single sentence inside it) as a
   * persisted revision in `project.babel`, re-anchoring target-side annotations
   * and bumping generation so any stale in-flight model stream cannot overwrite it.
   */
  editTranslation(nodeId: NodeId, text: string, segmentIndex?: number): void {
    const block = this.blocks.get(nodeId);
    if (!block || !isTranslatable(block.kind)) {
      throw new Error('找不到可编辑的段落');
    }
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error('译文内容不能为空');
    }

    const existingJob = this.queue.get(nodeId);
    if (existingJob) {
      this.queue.delete(nodeId);
      this.finishQueuedJob(existingJob, 'cancelled');
    }
    const generation = (this.generations.get(nodeId) ?? 0) + 1;
    this.generations.set(nodeId, generation);
    const running = this.inflight.get(nodeId);
    if (running) {
      running.controller.abort();
      this.inflight.delete(nodeId);
      this.orphans.add(running);
    }

    const oldId = this.activeRevisions.get(nodeId);
    const oldRev = oldId ? this.store.getRevision(oldId) : null;
    const oldSegments = oldId ? this.store.getSegments(oldId) : [];

    let nextSegments: Segment[];
    if (segmentIndex !== undefined && oldSegments.some((s) => s.index === segmentIndex)) {
      nextSegments = oldSegments.map((seg) =>
        seg.index === segmentIndex
          ? { ...seg, inlines: [{ type: 'text' as const, text: trimmed }] }
          : seg,
      );
    } else {
      nextSegments = [
        {
          index: 0,
          sourceRange: [0, block.sourceText.length],
          inlines: [{ type: 'text', text: trimmed }],
        },
      ];
    }

    const revisionId = newId();
    this.commit((emit) => {
      this.store.setHeadGeneration(nodeId, generation);
      const stale = this.store.findCandidate(nodeId, generation - 1);
      if (stale) this.store.setRevisionStatus(stale.revisionId, 'discarded');
      this.store.insertRevision({
        revisionId,
        nodeId,
        sourceRevision: oldRev?.sourceRevision ?? 1,
        generation,
        status: 'candidate',
        inputHash: hashOf([nodeId, nextSegments, 'manual-edit-v1']),
        promptVersion: oldRev?.promptVersion ?? PROMPT_VERSION,
        provider: 'manual',
        model: 'manual-edit',
        plan: oldRev?.plan ?? '[]',
      });
      for (const seg of nextSegments) {
        this.store.insertSegment(revisionId, seg);
      }
      this.store.activateRevision(nodeId, revisionId);
      emit({ type: 'blockCommitted', docId: this.docId, nodeId, segments: nextSegments, revisionId });
      for (const annotation of this.store.getAnnotations(nodeId)) {
        if (annotation.side !== 'target') continue;
        const updated = {
          ...annotation,
          span: mapSpan(annotation.sourceSpan ?? null, 'source', nextSegments).span,
          revisionId,
          reanchored: true,
        };
        this.store.saveAnnotation(updated);
        emit({ type: 'annotationSaved', docId: this.docId, annotation: updated });
      }
    });

    this.activeRevisions.set(nodeId, revisionId);
    this.states.set(nodeId, 'committed');
    this.completedLayoutRevision = null;
    this.publishActivity();
  }

  /** Keep queued work for resume, and prevent viewport/settings changes from undoing a user pause. */
  cancel(): void {
    this.store.setUserPaused(true);
    this.userPaused = true;
    this.layoutRun?.controller.abort();
    this.publishActivity();
  }

  /** Model settings changed: a pause caused by them may be over. */
  settingsChanged(): void {
    this.layoutRun?.controller.abort();
    this.triedLayouts.clear();
    this.completedLayoutRevision = null;
    this.paused = null;
    this.pump();
  }

  resume(): void {
    this.store.setUserPaused(false);
    this.userPaused = false;
    this.paused = null;
    for (const [nodeId, state] of this.states) {
      if (state === 'failed') this.states.delete(nodeId);
    }
    this.pump();
  }

  // ------------------------------------------------ agent & long-doc helpers

  getNativeOutline(): NativeOutlineItem[] {
    return this.source?.nativeOutline ?? [];
  }

  getOutlineEntries(): OutlineEntry[] {
    const project = this.store.getProject();
    if (project && project.outline.length > 0) return project.outline;
    const headings = [...this.blocks.values()]
      .filter((b) => b.kind === 'heading')
      .sort(compareBlocksInDocumentOrder)
      .map((b) => ({ nodeId: b.id, title: b.sourceText, level: b.level ?? 1, pageIndex: b.pageIndex }));
    if (headings.length > 0) return headings;
    return this.getNativeOutline().map((entry, idx) => ({
      nodeId: `native-p${entry.pageIndex}-${idx}`,
      title: entry.title,
      level: entry.level,
      pageIndex: entry.pageIndex,
    }));
  }

  /**
   * Builds a structural TOC from FTS5 inferred page-top headings when a PDF ships
   * without native `/Outlines` bookmarks (e.g. many SEC 10-K/10-Q filings or arXiv PDFs).
   */
  async getInferredOutlineEntries(maxEntries = 180): Promise<OutlineEntry[]> {
    const totalPages = this.store.getPages().length;
    await this.ensureSearchIndexed(0, totalPages - 1, 8000);
    const pageHeadings = this.searchIndex.getPageHeadings();
    const out: OutlineEntry[] = [];
    const seenTitle = new Set<string>();
    const structuralPattern =
      /\b(?:item\s+\d+|note\s+\d+|chapter\s+\d+|section\s+\d+|appendix\s+[a-z]|consolidated\s+statements?|balance\s+sheets?|statements?\s+of\s+(?:income|operations|cash\s+flows?|financial\s+position|equity|earnings)|results\s+of\s+operations|management['’]s\s+discussion|risk\s+factors|abstract|introduction|related\s+work|method|experiments?|ablation|conclusion|references)\b|^\d+(?:\.\d+){0,2}\s+[A-Z]/i;

    for (const h of pageHeadings) {
      const clean = h.heading.trim();
      if (clean.length < 4) continue;
      if (!structuralPattern.test(clean) && pageHeadings.length > 35) continue;
      const dedupKey = clean.toLowerCase().slice(0, 72);
      if (seenTitle.has(dedupKey)) continue;
      seenTitle.add(dedupKey);
      const isSub = /\bnote\s+\d+\b|^\d+\.\d+/i.test(clean);
      out.push({
        nodeId: `inferred-p${h.pageIndex}`,
        title: clean.slice(0, 140),
        level: isSub ? 2 : 1,
        pageIndex: h.pageIndex,
      });
      if (out.length >= maxEntries) break;
    }
    return out;
  }

  getBlock(nodeId: NodeId): Block | undefined {
    return this.blocks.get(nodeId);
  }

  getPageBlocks(pageIndex: number): Block[] | null {
    const page = this.store.getPages()[pageIndex];
    if (!page?.analyzed) return null;
    return [...this.blocks.values()].filter((b) => b.pageIndex === pageIndex).sort((a, b) => a.order - b.order);
  }

  getTranslationText(nodeId: NodeId): string | null {
    const active = this.activeRevisions.get(nodeId);
    if (!active) return null;
    return segmentsText(this.store.getSegments(active));
  }

  getGlossary(): GlossaryEntry[] {
    return this.store.getGlossary();
  }

  getStats(): {
    pageCount: number;
    analyzedPages: number;
    indexedPages: number;
    cachedTextPages: number;
    translatableBlocks: number;
    translatedBlocks: number;
    translatingBlocks: number;
    queuedJobs: number;
    paused: boolean;
  } {
    const pages = this.store.getPages();
    let analyzedPages = 0;
    for (const p of pages) if (p.analyzed) analyzedPages++;
    let translatableBlocks = 0;
    let translatedBlocks = 0;
    let translatingBlocks = 0;
    for (const block of this.blocks.values()) {
      if (!isTranslatable(block.kind)) continue;
      translatableBlocks++;
      if (this.activeRevisions.get(block.id)) translatedBlocks++;
      else if (this.states.get(block.id) === 'translating') translatingBlocks++;
    }
    return {
      pageCount: pages.length,
      analyzedPages,
      indexedPages: this.searchIndex.indexedCount(),
      cachedTextPages: this.rawTextCache.size,
      translatableBlocks,
      translatedBlocks,
      translatingBlocks,
      queuedJobs: this.queue.size,
      paused: this.userPaused || this.paused !== null,
    };
  }

  private headingHintForPage(pageIndex: number): string {
    const blocks = this.getPageBlocks(pageIndex);
    if (blocks) {
      const h = blocks.filter((b) => b.kind === 'heading' || b.kind === 'title').map((b) => b.sourceText).join(' · ');
      if (h) return h;
    }
    // Only attach outline headings that actually start on this page so later pages never falsely inherit a register heading.
    const samePage = this.getOutlineEntries()
      .filter((entry) => entry.pageIndex === pageIndex)
      .map((entry) => entry.title);
    return samePage.join(' · ');
  }

  /** Cooperative background FTS5 indexer: persists plain text + register symbols across all pages without blocking UI. */
  private async indexRemainingPagesInBackground(): Promise<void> {
    const source = this.source;
    if (!source?.extractPageText) return;
    const totalPages = this.store.getPages().length;
    const already = this.searchIndex.getIndexedPages();
    if (already.size >= totalPages) return;

    const BATCH = 32;
    const pending: number[] = [];
    for (let i = 0; i < totalPages; i++) if (!already.has(i)) pending.push(i);

    // Yield briefly so initial visible page render gets priority.
    await sleep(40);
    for (let i = 0; i < pending.length && !this.closed; i += BATCH) {
      const slice = pending.slice(i, i + BATCH);
      const texts = await Promise.all(
        slice.map(async (pageIndex) => {
          if (this.closed) return '';
          const cached = this.rawTextCache.get(pageIndex);
          if (cached !== undefined) return cached;
          const text = await source.extractPageText!(pageIndex).catch(() => '');
          this.rawTextCache.set(pageIndex, text);
          return text;
        }),
      );
      if (this.closed) return;
      this.searchIndex.indexPages(
        slice.map((pageIndex, k) => ({
          pageIndex,
          heading: this.headingHintForPage(pageIndex),
          text: texts[k]!,
        })),
      );
      await sleep(2);
    }
  }

  /** Ensures unindexed pages in `[startPage..endPage]` are written into the persistent FTS5 index within a time budget. */
  async ensureSearchIndexed(startPage = 0, endPage?: number, budgetMs = 8000): Promise<{ indexedPages: number; totalPages: number; complete: boolean }> {
    const totalPages = this.store.getPages().length;
    const lo = Math.max(0, Math.min(totalPages - 1, startPage));
    const hi = Math.max(lo, Math.min(totalPages - 1, endPage ?? totalPages - 1));
    const indexed = this.searchIndex.getIndexedPages();
    const missing: number[] = [];
    for (let p = lo; p <= hi; p++) if (!indexed.has(p)) missing.push(p);

    if (missing.length > 0 && !this.closed) {
      const deadline = Date.now() + budgetMs;
      const BATCH = 64;
      for (let i = 0; i < missing.length && !this.closed; i += BATCH) {
        if (Date.now() > deadline) break;
        const slice = missing.slice(i, i + BATCH);
        const texts = await Promise.all(slice.map((p) => this.getPageText(p).catch(() => '')));
        if (this.closed) break;
        this.searchIndex.indexPages(
          slice.map((pageIndex, k) => ({
            pageIndex,
            heading: this.headingHintForPage(pageIndex),
            text: texts[k]!,
          })),
        );
      }
    }
    const count = this.searchIndex.indexedCount();
    return { indexedPages: count, totalPages, complete: count >= totalPages };
  }

  /** Fast plain text for a page: checks memory cache -> persistent FTS5 store -> analyzed blocks -> lightweight pdf.js text extraction. */
  async getPageText(pageIndex: number): Promise<string> {
    const cached = this.rawTextCache.get(pageIndex);
    if (cached !== undefined) return cached;
    const fromFts = this.searchIndex.getPageContent(pageIndex);
    if (fromFts !== null) {
      this.rawTextCache.set(pageIndex, fromFts);
      return fromFts;
    }
    const blocks = this.getPageBlocks(pageIndex);
    if (blocks) {
      const text = blocks.map((b) => b.sourceText).filter(Boolean).join('\n\n');
      this.rawTextCache.set(pageIndex, text);
      return text;
    }
    if (this.source?.extractPageText) {
      const text = await this.source.extractPageText(pageIndex);
      this.rawTextCache.set(pageIndex, text);
      return text;
    }
    const analyzed = await this.ensurePageAnalyzed(pageIndex);
    const text = analyzed.map((b) => b.sourceText).filter(Boolean).join('\n\n');
    this.rawTextCache.set(pageIndex, text);
    return text;
  }

  /** Precision full-document search powered by Hybrid RRF (Dense Vector + Heading-Weighted FTS5 BM25 + Symbol Index + L0 Outline). */
  async searchDocument(
    query: string,
    maxResultsOrOptions: number | SearchOptions = 20,
    budgetMs = 8000,
  ): Promise<{
    query: string;
    mode: string;
    scannedPages: number;
    totalPages: number;
    truncated: boolean;
    ftsIndexed: number;
    usedVector?: boolean;
    matches: SearchHit[];
  }> {
    const options: SearchOptions =
      typeof maxResultsOrOptions === 'number' ? { maxResults: maxResultsOrOptions } : maxResultsOrOptions;
    const clean = query.trim();
    const totalPages = this.store.getPages().length;
    const mode = options.mode ?? 'auto';
    if (!clean) {
      return { query: clean, mode, scannedPages: 0, totalPages, truncated: false, ftsIndexed: this.searchIndex.indexedCount(), matches: [] };
    }
    const coverage = await this.ensureSearchIndexed(options.startPage ?? 0, options.endPage ?? totalPages - 1, budgetMs);
    if (mode !== 'auto') {
      const matches = this.searchIndex.search(clean, options);
      return {
        query: clean,
        mode,
        scannedPages: coverage.indexedPages,
        totalPages,
        truncated: !coverage.complete,
        ftsIndexed: coverage.indexedPages,
        matches,
      };
    }

    const provider = this.deps.embeddingProvider?.() ?? null;
    if (provider && this.searchIndex.embeddedPageCount(provider.model) < Math.min(totalPages, 400)) {
      await ensureEmbeddingsIndexed(this.searchIndex, provider, { maxPages: 400 }).catch(() => undefined);
    }

    const hybrid = await hybridSearch(this.searchIndex, clean, {
      maxResults: options.maxResults ?? 20,
      startPage: options.startPage,
      endPage: options.endPage,
      outline: this.getOutlineEntries(),
      pageCount: totalPages,
      embeddingProvider: provider,
      ...(options.facets && options.facets.length > 0 ? { facets: options.facets } : {}),
    });
    return {
      query: clean,
      mode: hybrid.usedVector ? 'hybrid' : mode,
      scannedPages: coverage.indexedPages,
      totalPages,
      truncated: !coverage.complete,
      ftsIndexed: coverage.indexedPages,
      usedVector: hybrid.usedVector,
      matches: hybrid.hits,
    };
  }

  /** Current persistent semantic vector index status and live build progress for this document. */
  getVectorIndexStatus(): VectorIndexStatus {
    const totalPages = this.store.getPages().length;
    const ftsIndexedPages = this.searchIndex.indexedCount();
    const provider = this.deps.embeddingProvider?.() ?? null;
    const model = provider?.model ?? this.vectorJob?.model ?? null;
    const embeddedPages = model ? this.searchIndex.embeddedPageCount(model) : 0;
    const job = this.vectorJob;
    let state: VectorIndexStatus['state'] = job?.state ?? 'idle';
    if (state === 'idle' && model && totalPages > 0 && embeddedPages >= totalPages) {
      state = 'done';
    }
    return {
      state,
      enabled: Boolean(provider),
      model,
      embeddedPages,
      ftsIndexedPages,
      totalPages,
      totalChunks: job?.totalChunks ?? 0,
      ...(job?.error ? { error: job.error } : {}),
    };
  }

  /**
   * Starts asynchronous full-document vector indexing across ALL pages (no 400-page cap)
   * with live progress tracking and cancellation support.
   */
  startFullVectorIndexing(options: { forceRebuild?: boolean } = {}): VectorIndexStatus {
    const provider = this.deps.embeddingProvider?.() ?? null;
    if (!provider) {
      throw new InvalidCommandError('请先在设置中启用语义向量检索（本地 ONNX 或 HTTP Embedding）');
    }
    if (this.vectorJob?.state === 'running' && !options.forceRebuild) {
      return this.getVectorIndexStatus();
    }
    this.vectorJob?.controller.abort();
    const controller = new AbortController();
    const totalPages = this.store.getPages().length;

    if (options.forceRebuild) {
      this.searchIndex.clearEmbeddings(provider.model);
    }

    const job = {
      controller,
      done: Promise.resolve(),
      state: 'running' as VectorIndexStatus['state'],
      model: provider.model,
      embeddedPages: this.searchIndex.embeddedPageCount(provider.model),
      totalChunks: 0,
      error: undefined as string | undefined,
    };
    this.vectorJob = job;

    job.done = (async () => {
      try {
        // Ensure full-book FTS5 text extraction completes first so every page has text to embed.
        const BATCH_PAGES = 120;
        for (let start = 0; start < totalPages; start += BATCH_PAGES) {
          if (controller.signal.aborted || this.closed) break;
          const end = Math.min(totalPages - 1, start + BATCH_PAGES - 1);
          await this.ensureSearchIndexed(start, end, 60_000);
        }
        if (controller.signal.aborted || this.closed) {
          job.state = 'canceled';
          return;
        }
        const res = await ensureEmbeddingsIndexed(this.searchIndex, provider, {
          batchChunks: 24,
          signal: controller.signal,
          onProgress: (embedded) => {
            job.embeddedPages = embedded;
          },
        });
        job.embeddedPages = res.totalEmbeddedPages;
        job.totalChunks = res.totalChunks;
        job.state = controller.signal.aborted || this.closed ? 'canceled' : 'done';
      } catch (err) {
        if (controller.signal.aborted || this.closed) {
          job.state = 'canceled';
        } else {
          job.state = 'error';
          job.error = errorMessage(err);
        }
      }
    })();

    return this.getVectorIndexStatus();
  }

  cancelVectorIndexing(): VectorIndexStatus {
    if (this.vectorJob?.state === 'running') {
      this.vectorJob.controller.abort();
      this.vectorJob.state = 'canceled';
    }
    return this.getVectorIndexStatus();
  }

  clearVectorIndex(): VectorIndexStatus {
    this.vectorJob?.controller.abort();
    const provider = this.deps.embeddingProvider?.() ?? null;
    this.searchIndex.clearEmbeddings(provider?.model);
    this.vectorJob = null;
    return this.getVectorIndexStatus();
  }

  /** Instant register / macro / hex / anchor lookup across the full manual (`SPI_CR1` or `SPI_*`). */
  async lookupSymbol(symbol: string, maxResults = 25, startPage?: number, endPage?: number): Promise<{
    symbol: string;
    indexedPages: number;
    totalPages: number;
    hits: SymbolHit[];
  }> {
    const totalPages = this.store.getPages().length;
    const coverage = await this.ensureSearchIndexed(startPage ?? 0, endPage ?? totalPages - 1, 8000);
    return {
      symbol: symbol.trim(),
      indexedPages: coverage.indexedPages,
      totalPages,
      hits: this.searchIndex.lookupSymbol(symbol, maxResults, startPage, endPage),
    };
  }

  /** Deterministic anti-hallucination verifier: confirms whether a technical value/quote exists verbatim on a page. */
  async verifyQuote(pageIndex: number, phrase: string): Promise<{ found: boolean; pageIndex: number; exactLine?: string }> {
    if (!this.searchIndex.hasPage(pageIndex)) {
      const text = await this.getPageText(pageIndex).catch(() => '');
      this.searchIndex.indexPages([{ pageIndex, heading: this.headingHintForPage(pageIndex), text }]);
    }
    const res = this.searchIndex.verifyQuote(pageIndex, phrase);
    return { ...res, pageIndex };
  }

  /** Renders a page or normalized [x0,y0,x1,y1] crop for visual inspection by the Document Agent. */
  async previewPageImage(pageIndex: number, region?: [number, number, number, number]): Promise<{ data: string; mimeType: string }> {
    const pages = this.store.getPages();
    if (pageIndex < 0 || pageIndex >= pages.length) throw new InvalidCommandError(`页码超出范围：${pageIndex + 1}（共 ${pages.length} 页）`);
    if (!this.source?.previewPage) throw new InvalidCommandError('当前文档源不支持页面截图渲染');
    return this.source.previewPage(pageIndex, region);
  }

  /**
   * Lightweight BYOK VLM on-demand transcription for scanned PDFs (no native text
   * layer) or pages with severely corrupted math/CID glyph encoding.
   *
   * Renders the page PNG, transcribes structured blocks via the user's configured
   * multimodal driver, persists them into `project.babel`, refreshes the reader
   * live via `pageLayoutReady`, and immediately updates the SQLite FTS5 index.
   */
  async transcribePageWithVlm(
    pageIndex: number,
    options: { autoTranslate?: boolean; reason?: string; signal?: AbortSignal } = {},
  ): Promise<{ pageIndex: number; blocks: Block[]; quality: PageQuality; translatedQueued: number }> {
    const pages = this.store.getPages();
    const pageInfo = pages[pageIndex];
    if (!pageInfo) {
      throw new InvalidCommandError(`页码超出范围：${pageIndex + 1}（共 ${pages.length} 页）`);
    }
    const img = await this.previewPageImage(pageIndex);
    const driver = await this.deps.driver();
    const limits = normalizeModelExecutionLimits(this.deps.settings().translationExecutionLimits ?? this.deps.settings().executionLimits);
    let rawText = '';
    const result = await driver.call({
      system: VLM_TRANSCRIBE_SYSTEM,
      user: buildVlmTranscribeUserPrompt(pageIndex, pages.length, options.reason),
      images: [{ data: img.data, mimeType: img.mimeType || 'image/png' }],
      maxOutputTokens: Math.min(limits.translationMaxOutputTokens, 16_384),
      reasoningEffort: reasoningForTask(limits, 'translation'),
      signal: options.signal ?? this.analysisController.signal,
      onText: (delta) => {
        rawText += delta;
      },
    });
    if (result.stopReason === 'error') {
      throw new Error(result.error?.message || '视觉模型转录请求失败');
    }

    const startOrder = pageIndex * 1000;
    const blocks = parseVlmTranscribedBlocks(rawText, pageInfo, startOrder);
    const quality: PageQuality = {
      state: 'verified',
      reasons: ['已通过视觉模型按需转录为可检索/可翻译文本块'],
    };

    // Abort and remove any old blocks belonging to this page before committing replacements.
    const oldPageBlocks = [...this.blocks.values()].filter((b) => b.pageIndex === pageIndex);
    for (const old of oldPageBlocks) {
      const queued = this.queue.get(old.id);
      if (queued) {
        this.queue.delete(old.id);
        this.finishQueuedJob(queued, 'cancelled');
      }
      const running = this.inflight.get(old.id);
      if (running) {
        running.controller.abort();
        this.inflight.delete(old.id);
        this.orphans.add(running);
      }
      this.blocks.delete(old.id);
      this.activeRevisions.delete(old.id);
      this.states.delete(old.id);
      this.generations.delete(old.id);
    }

    this.commit((emit) => {
      this.store.replacePageBlocks(pageIndex, blocks);
      this.store.setPageQuality(pageIndex, quality);
      emit({ type: 'pageLayoutReady', docId: this.docId, pageIndex, blocks, quality, page: pageInfo });
    });

    for (const b of blocks) {
      this.addBlock(b);
    }

    const pageText = blocks
      .map((b) => b.sourceText.trim())
      .filter(Boolean)
      .join('\n\n');
    this.rawTextCache.set(pageIndex, pageText);
    this.searchIndex.indexPages([
      { pageIndex, heading: this.headingHintForPage(pageIndex), text: pageText },
    ]);

    let translatedQueued = 0;
    if (options.autoTranslate) {
      const res = await this.translatePages([pageIndex], 'visible');
      translatedQueued = res.queued;
    }

    return { pageIndex, blocks, quality, translatedQueued };
  }

  /** On-demand targeted translation of specific 0-based pages without turning on whole-document auto-translation. */
  async translatePages(
    pageIndices: readonly number[],
    priority: TranslationPriority = 'visible',
  ): Promise<{ queued: number; alreadyTranslated: number; pageIndices: number[] }> {
    const totalPages = this.store.getPages().length;
    const valid = [...new Set(pageIndices.filter((p) => Number.isInteger(p) && p >= 0 && p < totalPages))].sort((a, b) => a - b);
    if (valid.length === 0) return { queued: 0, alreadyTranslated: 0, pageIndices: [] };
    if (this.userPaused) {
      this.store.setUserPaused(false);
      this.userPaused = false;
    }
    this.paused = null;
    let queued = 0;
    let alreadyTranslated = 0;
    const minPage = valid[0]!;
    const maxPage = valid[valid.length - 1]!;

    // ±1 Page Halo Boundary Lookahead (~15ms local pdf.js AST, zero extra LLM calls unless
    // a sentence genuinely splits mid-clause across the requested page boundary!).
    if (minPage > 0) await this.ensurePageAnalyzed(minPage - 1);
    for (const pageIndex of valid) {
      await this.ensurePageAnalyzed(pageIndex);
    }
    if (maxPage + 1 < totalPages) await this.ensurePageAnalyzed(maxPage + 1);

    // If the first requested page starts mid-sentence from `minPage - 1`, translate the
    // leading half first so the stitched paragraph is complete and grammatically natural.
    if (minPage > 0 && !valid.includes(minPage - 1)) {
      const prevLink = findCrossPageParagraphPair(
        this.getPageBlocks(minPage - 1) ?? undefined,
        this.getPageBlocks(minPage) ?? undefined,
      );
      if (prevLink && !this.activeRevisions.get(prevLink.lead.id)) {
        this.enqueue(prevLink.lead.id, priority, 'explicit');
        queued++;
      }
    }

    for (const pageIndex of valid) {
      const blocks = this.getPageBlocks(pageIndex) ?? [];
      for (const block of blocks) {
        if (!isTranslatable(block.kind)) continue;
        if (this.activeRevisions.get(block.id)) {
          alreadyTranslated++;
          continue;
        }
        this.enqueue(block.id, priority, 'explicit');
        queued++;
      }
    }

    // If the last requested page ends mid-sentence onto `maxPage + 1`, include the
    // continuation half so Manual View renders the entire stitched paragraph seamlessly.
    if (maxPage + 1 < totalPages && !valid.includes(maxPage + 1)) {
      const nextLink = findCrossPageParagraphPair(
        this.getPageBlocks(maxPage) ?? undefined,
        this.getPageBlocks(maxPage + 1) ?? undefined,
      );
      if (nextLink && !this.activeRevisions.get(nextLink.continuation.id)) {
        this.enqueue(nextLink.continuation.id, priority, 'explicit');
        queued++;
      }
    }
    this.pump();
    return { queued, alreadyTranslated, pageIndices: valid };
  }

  // -------------------------------------------------------------- scheduling

  private enqueue(nodeId: NodeId, priority: TranslationPriority, origin: QueuedJob['origin'], force = false): void {
    const block = this.blocks.get(nodeId);
    if (!block || !isTranslatable(block.kind) || this.closed) return;
    if (this.inflight.has(nodeId)) return;
    if (!force && this.activeRevisions.get(nodeId)) return;
    // A block that failed this run is retried only on an explicit request.
    if (origin === 'viewport' && this.states.get(nodeId) === 'failed') return;

    if (this.queue.get(nodeId)) return;
    const job: QueuedJob = {
      jobId: newId(),
      nodeId,
      generation: this.generations.get(nodeId) ?? 0,
      priority,
      origin,
      pageIndex: block.pageIndex,
      order: block.order,
    };
    this.store.insertJob({
      jobId: job.jobId,
      nodeId,
      status: 'queued',
      priority,
      origin,
      generation: job.generation,
    });
    this.queue.add(job);
    this.setState(nodeId, 'pending');
  }

  private finishQueuedJob(job: QueuedJob, status: 'cancelled' | 'failed', error?: string): void {
    this.store.updateJob(job.jobId, { status, error: error ?? null });
  }

  private pump(): void {
    try { this.pumpWork(); } finally { this.publishActivity(); }
  }

  private pumpWork(): void {
    if (this.closed || this.paused || this.userPaused) return;
    const deferred: QueuedJob[] = [];
    while (this.queue.size > 0 && this.deps.gate.available > 0) {
      const job = this.queue.take();
      if (!job) break;
      if (job.generation !== (this.generations.get(job.nodeId) ?? 0)) {
        this.finishQueuedJob(job, 'cancelled');
        continue;
      }
      // Sequence cross-page / cross-column stitched continuations AFTER their inflight
      // leading half finishes, so the continuation prompt receives the exact committed
      // Chinese prefix (`precedingTranslation`) and completes the sentence seamlessly.
      const block = this.blocks.get(job.nodeId);
      const stitchedLead = block ? this.findStitchedNeighbors(block).lead : undefined;
      if (stitchedLead && this.inflight.has(stitchedLead.id)) {
        deferred.push(job);
        continue;
      }
      if (!this.deps.gate.tryAcquire()) {
        this.queue.add(job);
        break;
      }
      const controller = new AbortController();
      const run: Inflight = { job, controller, done: Promise.resolve(), activity: { nodeId: job.nodeId, phase: 'waiting', since: Date.now() } };
      this.inflight.set(job.nodeId, run);
      run.done = this.runJob(job, controller.signal).finally(() => {
        // A retranslation may already have started a newer job for this block.
        if (this.inflight.get(job.nodeId) === run) this.inflight.delete(job.nodeId);
        this.orphans.delete(run);
        this.deps.gate.release();
      });
    }
    for (const d of deferred) this.queue.add(d);
    this.enqueueCompletedDocumentLayouts();
    this.pumpLayouts();
  }

  // ------------------------------------------------------------ translation

  private resolveFigure = (label: string): NodeId | null => this.figures.get(label) ?? null;

  private live(job: QueuedJob, signal: AbortSignal): boolean {
    return !this.closed && !signal.aborted && job.generation === (this.generations.get(job.nodeId) ?? 0);
  }

  /** Opens the job's candidate revision, or reuses the one an interrupted run left behind. */
  private openRevision(job: QueuedJob, block: Block, driver: ModelDriver): { revision: RevisionRow; plan: TranslationPlan } {
    const existing = this.store.findCandidate(job.nodeId, job.generation);
    if (existing) {
      const segments = this.store.getSegments(existing.revisionId);
      this.commit((emit) =>
        emit({
          type: 'translationStarted',
          docId: this.docId,
          nodeId: job.nodeId,
          revisionId: existing.revisionId,
          generation: job.generation,
          segments,
        }),
      );
      return { revision: existing, plan: JSON.parse(existing.plan) as TranslationPlan };
    }
    const tCfg = normalizeTranslationConfig(this.deps.settings().translationConfig);
    const effectiveGlossary = mergeGlossaries(
      this.store.getGlossary(),
      this.deps.globalGlossary?.(tCfg.targetLang) ?? [],
    );
    const plan = planBlock(block, this.resolveFigure, effectiveGlossary);
    const revision: RevisionRow = {
      revisionId: newId(),
      nodeId: job.nodeId,
      sourceRevision: 1,
      generation: job.generation,
      status: 'candidate',
      inputHash: hashOf([block.sourceText, plan, PROMPT_VERSION, tCfg, driver.provider, driver.model]),
      provider: driver.provider,
      model: driver.model,
      promptVersion: PROMPT_VERSION,
      plan: JSON.stringify(plan),
    };
    this.commit((emit) => {
      this.store.insertRevision(revision);
      emit({
        type: 'translationStarted',
        docId: this.docId,
        nodeId: job.nodeId,
        revisionId: revision.revisionId,
        generation: job.generation,
        segments: [],
      });
    });
    return { revision, plan };
  }

  private async runJob(job: QueuedJob, signal: AbortSignal): Promise<void> {
    const block = this.blocks.get(job.nodeId)!;
    this.store.updateJob(job.jobId, { status: 'running' });
    this.setState(job.nodeId, 'translating');
    try {
      let driver: ModelDriver;
      try {
        driver = await this.deps.driver();
      } catch (error) {
        const code = error instanceof ModelUnavailableError ? error.code : 'auth';
        throw new JobFailure({ code, message: errorMessage(error), retryable: false }, true);
      }
      if (!this.live(job, signal)) return this.abandon(job);
      const { revision, plan } = this.openRevision(job, block, driver);
      await this.translate(job, block, driver, revision, plan, signal);
    } catch (error) {
      if (!this.live(job, signal)) return this.abandon(job);
      const failure =
        error instanceof JobFailure
          ? error
          : new JobFailure({ code: 'internal', message: errorMessage(error), retryable: false }, false);
      this.store.updateJob(job.jobId, { status: 'failed', error: failure.error.message });
      if (failure.pause) this.pause(failure.error, job);
      else {
        this.setState(job.nodeId, 'failed');
        this.notify({ ...failure.error, nodeId: job.nodeId, retryable: true });
      }
    }
  }

  /** A superseded or cancelled run: leave the block to whoever owns it now. */
  private abandon(job: QueuedJob): void {
    // Shutting down is not cancelling: the job stays 'running' and is re-queued on the next start.
    if (this.closed) return;
    this.store.updateJob(job.jobId, { status: 'cancelled' });
    if (job.generation === (this.generations.get(job.nodeId) ?? 0) && !this.queue.get(job.nodeId)) {
      this.setState(job.nodeId, this.activeRevisions.get(job.nodeId) ? 'committed' : 'pending');
    }
  }

  private pause(error: ModelError, job: QueuedJob): void {
    this.paused = { code: error.code, message: error.message };
    // The block goes back to the queue; resume picks it up again.
    this.queue.add({ ...job, jobId: newId() });
    this.store.insertJob({
      jobId: this.queue.get(job.nodeId)!.jobId,
      nodeId: job.nodeId,
      status: 'queued',
      priority: job.priority,
      origin: job.origin,
      generation: job.generation,
    });
    this.setState(job.nodeId, 'pending');
    this.notify({ code: error.code, message: error.message, retryable: false });
  }

  private async translate(
    job: QueuedJob,
    block: Block,
    driver: ModelDriver,
    revision: RevisionRow,
    plan: TranslationPlan,
    signal: AbortSignal,
  ): Promise<void> {
    const index = new Map(plan.sentences.map((s, i) => [s.id, i]));
    const done = new Map(this.store.getSegments(revision.revisionId).map((s) => [s.sentenceId ?? `s${s.index}`, s]));
    let attempts = 0;
    let problems: string[] = [];
    let chunkChars = MAX_CHUNK_CHARS;

    for (;;) {
      const missing = plan.sentences.filter((s) => !done.has(s.id));
      if (missing.length === 0) break;
      if (this.userPaused || this.paused) {
        this.queue.add(job);
        this.store.updateJob(job.jobId, { status: 'queued' });
        this.setState(job.nodeId, 'pending');
        return;
      }
      if (attempts >= MAX_ATTEMPTS) {
        const reason = problems.length ? `译文校验未通过：${problems.slice(0, 2).join('；')}` : '模型输出多次被长度上限截断';
        throw new JobFailure({ code: 'internal', message: reason, retryable: true });
      }
      attempts += 1;
      this.store.updateJob(job.jobId, { attempts });
      const chunk = chunkSentences(missing, chunkChars)[0]!;
      const result = await this.attempt(job, block, driver, revision, plan, chunk, index, done, problems, signal);
      if (!this.live(job, signal)) return this.abandon(job);
      if (result.kind === 'retry') {
        problems = result.problems;
        // Output hit the length limit: ask for fewer sentences at once.
        if (result.truncated) chunkChars = Math.max(1, Math.floor(chunk.reduce((n, s) => n + s.source.length, 0) / 2));
        if (result.delayMs) {
          this.requestPhase(job, 'retrying', Date.now() + result.delayMs);
          await sleep(result.delayMs, signal);
        }
        if (!this.live(job, signal)) return this.abandon(job);
      } else {
        // Progress resets the retry counter; only consecutive failures exhaust it.
        attempts = 0;
        problems = [];
      }
    }

    const segments = plan.sentences.map((s) => done.get(s.id)!);
    let activated = false;
    this.commit((emit) => {
      // Fence: a retranslation that started meanwhile wins, even over a finished result.
      if (job.generation !== (this.generations.get(job.nodeId) ?? 0)) return;
      this.store.activateRevision(job.nodeId, revision.revisionId);
      this.store.updateJob(job.jobId, { status: 'succeeded', error: null });
      emit({ type: 'blockCommitted', docId: this.docId, nodeId: job.nodeId, segments, revisionId: revision.revisionId });
      for (const annotation of this.store.getAnnotations(job.nodeId)) {
        if (annotation.side !== 'target' || annotation.revisionId === revision.revisionId) continue;
        const updated: Annotation = { ...annotation,
          span: mapSpan(annotation.sourceSpan ?? null, 'source', segments).span,
          revisionId: revision.revisionId, reanchored: true };
        this.store.saveAnnotation(updated);
        emit({ type: 'annotationSaved', docId: this.docId, annotation: updated });
      }
      activated = true;
    });
    if (!activated) return this.abandon(job);
    this.activeRevisions.set(job.nodeId, revision.revisionId);
    this.states.delete(job.nodeId);
    this.publishTransient({ type: 'blockState', docId: this.docId, nodeId: job.nodeId, state: 'committed' });
  }

  /** One model request for `chunk`; valid sentences are committed as they arrive. */
  private async attempt(
    job: QueuedJob,
    block: Block,
    driver: ModelDriver,
    revision: RevisionRow,
    plan: TranslationPlan,
    chunk: PlannedSentence[],
    index: Map<string, number>,
    done: Map<string, Segment>,
    problems: string[],
    signal: AbortSignal,
  ): Promise<{ kind: 'progress' } | { kind: 'retry'; problems: string[]; delayMs?: number; truncated?: boolean }> {
    const user = buildUserPrompt(this.promptContext(block, chunk, plan, problems), chunk);
    // The configured cap includes reasoning and final text. The driver also bounds it by the vendor cap.
    const limits = normalizeModelExecutionLimits(this.deps.settings().translationExecutionLimits ?? this.deps.settings().executionLimits);
    const maxOutputTokens = limits.translationMaxOutputTokens;
    this.requestPhase(job, 'waiting');

    const attemptId = newId();
    this.store.insertAttempt({ attemptId, jobId: job.jobId, provider: driver.provider, model: driver.model });

    const wanted = new Set(chunk.map((s) => s.id));
    const decoder = new SegmentStreamDecoder();
    const found: string[] = [];
    let committedHere = 0;
    const accept = (records: ReturnType<SegmentStreamDecoder['push']>) => {
      for (const error of records.errors) found.push(error);
      for (const record of records.records) {
        const readyAtUnixMs = Date.now();
        const i = index.get(record.sentenceId);
        if (i === undefined || !wanted.has(record.sentenceId)) {
          found.push(`unexpected sentenceId ${record.sentenceId}`);
          continue;
        }
        if (done.has(record.sentenceId)) continue;
        const check = checkSentence(plan, plan.sentences[i]!, i, record.target);
        if (!check.ok) {
          found.push(check.problem);
          continue;
        }
        // Candidate sentences persist immediately; a late arrival after a fence is dropped.
        if (!this.live(job, signal)) continue;
        this.commit((emit) => {
          if (this.store.insertSegment(revision.revisionId, check.segment)) {
            emit({ type: 'segmentCommitted', docId: this.docId, nodeId: job.nodeId, segment: check.segment, revisionId: revision.revisionId, readyAtUnixMs });
          }
        });
        done.set(record.sentenceId, check.segment);
        committedHere += 1;
        if (committedHere === 1) this.requestPhase(job, 'streaming');
      }
    };

    const tCfg = normalizeTranslationConfig(this.deps.settings().translationConfig);
    let result;
    let receivedText = false;
    try {
      result = await driver.call({
        system: buildSystemPrompt(tCfg),
        user,
        maxOutputTokens,
        reasoningEffort: reasoningForTask(limits, 'translation'),
        signal,
        onText: (delta) => {
          if (!this.live(job, signal)) return;
          if (!receivedText && delta.length) { receivedText = true; this.requestPhase(job, 'receiving'); }
          accept(decoder.push(delta));
        },
      });
    } catch (error) {
      // The request may have reached the provider; its outcome is unknown.
      this.store.transaction(() =>
        this.store.finishAttempt(attemptId, 'unknown_outcome', { error: errorMessage(error) }),
      );
      this.publishUsage();
      throw new JobFailure({ code: 'network', message: errorMessage(error), retryable: true });
    }
    accept(decoder.end());

    this.store.transaction(() => {
      const status = result.stopReason === 'stop' || result.stopReason === 'length' ? 'succeeded' : result.stopReason === 'aborted' ? 'aborted' : 'failed';
      this.store.finishAttempt(attemptId, status, { responseId: result.responseId, error: result.error?.message });
      this.store.insertUsage({
        attemptId,
        provider: driver.provider,
        model: driver.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        cacheReadTokens: result.cacheReadTokens,
      });
    });
    this.publishUsage();

    if (result.stopReason === 'aborted') return { kind: 'retry', problems: [] };
    if (result.stopReason === 'error') {
      const error = result.error!;
      if (error.code === 'auth' || error.code === 'quota') throw new JobFailure(error, true);
      if (!error.retryable) throw new JobFailure(error);
      if (committedHere > 0) return { kind: 'progress' };
      return { kind: 'retry', problems: [], delayMs: retryDelay(job, error) };
    }
    const missing = chunk.filter((s) => !done.has(s.id)).map((s) => s.id);
    if (missing.length === 0) return { kind: 'progress' };
    const truncated = result.stopReason === 'length';
    // A cut-off answer is not the model's fault in a way the prompt can fix; the next request is smaller.
    if (!truncated && found.length === 0) found.push(`no output for ${missing.join(', ')}`);
    return committedHere > 0 ? { kind: 'progress' } : { kind: 'retry', problems: found.slice(0, 6), truncated };
  }

  private findStitchedNeighbors(block: Block): { lead?: Block; continuation?: Block } {
    if (block.kind !== 'paragraph') return {};
    const skipKinds = new Set(['header', 'footer', 'footnote', 'reference', 'figure', 'table', 'caption', 'equation']);
    const nearby = [...this.blocks.values()]
      .filter((b) => Math.abs(b.pageIndex - block.pageIndex) <= 1 && !skipKinds.has(b.kind))
      .sort(compareBlocksInDocumentOrder);
    const idx = nearby.findIndex((b) => b.id === block.id);
    if (idx < 0) return {};

    let lead: Block | undefined;
    if (idx > 0) {
      const prev = nearby[idx - 1]!;
      if (prev.kind === 'paragraph' && block.pageIndex - prev.pageIndex <= 1) {
        const samePageDifferentCol =
          prev.pageIndex === block.pageIndex && Math.abs(block.bbox[0] - prev.bbox[0]) > 40 && block.bbox[1] < prev.bbox[3];
        if ((prev.pageIndex < block.pageIndex || samePageDifferentCol) && isMidSentenceContinuation(prev.sourceText, block.sourceText)) {
          lead = prev;
        }
      }
    }

    let continuation: Block | undefined;
    if (idx + 1 < nearby.length) {
      const next = nearby[idx + 1]!;
      if (next.kind === 'paragraph' && next.pageIndex - block.pageIndex <= 1) {
        const samePageDifferentCol =
          next.pageIndex === block.pageIndex && Math.abs(next.bbox[0] - block.bbox[0]) > 40 && next.bbox[1] < block.bbox[3];
        if ((next.pageIndex > block.pageIndex || samePageDifferentCol) && isMidSentenceContinuation(block.sourceText, next.sourceText)) {
          continuation = next;
        }
      }
    }
    return { lead, continuation };
  }

  private promptContext(block: Block, chunk: PlannedSentence[], plan: TranslationPlan, problems: string[]) {
    // Sort by true `(pageIndex, order)` rather than raw `order` so out-of-order lazy
    // jump-to-page analysis never mistakes Page 6 for Page 842's neighbor!
    const ordered = [...this.blocks.values()].sort(compareBlocksInDocumentOrder);
    const pos = ordered.findIndex((b) => b.id === block.id);
    const before = pos > 0 ? ordered.slice(0, pos) : [];
    const after = pos >= 0 ? ordered.slice(pos + 1) : [];

    const section =
      [...before].reverse().find((b) => b.kind === 'heading' && block.pageIndex - b.pageIndex <= 25)?.sourceText ??
      [...this.getOutlineEntries()]
        .filter((o) => o.pageIndex <= block.pageIndex)
        .pop()?.title;

    const previous = [...before]
      .reverse()
      .find((b) => block.pageIndex - b.pageIndex <= 1 && isTranslatable(b.kind) && b.kind !== 'heading');
    const following = after.find(
      (b) => b.pageIndex - block.pageIndex <= 1 && isTranslatable(b.kind) && b.kind !== 'heading',
    );

    const { lead: stitchedLead, continuation: stitchedCont } = this.findStitchedNeighbors(block);
    let crossPage: CrossPagePromptInfo | undefined;
    if (stitchedLead) {
      const full = stitchedCont
        ? joinStitchedSourceText(joinStitchedSourceText(stitchedLead.sourceText, block.sourceText), stitchedCont.sourceText)
        : joinStitchedSourceText(stitchedLead.sourceText, block.sourceText);
      const prevZh = this.getTranslationText(stitchedLead.id) ?? undefined;
      crossPage = {
        role: 'continuation',
        stitchedSource: full.slice(0, 3200),
        ...(prevZh ? { precedingTranslation: prevZh.slice(-600) } : {}),
      };
    } else if (stitchedCont) {
      crossPage = {
        role: 'lead',
        stitchedSource: joinStitchedSourceText(block.sourceText, stitchedCont.sourceText).slice(0, 3200),
      };
    }

    const tCfg = normalizeTranslationConfig(this.deps.settings().translationConfig);
    const partial = chunk.length < plan.sentences.length;
    return {
      title: this.info.title,
      section,
      targetLang: tCfg.targetLang,
      preceding: previous?.sourceText.slice(-400),
      following: following?.sourceText.slice(0, 400),
      ...(crossPage ? { crossPage } : {}),
      kind: block.kind,
      paragraph: partial ? block.sourceText.slice(0, 4000) : undefined,
      problems,
    };
  }

  // ---------------------------------------------------------------- recovery

  private recover(): void {
    // Requests that were in flight when the process stopped: their outcome is unknown.
    const running = this.store.getRunningAttempts();
    if (running.length > 0) {
      this.store.transaction(() => {
        for (const attempt of running) this.store.finishAttempt(attempt.attemptId, 'unknown_outcome', { error: 'process stopped' });
      });
      this.notify({
        code: 'network',
        message: `上次退出时有 ${running.length} 个请求未完成，将继续处理未完成的译文。`,
        retryable: false,
      });
    }
    // Restore unfinished jobs in document order; old viewport-only hints are discarded.
    const jobs = this.store.getJobsByStatus('queued', 'running');
    this.store.transaction(() => {
      for (const job of jobs) {
        const generation = this.generations.get(job.nodeId) ?? 0;
        const block = this.blocks.get(job.nodeId);
        const active = this.activeRevisions.get(job.nodeId);
        const hasCurrent = active && this.store.getRevision(active)?.generation === generation;
        if (job.kind !== 'translate' || job.origin !== 'explicit' || job.generation !== generation || !block || hasCurrent) {
          this.store.updateJob(job.jobId, { status: 'cancelled' });
          continue;
        }
        const priority: TranslationPriority = 'background';
        if (job.status === 'running') this.store.updateJob(job.jobId, { status: 'queued' });
        this.queue.add({ jobId: job.jobId, nodeId: job.nodeId, generation, priority, origin: 'explicit', pageIndex: block.pageIndex, order: block.order });
        this.states.set(job.nodeId, 'pending');
      }
      if (this.translateAll) for (const block of this.blocks.values()) this.enqueue(block.id, 'background', 'explicit');
    });
    this.pump();
  }
}

function retryDelay(job: QueuedJob, error: ModelError): number {
  if (error.retryAfterMs !== undefined) return Math.min(error.retryAfterMs, 60_000);
  const base = error.code === 'rate_limit' ? 4000 : 1500;
  return Math.min(30_000, base * (1 + Math.random() * 0.5)) + 100 * (job.order % 10);
}

