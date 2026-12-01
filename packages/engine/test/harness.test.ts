/**
 * Harness tests: a fake document source and a scripted model drive the
 * real session, store and protocol, end to end, without PDF parsing or
 * network access.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  segmentsText,
  type Block,
  type CommandResultValue,
  type DocumentSnapshot,
  type EngineCommand,
  type EngineMessage,
  type EventEnvelope,
  type EvidenceRenderInput,
  type RenderedEvidence,
} from '@babelpaper/core';
import { DocumentHarness, type EngineConfig, type HarnessClient } from '../src/harness/DocumentHarness';
import type { DocumentLoader } from '../src/pdf/source';
import { FakeModelDriver, fakeOutput, type FakeModelOptions } from '../src/providers/FakeModelDriver';
import type { ModelDriver } from '../src/providers/ModelDriver';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { fakeTranslation } from '../src/providers/FakeModelDriver';

const PAGES: Array<Array<Omit<Block, 'id' | 'order' | 'pageIndex' | 'lines' | 'fontSize' | 'bbox'>>> = [
  [
    { kind: 'title', sourceText: 'A Paper About Residual Learning' },
    { kind: 'heading', sourceText: '1. Introduction', level: 1 },
    { kind: 'paragraph', sourceText: 'Deep networks [1] are hard to train. We address this (see Fig. 1). It works.' },
    { kind: 'figure', sourceText: '', label: 'Figure 1' },
    { kind: 'caption', sourceText: 'Figure 1. A residual block. It adds the input.', label: 'Figure 1' },
  ],
  [
    { kind: 'paragraph', sourceText: 'Results improve with depth [2, 3]. Training is stable.' },
    { kind: 'reference', sourceText: '[1] Someone. A paper. 2015.' },
  ],
];

/** A source that "analyses" the fixture pages. */
function fixtureLoader(opts: { pageDelay?: number; failPage?: number } = {}): DocumentLoader {
  return {
    async load(_data, fileName) {
      return {
        title: fileName.replace(/\.pdf$/, ''),
        pages: PAGES.map((_, index) => ({ index, width: 600, height: 800 })),
        async analyzePage(pageIndex, state) {
          if (opts.pageDelay) await new Promise((r) => setTimeout(r, opts.pageDelay));
          if (pageIndex === opts.failPage) throw new Error('boom');
          const blocks: Block[] = PAGES[pageIndex]!.map((b, i) => ({
            ...b,
            id: `p${pageIndex}-b${i}`,
            pageIndex,
            order: state.nextOrder++,
            bbox: [50, 50 + i * 60, 550, 100 + i * 60],
            lines: [],
            fontSize: 10,
          }));
          const figure = blocks.find((b) => b.kind === 'figure');
          for (const b of blocks) if (b.kind === 'caption' && figure) b.captionOf = figure.id;
          for (const b of blocks) if (b.kind === 'reference') state.references.push({ key: '1', nodeId: b.id, text: b.sourceText });
          return blocks;
        },
        async close() {},
      };
    },
  };
}

class TestClient implements HarnessClient {
  messages: EngineMessage[] = [];
  send(message: EngineMessage): void {
    this.messages.push(message);
  }
  get events(): EventEnvelope[] {
    return this.messages.flatMap((m) => (m.kind === 'event' ? [m.envelope] : []));
  }
  ofType<T extends EventEnvelope['event']['type']>(type: T) {
    return this.events.filter((e) => e.event.type === type).map((e) => e.event as Extract<EventEnvelope['event'], { type: T }>);
  }
}

const dirs: string[] = [];
const harnesses: DocumentHarness[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(
  options: { model?: FakeModelOptions; driver?: () => Promise<ModelDriver>; loader?: DocumentLoader; dir?: string; config?: Partial<EngineConfig>;
    renderEvidence?: (input: EvidenceRenderInput, signal: AbortSignal) => Promise<RenderedEvidence> } = {},
) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'babel-test-'));
  if (!options.dir) dirs.push(dir);
  const fake = new FakeModelDriver(options.model);
  const harness = new DocumentHarness({
    projectsDir: dir,
    loader: options.loader ?? fixtureLoader(),
    driverFactory: options.driver ?? (async () => fake),
    renderEvidence: options.renderEvidence,
  });
  harness.configure({ profile: null, concurrency: 2, ...options.config });
  harnesses.push(harness);
  const client = new TestClient();
  let n = 0;
  const run = async (command: EngineCommand): Promise<CommandResultValue | undefined> => {
    const result = await harness.dispatch({ protocolVersion: PROTOCOL_VERSION, requestId: `r${n++}`, command }, client);
    if (!result.ok) throw new Error(`${result.error?.code}: ${result.error?.message}`);
    return result.value;
  };
  return { dir, harness, client, fake, run };
}

const PDF = new Uint8Array([37, 80, 68, 70, 1, 2, 3]);

async function waitFor<T>(fn: () => T | undefined | false, timeout = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function openAndSubscribe(ctx: ReturnType<typeof setup>) {
  const opened = await ctx.run({ type: 'openDocument', name: 'paper.pdf', data: PDF });
  const docId = opened?.type === 'opened' ? opened.doc.docId : '';
  await ctx.run({ type: 'subscribe', docId, afterSeq: 0 });
  await waitFor(() => ctx.client.ofType('documentAnalyzed').length > 0);
  return docId;
}

async function snapshot(ctx: ReturnType<typeof setup>, docId: string): Promise<DocumentSnapshot> {
  const value = await ctx.run({ type: 'getSnapshot', docId });
  if (value?.type !== 'snapshot') throw new Error('no snapshot');
  return value.snapshot;
}

function translatable(snap: DocumentSnapshot): Block[] {
  return snap.pageBlocks.flatMap((b) => b ?? []).filter((b) => ['title', 'heading', 'paragraph', 'caption'].includes(b.kind));
}

describe('DocumentHarness', () => {
  it.each([1, 2, 999])('preserves an unfinished project from parser version %s, including its annotation and translation', async (version) => {
    const first = setup({ loader: fixtureLoader({ failPage: 1 }) });
    const opened = await first.run({ type: 'openDocument', name: 'paper.pdf', data: PDF });
    expect(opened?.type).toBe('opened');
    const docId = opened?.type === 'opened' ? opened.doc.docId : '';
    await first.run({ type: 'subscribe', docId, afterSeq: 0 });
    await waitFor(() => first.client.ofType('error').some((e) => e.code === 'parse'));
    const block = translatable(await snapshot(first, docId))[0]!;
    await first.run({ type: 'requestTranslation', docId, nodeIds: [block.id], priority: 'background' });
    await waitFor(() => first.client.ofType('blockCommitted').length === 1);
    const annotation = { id: 'legacy-note', kind: 'highlight' as const, color: 'yellow' as const, side: 'source' as const,
      nodeId: block.id, span: [0, 4] as const, quote: block.sourceText.slice(0, 4), createdAt: new Date().toISOString() };
    await first.run({ type: 'saveAnnotation', docId, annotation });
    await first.run({ type: 'cancel', docId });
    await first.harness.close();
    const path = join(first.dir, `${docId}.babel`);
    const legacy = new DatabaseSync(path); legacy.prepare('UPDATE project SET analyzer_version = ?').run(version); legacy.close();
    const second = setup({ dir: first.dir });
    if (version === 1 || version === 2) {
      await second.run({ type: 'openDocument', name: 'renamed.pdf', data: PDF });
      await second.run({ type: 'subscribe', docId, afterSeq: 0 });
      await waitFor(() => second.client.ofType('documentAnalyzed').length > 0);
      const restored = await snapshot(second, docId);
      expect(restored.annotations).toEqual([annotation]);
      expect(restored.translations[block.id]?.state).toBe('committed');
      expect(restored.activity?.paused).toBe('user');
      expect(restored.pageBlocks[0]![0]!.id).toBe(block.id);
    } else {
      await expect(second.run({ type: 'openDocument', name: 'paper.pdf', data: PDF })).rejects.toThrow('解析版本');
      const preserved = new DatabaseSync(path);
      expect(preserved.prepare('SELECT count(*) AS n FROM annotations').get()).toEqual({ n: 1 }); preserved.close();
    }
  });
  it('keeps a long paragraph in one bounded request and commits each sentence once in order', async () => {
    const base = fixtureLoader();
    const source = Array.from({ length: 6 }, (_, i) => `Sentence ${i + 1} describes a detailed experiment with neural representations and carefully preserved academic document structure.`).join(' ');
    const loader: DocumentLoader = { async load(data, name) {
      const opened = await base.load(data, name);
      return { ...opened, async analyzePage(page, state) {
        const blocks = await opened.analyzePage(page, state);
        return blocks.map((b) => b.kind === 'paragraph' && page === 0 ? { ...b, sourceText: source } : b);
      } };
    } };
    const calls: Array<{ ids: string[]; prompt: string }> = [];
    const ctx = setup({ loader, model: { respond(sentences, request) {
      calls.push({ ids: sentences.map((s) => s.sentenceId), prompt: request.user });
    } } });
    const docId = await openAndSubscribe(ctx);
    const b = translatable(await snapshot(ctx, docId)).find((b) => b.kind === 'paragraph')!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [b.id], priority: 'background' });
    await waitFor(() => ctx.client.ofType('blockCommitted').length === 1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.ids).toEqual(['s0', 's1', 's2', 's3', 's4', 's5']);
    expect(calls.flatMap((c) => c.ids)).toEqual(['s0', 's1', 's2', 's3', 's4', 's5']);
    expect((await snapshot(ctx, docId)).translations[b.id]!.segments).toHaveLength(6);
  });
  it('pauses between requests inside a partially translated block and resumes only the missing sentences', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const sources: string[][] = [];
    const ctx = setup({ config: { concurrency: 1 }, model: { respond: (sentences, _call, index) => {
      sources.push(sentences.map((s) => s.sentenceId));
      return index === 0 ? { wait: hold, text: fakeOutput(sentences.slice(0, 1)), stopReason: 'length' } : undefined;
    } } });
    const docId = await openAndSubscribe(ctx);
    const b = translatable(await snapshot(ctx, docId)).find((b) => b.kind === 'paragraph')!;
    try {
      await ctx.run({ type: 'requestTranslation', docId, nodeIds: [b.id], priority: 'visible' });
      await waitFor(() => ctx.fake.calls === 1);
      await ctx.run({ type: 'cancel', docId });
    } finally { release(); }
    await waitFor(() => ctx.client.ofType('sessionActivity').some((e) => e.activity.paused === 'user' && !e.activity.requests.length));
    const paused = await snapshot(ctx, docId);
    expect(paused.translations[b.id]!.segments).toHaveLength(1);
    expect(ctx.fake.calls).toBe(1);
    await ctx.run({ type: 'resume', docId });
    await waitFor(() => ctx.client.ofType('blockCommitted').length === 1);
    expect(sources[1]).not.toContain(sources[0]![0]);
  });

  it('keeps a user pause across scrolling, settings changes and restart, then resumes queued work', async () => {
    const first = setup({ model: { latencyMs: 30 }, config: { concurrency: 1 } });
    const docId = await openAndSubscribe(first);
    const ids = translatable(await snapshot(first, docId)).map((b) => b.id);
    await first.run({ type: 'requestTranslation', docId, nodeIds: ids, priority: 'background' });
    await waitFor(() => first.fake.calls === 1);
    await first.run({ type: 'cancel', docId });
    await first.run({ type: 'reprioritize', docId, visible: ids.slice(-1), nearby: ids });
    first.harness.configure({ profile: null, concurrency: 2 });
    await waitFor(() => first.client.ofType('sessionActivity').some((e) => e.activity.paused === 'user' && !e.activity.requests.length));
    expect(first.fake.calls).toBe(1);
    expect((await snapshot(first, docId)).activity).toMatchObject({ paused: 'user', queued: ids.length - 1, requests: [] });
    await first.harness.close();
    const second = setup({ dir: first.dir });
    await second.run({ type: 'openDocument', name: 'renamed.pdf', data: PDF });
    await second.run({ type: 'subscribe', docId, afterSeq: 0 });
    expect((await snapshot(second, docId)).activity?.paused).toBe('user');
    expect(second.fake.calls).toBe(0);
    await second.run({ type: 'resume', docId });
    await waitFor(() => second.client.ofType('sessionActivity').some((e) => !e.activity.paused && !e.activity.requests.length && !e.activity.queued));
    expect(Object.values((await snapshot(second, docId)).translations).filter((t) => t.state === 'committed')).toHaveLength(ids.length);
    expect(second.fake.calls).toBe(ids.length - 1);
  });

  it('commits a later parallel block immediately and fills the free slot without waiting for the first block', async () => {
    const releases: Array<() => void> = [];
    const ctx = setup({ config: { concurrency: 4 }, model: { respond: () => ({
      wait: new Promise<void>((resolve) => { releases.push(resolve); }),
    }) } });
    const docId = await openAndSubscribe(ctx);
    const ids = translatable(await snapshot(ctx, docId)).map((b) => b.id);
    try {
      await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
      await waitFor(() => ctx.fake.calls === 4);
      expect((await snapshot(ctx, docId)).activity?.requests).toHaveLength(4);
      releases[1]!();
      await waitFor(() => ctx.client.ofType('blockCommitted').length === 1 && ctx.fake.calls === 5);
      expect(ctx.client.ofType('blockCommitted')[0]!.nodeId).toBe(ids[1]);
      expect((await snapshot(ctx, docId)).activity?.requests).toHaveLength(4);
      expect(ctx.client.ofType('translationStarted').map((e) => e.nodeId)).toEqual(ids);
    } finally { releases.forEach((release) => release()); }
    await waitFor(() => ctx.client.ofType('blockCommitted').length === ids.length);
  });

  it.each([1, 3])('keeps document order with concurrency %i while pages are repeatedly changed', async (concurrency) => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const ctx = setup({ config: { concurrency }, model: { respond: () => ({ wait: hold }) } });
    const docId = await openAndSubscribe(ctx);
    const ids = translatable(await snapshot(ctx, docId)).map((b) => b.id);
    try {
      await ctx.run({ type: 'cancel', docId });
      // A legacy high-priority request for the last page must not jump the queue.
      await ctx.run({ type: 'requestTranslation', docId, nodeIds: [ids.at(-1)!], priority: 'visible' });
      await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
      await ctx.run({ type: 'resume', docId });
      await waitFor(() => ctx.fake.calls === concurrency);
      expect(ctx.client.ofType('translationStarted').map((e) => e.nodeId)).toEqual(ids.slice(0, concurrency));
      for (const visible of [ids.slice(-1), [], ids.slice(1, 3), ids.slice(0, 1)]) {
        await ctx.run({ type: 'reprioritize', docId, visible, nearby: ids.slice(-2) });
      }
      await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
      expect((await snapshot(ctx, docId)).activity?.queued).toBe(ids.length - concurrency);
    } finally { release(); }
    await waitFor(() => ctx.client.ofType('blockCommitted').length === ids.length);
    expect(ctx.client.ofType('translationStarted').map((e) => e.nodeId)).toEqual(ids);
    expect(ctx.fake.calls).toBe(ids.length);
  });

  it('includes pages parsed after the full-document request without further viewport messages', async () => {
    const ctx = setup({ config: { concurrency: 1 }, loader: fixtureLoader({ pageDelay: 40 }) });
    const opened = await ctx.run({ type: 'openDocument', name: 'paper.pdf', data: PDF });
    const docId = opened?.type === 'opened' ? opened.doc.docId : '';
    await ctx.run({ type: 'subscribe', docId, afterSeq: 0 });
    expect((await snapshot(ctx, docId)).analyzed).toBe(false);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => ctx.client.ofType('documentAnalyzed').length > 0);
    const ids = translatable(await snapshot(ctx, docId)).map((b) => b.id);
    await waitFor(() => ctx.client.ofType('blockCommitted').length === ids.length);
    expect(ctx.client.ofType('translationStarted').map((e) => e.nodeId)).toEqual(ids);
  });

  it('restores whole-document intent after interrupted analysis and skips completed pages', async () => {
    const first = setup({ loader: fixtureLoader({ failPage: 1 }), config: { concurrency: 1 } });
    const opened = await first.run({ type: 'openDocument', name: 'paper.pdf', data: PDF });
    const docId = opened?.type === 'opened' ? opened.doc.docId : '';
    await first.run({ type: 'subscribe', docId, afterSeq: 0 });
    await waitFor(() => first.client.ofType('error').some((e) => e.code === 'parse'));
    const firstPageIds = translatable(await snapshot(first, docId)).map((b) => b.id);
    await first.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => first.client.ofType('blockCommitted').length === firstPageIds.length);
    await first.harness.close();
    const second = setup({ dir: first.dir, config: { concurrency: 1 } });
    await second.run({ type: 'openDocument', name: 'renamed.pdf', data: PDF });
    await second.run({ type: 'subscribe', docId, afterSeq: 0 });
    await waitFor(() => second.client.ofType('blockCommitted').some((e) => !firstPageIds.includes(e.nodeId)));
    const restored = await snapshot(second, docId);
    expect(restored.analyzed).toBe(true);
    expect(Object.values(restored.translations).every((t) => t.state === 'committed')).toBe(true);
    expect(second.fake.calls).toBe(1);
    expect(second.client.ofType('sessionActivity').flatMap((e) => e.activity.requests).some((r) => firstPageIds.includes(r.nodeId))).toBe(false);
  });

  it('reports first-response, partial-sentence and committed-sentence phases separately', async () => {
    const ctx = setup({ model: { latencyMs: 30, charsPerSecond: 1500 }, config: { concurrency: 1 } });
    const docId = await openAndSubscribe(ctx);
    const b = translatable(await snapshot(ctx, docId)).find((b) => b.kind === 'paragraph')!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [b.id], priority: 'visible' });
    await waitFor(() => ctx.client.ofType('blockCommitted').length === 1);
    const phases = ctx.client.ofType('sessionActivity').flatMap((e) => e.activity.requests.map((r) => r.phase));
    expect(phases).toContain('waiting'); expect(phases).toContain('receiving'); expect(phases).toContain('streaming');
  });

  it('persists annotations and terminology in the same project after a rename/restart', async () => {
    const ctx = setup();
    const docId = await openAndSubscribe(ctx);
    const b = translatable(await snapshot(ctx, docId))[0]!;
    const annotation = { id: 'note1', kind: 'note' as const, color: 'yellow' as const, side: 'source' as const,
      nodeId: b.id, span: [0, 7] as const, quote: b.sourceText.slice(0, 7), note: 'check this', createdAt: new Date().toISOString() };
    await ctx.run({ type: 'saveAnnotation', docId, annotation });
    await ctx.run({ type: 'saveGlossaryEntry', docId, entry: { id: 'g1', source: ' Residual Learning ', target: '残差学习' } });
    const before = await snapshot(ctx, docId);
    expect(before.annotations).toEqual([annotation]);
    expect(before.glossary[0]!.source).toBe('Residual Learning');
    await ctx.harness.close();
    const reopened = setup({ dir: ctx.dir });
    await reopened.run({ type: 'openDocument', name: 'renamed.pdf', data: PDF });
    const restored = await snapshot(reopened, docId);
    expect(restored.annotations).toEqual(before.annotations);
    expect(restored.glossary).toEqual(before.glossary);
    await reopened.run({ type: 'deleteAnnotation', docId, annotationId: 'note1' });
    await reopened.run({ type: 'deleteGlossaryEntry', docId, entryId: 'g1' });
    expect((await snapshot(reopened, docId)).annotations).toEqual([]);
    expect((await snapshot(reopened, docId)).glossary).toEqual([]);
  });

  it('validates annotation spans and prevents duplicate terminology', async () => {
    const ctx = setup(); const docId = await openAndSubscribe(ctx);
    const b = translatable(await snapshot(ctx, docId))[0]!;
    await expect(ctx.run({ type: 'saveAnnotation', docId, annotation: { id: 'bad', kind: 'highlight', color: 'yellow',
      side: 'source', nodeId: b.id, span: [0, 10000], quote: '', createdAt: new Date().toISOString() } })).rejects.toThrow('范围');
    await ctx.run({ type: 'saveGlossaryEntry', docId, entry: { id: 'g1', source: 'networks', target: '网络' } });
    await expect(ctx.run({ type: 'saveGlossaryEntry', docId, entry: { id: 'g2', source: 'NETWORKS', target: '网路' } })).rejects.toThrow('已经存在');
    await expect(ctx.run({ type: 'saveGlossaryEntry', docId, entry: { id: 'g2', source: '⟦C1⟧', target: 'x' } })).rejects.toThrow('保留符号');
  });

  it('uses fixed terminology and reanchors target notes on a completed replacement', async () => {
    const ctx = setup({ model: { latencyMs: 20 } }); const docId = await openAndSubscribe(ctx);
    const b = translatable(await snapshot(ctx, docId)).find((b) => b.sourceText.startsWith('Deep networks'))!;
    await ctx.run({ type: 'saveGlossaryEntry', docId, entry: { id: 'g1', source: 'Deep networks', target: '深度网络' } });
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [b.id], priority: 'visible' });
    const original = await waitFor(() => ctx.client.ofType('blockCommitted').find((e) => e.nodeId === b.id));
    expect(segmentsText(original.segments)).toContain('深度网络');
    await ctx.run({ type: 'saveAnnotation', docId, annotation: { id: 'target-note', kind: 'note', color: 'blue', side: 'target',
      nodeId: b.id, span: [0, 4], quote: '深度网络', revisionId: original.revisionId, createdAt: new Date().toISOString() } });
    await ctx.run({ type: 'saveGlossaryEntry', docId, entry: { id: 'g1', source: 'Deep networks', target: '深层神经网络' } });
    await ctx.run({ type: 'retranslate', docId, nodeId: b.id });
    const during = await snapshot(ctx, docId);
    expect(during.translations[b.id]!.segments).toEqual(original.segments);
    const replacement = await waitFor(() => ctx.client.ofType('blockCommitted').filter((e) => e.nodeId === b.id)[1]);
    const after = await snapshot(ctx, docId);
    expect(segmentsText(replacement.segments)).toContain('深层神经网络');
    expect(after.annotations[0]).toMatchObject({ sourceSpan: [0, 36], revisionId: replacement.revisionId, reanchored: true,
      span: [0, segmentsText([replacement.segments[0]!]).length] });
    expect(after.annotations[0]!.quote).toBe('深度网络');
  });

  it('resumes an interrupted explicit replacement while retaining the previous active revision', async () => {
    const ctx = setup({ model: { latencyMs: 50 } }); const docId = await openAndSubscribe(ctx);
    const b = translatable(await snapshot(ctx, docId)).find((b) => b.kind === 'heading')!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [b.id], priority: 'visible' });
    const active = await waitFor(() => ctx.client.ofType('blockCommitted')[0]);
    // Slowed offline output allows closing after the candidate has opened.
    ctx.harness.configure({ profile: null, concurrency: 1 });
    await ctx.run({ type: 'retranslate', docId, nodeId: b.id });
    await waitFor(() => ctx.fake.calls === 2);
    await ctx.harness.close();
    const reopened = setup({ dir: ctx.dir, model: { latencyMs: 20 } });
    await reopened.run({ type: 'openDocument', name: 'paper.pdf', data: PDF });
    const restored = await snapshot(reopened, docId);
    expect(restored.translations[b.id]!.segments).toEqual(active.segments);
    await reopened.run({ type: 'subscribe', docId, afterSeq: restored.seq });
    const replacement = await waitFor(() => reopened.client.ofType('blockCommitted').find((e) => e.nodeId === b.id));
    expect(replacement.revisionId).not.toBe(active.revisionId);
  });

  it('automatically optimizes every page in both modes after the final parallel translation, without viewport requests', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const layoutCalls: Array<{ page: string; mode: string }> = [];
    const ctx = setup({ config: { concurrency: 3, layoutEnabled: true }, model: { respond: (_sentences, call) => {
      if (call.user.startsWith('{"task":"targetLayout"')) {
        expect(ctx.client.ofType('blockCommitted')).toHaveLength(5);
        const input = JSON.parse(call.user);
        layoutCalls.push({ page: input.blocks[0].label ?? 'second-page', mode: input.mode });
        return { text: '{"rules":[]}' };
      }
      return { wait: hold };
    } } });
    const docId = await openAndSubscribe(ctx);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => ctx.fake.calls === 3);
    expect(layoutCalls).toEqual([]);
    release();
    await waitFor(() => ctx.client.ofType('targetLayoutReady').length === 4);
    expect(ctx.client.ofType('targetLayoutReady').map((e) => [e.plan.pageIndex, e.plan.mode])).toEqual([
      [0, 'faithful'], [0, 'reading'], [1, 'faithful'], [1, 'reading'],
    ]);
    expect(layoutCalls).toHaveLength(4);
    await ctx.harness.close();
    const reopened = setup({ dir: ctx.dir, config: { layoutEnabled: true } });
    await reopened.run({ type: 'openDocument', name: 'paper.pdf', data: PDF });
    expect((await snapshot(reopened, docId)).targetLayouts).toHaveLength(4);
    expect(reopened.fake.calls).toBe(0);

    await reopened.run({ type: 'subscribe', docId, afterSeq: (await snapshot(reopened, docId)).seq });
    const block = translatable(await snapshot(reopened, docId)).find((b) => b.pageIndex === 1)!;
    await reopened.run({ type: 'retranslate', docId, nodeId: block.id });
    await waitFor(() => reopened.client.ofType('targetLayoutReady').length === 2);
    expect(reopened.client.ofType('targetLayoutReady').every((e) => e.plan.pageIndex === 1)).toBe(true);
    expect(reopened.fake.calls).toBe(3); // One replacement and only the two affected layouts.
  });

  it('fills missing full-document layouts on recovery and respects pause and the disabled setting', async () => {
    const first = setup({ config: { layoutEnabled: false } });
    const docId = await openAndSubscribe(first);
    await first.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => first.client.ofType('blockCommitted').length === 5);
    expect(first.client.ofType('targetLayoutReady')).toEqual([]);
    await first.run({ type: 'cancel', docId });
    await first.harness.close();
    const second = setup({ dir: first.dir, config: { layoutEnabled: true } });
    await second.run({ type: 'openDocument', name: 'paper.pdf', data: PDF });
    await second.run({ type: 'subscribe', docId, afterSeq: 0 });
    expect(second.fake.calls).toBe(0);
    await second.run({ type: 'resume', docId });
    await waitFor(() => second.client.ofType('targetLayoutReady').length === 4);
    expect(second.fake.calls).toBe(4);
    await second.harness.close();
    const third = setup({ dir: first.dir, config: { layoutEnabled: true } });
    await third.run({ type: 'openDocument', name: 'paper.pdf', data: PDF });
    expect((await snapshot(third, docId)).targetLayouts).toHaveLength(4);
    expect(third.fake.calls).toBe(0);
  });

  it('continues the automatic layout pass after a rejected page plan, keeping translations and annotations', async () => {
    const ctx = setup({ config: { layoutEnabled: true }, model: { respond: (_sentences, call) => {
      if (!call.user.startsWith('{"task":"targetLayout"')) return;
      const input = JSON.parse(call.user);
      return input.blocks[0].kind === 'title' ? { text: '{"rules":[{"nodeId":"invented","gapBefore":999}]}' } : undefined;
    } } });
    const docId = await openAndSubscribe(ctx);
    const block = translatable(await snapshot(ctx, docId))[0]!;
    const annotation = { id: 'full-layout-note', kind: 'note' as const, color: 'yellow' as const, side: 'source' as const,
      nodeId: block.id, span: [0, 4] as const, quote: block.sourceText.slice(0, 4), note: '保留批注', createdAt: new Date().toISOString() };
    await ctx.run({ type: 'saveAnnotation', docId, annotation });
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => ctx.client.ofType('targetLayoutReady').length === 2);
    const snap = await snapshot(ctx, docId);
    expect(ctx.client.ofType('error').filter((e) => e.message.includes('模型排版未应用'))).toHaveLength(2);
    expect(snap.targetLayouts?.every((plan) => plan.pageIndex === 1)).toBe(true);
    expect(translatable(snap).every((b) => snap.translations[b.id]?.state === 'committed')).toBe(true);
    expect(snap.annotations).toEqual([annotation]);
    expect(ctx.fake.calls).toBe(9);
  });

  it('plans target typography only once per complete page revision and restores the plan', async () => {
    const ctx = setup({ config: { layoutEnabled: true }, model: { respond: (_s, call) => {
      if (!call.user.startsWith('{"task":"targetLayout"')) return;
      const input = JSON.parse(call.user);
      return { text: JSON.stringify({ rules: [{ nodeId: input.blocks[0].nodeId, preferredFontScale: 1, lineHeight: 1.4, gapBefore: 4 }] }) };
    }} });
    const docId = await openAndSubscribe(ctx);
    const blocks = translatable(await snapshot(ctx, docId)).filter((b) => b.pageIndex === 0);
    await ctx.run({ type: 'requestTargetLayout', docId, pageIndex: 0, mode: 'faithful' });
    expect(ctx.fake.calls).toBe(0);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: blocks.map((b) => b.id), priority: 'visible' });
    await waitFor(() => ctx.client.ofType('blockCommitted').length === blocks.length);
    await ctx.run({ type: 'requestTargetLayout', docId, pageIndex: 0, mode: 'faithful' });
    const plan = await waitFor(() => ctx.client.ofType('targetLayoutReady')[0]);
    const count = ctx.fake.calls;
    await ctx.run({ type: 'requestTargetLayout', docId, pageIndex: 0, mode: 'faithful' });
    expect(ctx.fake.calls).toBe(count);
    expect(plan.plan.rules[0]).toMatchObject({ gapBefore: 4 });
    await ctx.harness.close();
    const reopened = setup({ dir: ctx.dir, config: { layoutEnabled: true } });
    await reopened.run({ type: 'openDocument', name: 'paper.pdf', data: PDF });
    expect((await snapshot(reopened, docId)).targetLayouts).toEqual([plan.plan]);
    await reopened.run({ type: 'requestTargetLayout', docId, pageIndex: 0, mode: 'faithful' });
    expect(reopened.fake.calls).toBe(0);
  });

  it('does not activate invalid model typography and still records its tokens', async () => {
    const ctx = setup({ config: { layoutEnabled: true }, model: { respond: (_s, call) =>
      call.user.startsWith('{"task":"targetLayout"') ? { text: '{"rules":[{"nodeId":"invented","gapBefore":999}]}' } : undefined } });
    const docId = await openAndSubscribe(ctx);
    const ids = translatable(await snapshot(ctx, docId)).filter((b) => b.pageIndex === 0).map((b) => b.id);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: ids, priority: 'visible' });
    await waitFor(() => ctx.client.ofType('blockCommitted').length === ids.length);
    const before = (await snapshot(ctx, docId)).usage;
    await ctx.run({ type: 'requestTargetLayout', docId, pageIndex: 0, mode: 'faithful' });
    await waitFor(() => ctx.client.ofType('error').some((e) => e.message.includes('模型排版未应用')));
    const after = await snapshot(ctx, docId);
    expect(after.targetLayouts).toEqual([]);
    expect(after.usage.inputTokens).toBeGreaterThan(before.inputTokens);
  });

  it('repairs uncertain source metadata with an image, while preserving native text and coordinates', async () => {
    const loader: DocumentLoader = { async load(data, name) {
      const source = await fixtureLoader().load(data, name);
      return { ...source, previewPage: async () => ({ data: 'mock-png', mimeType: 'image/png' }),
        async analyzePage(index, state) { const blocks = await source.analyzePage(index, state);
          if (index === 0) for (const b of blocks) if (b.kind === 'caption') delete b.captionOf;
          return blocks;
        } };
    } };
    const ctx = setup({ loader, config: { sourceRepairEnabled: true }, model: { respond: (_s, call) => {
      if (!call.user.startsWith('{"task":"sourceLayout"')) return;
      expect(call.images).toHaveLength(1);
      const input = JSON.parse(call.user);
      return { text: JSON.stringify({ readingOrder: input.blocks.map((b: { nodeId: string }) => b.nodeId), kinds: [],
        captionLinks: [{ captionId: input.blocks.find((b: { kind: string }) => b.kind === 'caption').nodeId,
          figureId: input.blocks.find((b: { kind: string }) => b.kind === 'figure').nodeId }] }) };
    }} });
    const docId = await openAndSubscribe(ctx); const snap = await snapshot(ctx, docId);
    const caption = snap.pageBlocks[0]!.find((b) => b.kind === 'caption')!;
    expect(caption.sourceText).toBe(PAGES[0]![4]!.sourceText);
    expect(caption.bbox).toEqual([50, 290, 550, 340]);
    expect(caption.captionOf).toBe(snap.pageBlocks[0]!.find((b) => b.kind === 'figure')!.id);
    expect(snap.pageQualities[0]!.state).toBe('verified');
    expect(ctx.fake.calls).toBe(1);
  });

  it('analyses pages into blocks with stable ids and persisted events', async () => {
    const ctx = setup();
    const docId = await openAndSubscribe(ctx);
    const pages = ctx.client.ofType('pageLayoutReady');
    expect(pages.map((p) => p.pageIndex)).toEqual([0, 1]);
    const blocks = pages.flatMap((p) => p.blocks);
    expect(blocks.every((b) => /^[0-9a-f-]{36}$/.test(b.id))).toBe(true);
    const caption = blocks.find((b) => b.kind === 'caption')!;
    expect(caption.captionOf).toBe(blocks.find((b) => b.kind === 'figure')!.id);
    const analyzed = ctx.client.ofType('documentAnalyzed')[0]!;
    expect(analyzed.references[0]!.nodeId).toBe(blocks.find((b) => b.kind === 'reference')!.id);
    expect(analyzed.outline.map((o) => o.title)).toEqual(['1. Introduction']);
    // Persisted events have dense sequence numbers.
    const seqs = ctx.client.events.filter((e) => !e.transient).map((e) => e.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    expect((await snapshot(ctx, docId)).seq).toBe(seqs[seqs.length - 1]);
  });

  it('translates requested blocks sentence by sentence and keeps citations structured', async () => {
    const ctx = setup();
    const docId = await openAndSubscribe(ctx);
    const snap = await snapshot(ctx, docId);
    const paragraph = translatable(snap).find((b) => b.sourceText.startsWith('Deep networks'))!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [paragraph.id], priority: 'visible' });
    const committed = await waitFor(() => ctx.client.ofType('blockCommitted').find((e) => e.nodeId === paragraph.id));

    expect(committed.segments.map((s) => s.sentenceId)).toEqual(['s0', 's1', 's2']);
    expect(committed.segments.map((s) => s.sourceRange)).toEqual([
      [0, 36],
      [37, 66],
      [67, 76],
    ]);
    const inlines = committed.segments.flatMap((s) => s.inlines);
    expect(inlines.find((i) => i.type === 'citation')).toEqual({ type: 'citation', keys: ['1'], display: '[1]' });
    const figure = snap.pageBlocks[0]!.find((b) => b.kind === 'figure')!;
    expect(inlines.find((i) => i.type === 'figureRef')).toEqual({ type: 'figureRef', target: figure.id, display: '图 1' });

    // Sentences streamed before the block was activated, in order, under one revision.
    const segments = ctx.client.ofType('segmentCommitted').filter((e) => e.nodeId === paragraph.id);
    expect(segments.map((e) => e.segment.sentenceId)).toEqual(['s0', 's1', 's2']);
    expect(new Set(segments.map((e) => e.revisionId))).toEqual(new Set([committed.revisionId]));

    const after = await snapshot(ctx, docId);
    expect(after.translations[paragraph.id]!.state).toBe('committed');
    expect(segmentsText(after.translations[paragraph.id]!.segments)).toBe(segmentsText(committed.segments));
    expect(after.usage.inputTokens).toBeGreaterThan(0);
  });

  it('repairs only the sentences whose output failed validation', async () => {
    const ctx = setup({
      model: {
        respond: (sentences, _call, index) =>
          index === 0
            ? {
                // s1 loses its token; s0 and s2 are fine.
                text: sentences
                  .map((s) => JSON.stringify({ sentenceId: s.sentenceId, target: s.sentenceId === 's0' ? '深度网络 ⟦C1⟧ 难以训练。' : s.sentenceId === 's1' ? '我们解决了它。' : '有效。' }) + '\n')
                  .join(''),
              }
            : undefined,
      },
    });
    const docId = await openAndSubscribe(ctx);
    const paragraph = translatable(await snapshot(ctx, docId)).find((b) => b.sourceText.startsWith('Deep networks'))!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [paragraph.id], priority: 'visible' });
    const committed = await waitFor(() => ctx.client.ofType('blockCommitted').find((e) => e.nodeId === paragraph.id));
    expect(ctx.fake.calls).toBe(2);
    expect(committed.segments.map((s) => s.sentenceId)).toEqual(['s0', 's1', 's2']);
    expect(committed.segments[0]!.inlines.some((i) => i.type === 'citation')).toBe(true);
    expect(committed.segments[1]!.inlines.some((i) => i.type === 'figureRef')).toBe(true);
  });

  it('fails a block after repeated invalid output and lets the user retry', async () => {
    let broken = true;
    const ctx = setup({ model: { respond: (sentences) => (broken ? { text: sentences.map((s) => JSON.stringify({ sentenceId: s.sentenceId, target: '' }) + '\n').join('') } : undefined) } });
    const docId = await openAndSubscribe(ctx);
    const heading = translatable(await snapshot(ctx, docId)).find((b) => b.kind === 'heading')!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [heading.id], priority: 'visible' });
    await waitFor(() => ctx.client.ofType('blockState').find((e) => e.nodeId === heading.id && e.state === 'failed'));
    expect(ctx.fake.calls).toBe(4);
    broken = false;
    await ctx.run({ type: 'retranslate', docId, nodeId: heading.id });
    await waitFor(() => ctx.client.ofType('blockCommitted').find((e) => e.nodeId === heading.id));
  });

  it('asks for fewer sentences when output is cut off by the length limit', async () => {
    // Requests for more than one sentence end before any complete line, as when a model thinks at length.
    const ctx = setup({ model: { respond: (sentences) => (sentences.length > 1 ? { text: '{"sentenceId":"s0","tar', stopReason: 'length' } : undefined) } });
    const docId = await openAndSubscribe(ctx);
    const paragraph = translatable(await snapshot(ctx, docId)).find((b) => b.sourceText.startsWith('Deep networks'))!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [paragraph.id], priority: 'visible' });
    const committed = await waitFor(() => ctx.client.ofType('blockCommitted').find((e) => e.nodeId === paragraph.id));
    expect(committed.segments.map((s) => s.sentenceId)).toEqual(['s0', 's1', 's2']);
    expect(ctx.client.ofType('blockState').some((e) => e.nodeId === paragraph.id && e.state === 'failed')).toBe(false);
  });

  it('uses the translation profile budget independently from the layout profile', async () => {
    const fake = new FakeModelDriver();
    const requests: Array<{ maxOutputTokens: number; reasoningEffort?: string }> = [];
    const profile = { provider: 'stepfun' as const, model: 'step-5-preview', baseUrl: '', apiKey: 'test',
      executionLimits: { reasoningPolicy: 'fixed' as const, translationMaxOutputTokens: 64000, translationReasoningEffort: 'high' as const } };
    const ctx = setup({ config: { profile, layoutProfile: { ...profile,
      executionLimits: { translationMaxOutputTokens: 1024, translationReasoningEffort: 'low', reviewMaxOutputTokens: 24000 } } },
      driver: async () => ({ provider: fake.provider, model: fake.model, call: request => { requests.push(request); return fake.call(request); } }) });
    const docId = await openAndSubscribe(ctx);
    const heading = translatable(await snapshot(ctx, docId)).find(b => b.kind === 'heading')!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [heading.id], priority: 'visible' });
    await waitFor(() => ctx.client.ofType('blockCommitted').find(e => e.nodeId === heading.id));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ maxOutputTokens: 64000, reasoningEffort: 'high' });
  });

  it('retries transient errors and keeps sentences committed before the failure', async () => {
    const ctx = setup({
      model: {
        respond: (sentences, _call, index) =>
          index === 0
            ? {
                text: JSON.stringify({ sentenceId: sentences[0]!.sentenceId, target: '深度网络 ⟦C1⟧ 难以训练。' }) + '\n',
                stopReason: 'error',
                error: { code: 'network', message: 'socket hang up', retryable: true, retryAfterMs: 0 },
              }
            : undefined,
      },
    });
    const docId = await openAndSubscribe(ctx);
    const paragraph = translatable(await snapshot(ctx, docId)).find((b) => b.sourceText.startsWith('Deep networks'))!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [paragraph.id], priority: 'visible' });
    const committed = await waitFor(() => ctx.client.ofType('blockCommitted').find((e) => e.nodeId === paragraph.id));
    expect(committed.segments[0]!.inlines[0]).toEqual({ type: 'text', text: '深度网络 ' });
    expect(ctx.fake.calls).toBe(2);
    // The retry asked only for the two missing sentences.
    const segs = ctx.client.ofType('segmentCommitted').filter((e) => e.nodeId === paragraph.id);
    expect(segs.map((e) => e.segment.sentenceId)).toEqual(['s0', 's1', 's2']);
  });

  it('never lets a superseded request overwrite a retranslation', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const ctx = setup({ model: { respond: (_s, _c, index) => (index === 0 ? { wait: hold, text: '{"sentenceId":"s0","target":"旧译文"}\n' } : undefined) } });
    const docId = await openAndSubscribe(ctx);
    const heading = translatable(await snapshot(ctx, docId)).find((b) => b.kind === 'heading')!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [heading.id], priority: 'visible' });
    await waitFor(() => ctx.fake.calls === 1);
    await ctx.run({ type: 'retranslate', docId, nodeId: heading.id });
    const committed = await waitFor(() => ctx.client.ofType('blockCommitted').find((e) => e.nodeId === heading.id));
    release();
    await new Promise((r) => setTimeout(r, 30));
    const all = ctx.client.ofType('blockCommitted').filter((e) => e.nodeId === heading.id);
    expect(all).toHaveLength(1);
    expect(segmentsText(committed.segments)).not.toBe('旧译文');
    expect(ctx.client.ofType('segmentCommitted').some((e) => segmentsText([e.segment]) === '旧译文')).toBe(false);
  });

  it('cancel stops queued blocks but keeps finished ones', async () => {
    const ctx = setup({ model: { latencyMs: 20 }, config: { concurrency: 1 } });
    const docId = await openAndSubscribe(ctx);
    const ids = translatable(await snapshot(ctx, docId)).map((b) => b.id);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: ids, priority: 'background' });
    await waitFor(() => ctx.client.ofType('blockCommitted').length >= 1);
    await ctx.run({ type: 'cancel', docId });
    await new Promise((r) => setTimeout(r, 80));
    const done = ctx.client.ofType('blockCommitted').length;
    expect(done).toBeGreaterThanOrEqual(1);
    expect(done).toBeLessThan(ids.length);
    const snap = await snapshot(ctx, docId);
    expect(Object.values(snap.translations).filter((t) => t.state === 'committed')).toHaveLength(done);
    expect(Object.values(snap.translations).some((t) => t.state === 'translating')).toBe(false);
  });

  it.each(['auth', 'quota'] as const)('pauses on a provider %s error and resumes after it is resolved', async (code) => {
    let keyOk = false;
    const ctx = setup({
      model: { respond: () => (keyOk ? undefined : { text: '', stopReason: 'error', error: { code, message: code === 'auth' ? 'invalid x-api-key' : 'insufficient_quota', retryable: false } }) },
    });
    const docId = await openAndSubscribe(ctx);
    const ids = translatable(await snapshot(ctx, docId)).map((b) => b.id);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: ids, priority: 'background' });
    const notice = await waitFor(() => ctx.client.ofType('error').find((e) => e.code === code));
    expect(notice.retryable).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    // Paused after the first provider failures instead of failing every block.
    expect(ctx.fake.calls).toBeLessThanOrEqual(2);
    keyOk = true;
    await ctx.run({ type: 'resume', docId });
    await waitFor(() => ctx.client.ofType('blockCommitted').length === ids.length);
  });

  it('ignores a legacy monetary budget for translation and layout', async () => {
    // Runtime profiles from old installations may still contain this removed field.
    const legacy = { profile: null, concurrency: 1, budgetCny: 0.01, layoutEnabled: true };
    const ctx = setup({ config: legacy });
    const docId = await openAndSubscribe(ctx);
    const ids = translatable(await snapshot(ctx, docId)).map((b) => b.id);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: ids, priority: 'background' });
    await waitFor(() => ctx.client.ofType('blockCommitted').length === ids.length);
    await ctx.run({ type: 'requestTargetLayout', docId, pageIndex: 0, mode: 'faithful' });
    await waitFor(() => ctx.client.ofType('targetLayoutReady').some((e) => e.plan.pageIndex === 0 && e.plan.mode === 'faithful'));
    expect(ctx.client.ofType('error').filter((e) => e.code === 'quota')).toEqual([]);
    const snap = await snapshot(ctx, docId);
    expect(snap.activity?.paused).toBeNull();
    expect(snap.usage.inputTokens).toBeGreaterThan(0);
    expect(Object.keys(snap.usage).sort()).toEqual(['inputTokens', 'outputTokens']);
  });

  it('restores committed translations and resumes explicit work after a restart', async () => {
    const first = setup({ model: { latencyMs: 15 }, config: { concurrency: 1 } });
    const docId = await openAndSubscribe(first);
    const ids = translatable(await snapshot(first, docId)).map((b) => b.id);
    await first.run({ type: 'requestTranslation', docId, nodeIds: ids, priority: 'background' });
    await waitFor(() => first.client.ofType('blockCommitted').length >= 2);
    const before = await snapshot(first, docId);
    await first.harness.close();

    const second = setup({ dir: first.dir });
    const opened = await second.run({ type: 'openDocument', name: 'renamed.pdf', data: PDF });
    expect(opened?.type === 'opened' && opened.doc.docId).toBe(docId);
    const restored = await snapshot(second, docId);
    for (const [id, t] of Object.entries(before.translations)) {
      if (t.state === 'committed') expect(segmentsText(restored.translations[id]!.segments)).toBe(segmentsText(t.segments));
    }
    // Subscribing from the restored snapshot replays nothing old, then the remaining blocks finish.
    await second.run({ type: 'subscribe', docId, afterSeq: restored.seq });
    await waitFor(() => {
      const committed = new Set([
        ...Object.entries(restored.translations).filter(([, t]) => t.state === 'committed').map(([id]) => id),
        ...second.client.ofType('blockCommitted').map((e) => e.nodeId),
      ]);
      return ids.every((id) => committed.has(id));
    });
    expect(second.client.events.filter((e) => !e.transient).every((e) => e.seq > restored.seq)).toBe(true);
  });

  it('replays the outbox to a client that reconnects with an older sequence', async () => {
    const ctx = setup();
    const docId = await openAndSubscribe(ctx);
    const heading = translatable(await snapshot(ctx, docId)).find((b) => b.kind === 'heading')!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [heading.id], priority: 'visible' });
    await waitFor(() => ctx.client.ofType('blockCommitted').length === 1);

    const late = new TestClient();
    const result = await ctx.harness.dispatch({ protocolVersion: PROTOCOL_VERSION, requestId: 'x', command: { type: 'subscribe', docId, afterSeq: 2 } }, late);
    expect(result.ok).toBe(true);
    const persisted = ctx.client.events.filter((e) => !e.transient && e.seq > 2).map((e) => e.seq);
    expect(late.events.map((e) => e.seq)).toEqual(persisted);

    const ahead = new TestClient();
    await ctx.harness.dispatch({ protocolVersion: PROTOCOL_VERSION, requestId: 'y', command: { type: 'subscribe', docId, afterSeq: 10_000 } }, ahead);
    expect(ahead.messages).toEqual([{ kind: 'resync', docId }]);
  });

  it('rejects a second engine opening the same project', async () => {
    const first = setup();
    await openAndSubscribe(first);
    const second = setup({ dir: first.dir });
    const result = await second.harness.dispatch(
      { protocolVersion: PROTOCOL_VERSION, requestId: 'z', command: { type: 'openDocument', name: 'paper.pdf', data: PDF } },
      second.client,
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('busy');
  });

  it('atomically applies a visually checked revision, reanchors notes, and restores reports without another model call', async () => {
    const captures: EvidenceRenderInput[] = [];
    const ctx = setup({ config: { layoutEnabled: true, visualReviewEnabled: true },
      renderEvidence: async (input) => { captures.push(input); return { data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800, nodes: [], diagnostics: [] }; },
      model: { respond: (_sentences, call) => {
        if (!call.tools) return;
        const task = JSON.parse(call.messages![0]!.content as string);
        if (task.mode !== 'faithful') return;
        const round = call.messages!.filter((m) => m.role === 'assistant').length;
        if (round !== 1) return;
        const context = call.messages!.find((m) => m.role === 'toolResult' && m.toolName === 'get_page_context');
        if (!context || context.role !== 'toolResult' || context.content[0]?.type !== 'text') throw new Error('context missing');
        const b = JSON.parse(context.content[0].text).blocks.find((block: { sentences?: unknown[] }) => block.sentences?.length);
        const assistant: AssistantMessage = { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'placeholder', timestamp: Date.now(), stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'candidate', name: 'propose_revision', arguments: { rules: [], translations: [{ nodeId: b.nodeId,
            sentences: b.sentences.map((s: { id: string; source: string }) => ({ sentenceId: s.id, target: `复核：${fakeTranslation(s.source)}` })) }] } }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        return { assistant };
      } } });
    const docId = await openAndSubscribe(ctx);
    const s = await snapshot(ctx, docId);
    const first = translatable(s)[0]!;
    await ctx.run({ type: 'saveAnnotation', docId, annotation: { id: 'visual-note', nodeId: first.id, kind: 'note', color: 'yellow', side: 'source', quote: first.sourceText,
      span: [0, 10], note: '请优化此句', createdAt: new Date().toISOString() } });
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => ctx.client.ofType('visualReviewReady').length === 4);
    const done = await snapshot(ctx, docId);
    expect(done.visualReviews).toHaveLength(4);
    expect(segmentsText(done.translations[first.id]!.segments)).toContain('复核：');
    expect(captures.some((c) => c.snapshot.annotations.some((a) => a.note === '请优化此句'))).toBe(true);
    expect(captures.some((c) => c.snapshot.translations[first.id]?.segments.some((seg) => segmentsText([seg]).includes('复核：')))).toBe(true);
    const calls = ctx.fake.calls;
    await ctx.harness.close();
    const restored = setup({ dir: ctx.dir, config: { layoutEnabled: true, visualReviewEnabled: true }, renderEvidence: async () => { throw new Error('must use cached review'); } });
    const next = await openAndSubscribe(restored);
    expect((await snapshot(restored, next)).visualReviews).toHaveLength(4);
    await new Promise((r) => setTimeout(r, 30)); expect(restored.fake.calls).toBe(0); expect(ctx.fake.calls).toBe(calls);
  });

  it('commits reading-view moves through the real session and restores their order without changing source blocks', async () => {
    const ctx = setup({ config: { layoutEnabled: true, visualReviewEnabled: true, sourceRepairEnabled: false },
      renderEvidence: async () => ({ data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800, nodes: [], diagnostics: [] }),
      model: { respond: (_sentences, call) => {
        if (!call.tools) return;
        const task = JSON.parse(call.messages![0]!.content as string);
        const blocks = task.currentPage.blocks;
        let name = 'finish_review'; let args: Record<string, any> = { summary: 'candidate inspected', unresolved: [] };
        if (task.phase === 'scan') {
          name = 'finish_scan'; args = { summary: 'scripted order defect', defects: [{ kind: 'layout', mode: 'reading',
            nodeIds: blocks.filter((b: Block) => ['paragraph', 'figure', 'caption'].includes(b.kind)).map((b: { nodeId: string }) => b.nodeId), description: 'Move the paragraph after the figure-caption pair.' }] };
        } else if (!call.messages!.some(message => message.role === 'assistant')) {
          name = 'apply_layout_actions'; args = { actions: [{ action: 'move_after', pageIndex: 0, mode: 'reading',
            nodeId: blocks.find((b: Block) => b.kind === 'paragraph').nodeId, anchorId: blocks.find((b: Block) => b.kind === 'caption').nodeId }] };
        }
        return { assistant: { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'offline', timestamp: Date.now(), stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: crypto.randomUUID(), name, arguments: args }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
      } } });
    const docId = await openAndSubscribe(ctx); const before = await snapshot(ctx, docId);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => ctx.client.ofType('visualReviewReady').length === 4);
    const done = await snapshot(ctx, docId); const blocks = before.pageBlocks[0]!;
    const expected = [...blocks.filter(block => block.kind !== 'paragraph').map(block => block.id), blocks.find(block => block.kind === 'paragraph')!.id];
    expect(done.targetLayouts.find(plan => plan.pageIndex === 0 && plan.mode === 'reading')!.readingOrder).toEqual(expected);
    expect(done.targetLayouts.filter(plan => plan.mode === 'faithful').every(plan => !plan.readingOrder)).toBe(true);
    expect(done.pageBlocks).toEqual(before.pageBlocks);
    await ctx.harness.close();
    const restored = setup({ dir: ctx.dir, config: { layoutEnabled: true, visualReviewEnabled: true }, renderEvidence: async () => { throw new Error('must use persisted review'); } });
    const reopened = await openAndSubscribe(restored);
    expect((await snapshot(restored, reopened)).targetLayouts.find(plan => plan.pageIndex === 0 && plan.mode === 'reading')!.readingOrder).toEqual(expected);
    await new Promise(resolve => setTimeout(resolve, 30)); expect(restored.fake.calls).toBe(0);
  });

  it('persists reclassified omitted text and its first translation atomically and restores without cloud calls', async () => {
    const base = fixtureLoader();
    const loader: DocumentLoader = { load: async (data, name) => {
      const source = await base.load(data, name);
      return { ...source, analyzePage: async (index, state) => {
        const blocks = await source.analyzePage(index, state);
        if (index === 0) blocks.push({ id: 'omitted', pageIndex: 0, order: state.nextOrder++, kind: 'authors',
          sourceText: 'Abstract. We describe a complete method.', bbox: [50, 400, 550, 460], lines: [], fontSize: 10 });
        return blocks;
      } };
    } };
    const captures: EvidenceRenderInput[] = [];
    const ctx = setup({ loader, config: { layoutEnabled: true, visualReviewEnabled: true, sourceRepairEnabled: false },
      renderEvidence: async input => { captures.push(input); return { data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800, nodes: [], diagnostics: [] }; },
      model: { respond: (_sentences, call) => {
        if (!call.tools) return;
        const task = JSON.parse(call.messages![0]!.content as string);
        let name = 'finish_review'; let args: Record<string, any> = { summary: 'checked', unresolved: [] };
        if (task.phase === 'scan') { name = 'finish_scan'; args = { summary: 'empty model scan', defects: [] }; }
        else if (!call.messages!.some(m => m.role === 'assistant')) {
          const block = task.currentPage.blocks.find((b: { nodeId: string }) => task.focus.nodeIds.includes(b.nodeId));
          name = 'propose_revision'; args = { structure: [{ nodeId: block.nodeId, kind: 'paragraph' }],
            translations: [{ nodeId: block.nodeId, sentences: block.sentences.map((s: { id: string; source: string }) => ({ sentenceId: s.id, target: fakeTranslation(s.source) })) }] };
        }
        const assistant: AssistantMessage = { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'placeholder', timestamp: Date.now(), stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: crypto.randomUUID(), name, arguments: args }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        return { assistant };
      } } });
    const docId = await openAndSubscribe(ctx);
    const initial = await snapshot(ctx, docId);
    const omitted = initial.pageBlocks[0]!.find(block => block.sourceText.startsWith('Abstract.'))!;
    expect(initial.translations[omitted.id]).toBeUndefined();
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => ctx.client.ofType('visualReviewReady').length === 4);
    const done = await snapshot(ctx, docId);
    expect(done.pageBlocks[0]!.find(block => block.id === omitted.id)).toMatchObject({ kind: 'paragraph', sourceText: omitted.sourceText, bbox: omitted.bbox });
    expect(done.translations[omitted.id]?.activeRevisionId).toBeTruthy();
    expect(done.translations[omitted.id]?.segments).toHaveLength(2);
    expect(done.translations[omitted.id]?.state).toBe('committed');
    expect(captures.some(c => c.snapshot.pageBlocks[0]!.some(b => b.id === omitted.id && b.kind === 'paragraph') &&
      c.snapshot.translations[omitted.id]?.segments.length === 2)).toBe(true);
    await ctx.harness.close();
    const restored = setup({ loader, dir: ctx.dir, config: { layoutEnabled: true, visualReviewEnabled: true }, renderEvidence: async () => { throw new Error('unexpected re-review'); } });
    const next = await openAndSubscribe(restored); const reopened = await snapshot(restored, next);
    expect(reopened.pageBlocks).toEqual(done.pageBlocks);
    expect(reopened.translations[omitted.id]).toEqual(done.translations[omitted.id]);
    await new Promise(resolve => setTimeout(resolve, 30)); expect(restored.fake.calls).toBe(0);
  });

  it('drops a visual candidate if annotations change during screenshot inspection', async () => {
    let release: () => void = () => {}; let waiting = false;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const ctx = setup({ config: { layoutEnabled: true, visualReviewEnabled: true }, renderEvidence: async (input) => {
      if (!waiting) { waiting = true; await hold; }
      return { data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800, nodes: [], diagnostics: [] };
    } });
    const docId = await openAndSubscribe(ctx);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => waiting);
    const current = await snapshot(ctx, docId); const first = translatable(current)[0]!;
    await ctx.run({ type: 'saveAnnotation', docId, annotation: { id: 'new-note', nodeId: first.id, kind: 'note', color: 'blue', side: 'source', span: null,
      quote: first.sourceText, note: 'new preference', createdAt: new Date().toISOString() } });
    release();
    await waitFor(() => ctx.client.ofType('error').some((e) => e.message.includes('文档或设置已变化')));
    // A later pass with the newly saved note may legitimately succeed;
    // the stale pass must have failed and cannot have changed its translation.
    expect(ctx.client.ofType('error').filter((e) => e.message.includes('候选未提交'))).toHaveLength(1);
    expect((await snapshot(ctx, docId)).translations[first.id]!.activeRevisionId).toBe(current.translations[first.id]!.activeRevisionId);
  });

  it('reviews the first page in both modes when visual review is enabled after translation', async () => {
    const ctx = setup({ config: { layoutEnabled: false, visualReviewEnabled: true }, renderEvidence: async () =>
      ({ data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800, nodes: [], diagnostics: [] }) });
    const docId = await openAndSubscribe(ctx);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    const blocks = translatable(await snapshot(ctx, docId));
    await waitFor(() => ctx.client.ofType('blockCommitted').length === blocks.length);
    ctx.harness.configure({ profile: null, concurrency: 4, layoutEnabled: true, visualReviewEnabled: true });
    await waitFor(() => ctx.client.ofType('visualReviewReady').length === 4);
    expect(ctx.client.ofType('visualReviewReady').filter(e => e.report.pageIndex === 0).map(e => e.report.mode).sort()).toEqual(['faithful', 'reading']);
  });
  it('splits long page groups by source workload while retaining the configured model budget', async () => {
    const base = fixtureLoader(); let reviewCalls = 0;
    const loader: DocumentLoader = { async load(data, name) {
      const source = await base.load(data, name);
      return { ...source, async analyzePage(pageIndex, state) {
        const blocks = await source.analyzePage(pageIndex, state);
        return blocks.map(block => block.kind === 'paragraph' ? { ...block,
          sourceText: 'A straightforward experimental observation. '.repeat(300) } : block);
      } };
    } };
    const ctx = setup({ loader, config: { layoutEnabled: true, visualReviewEnabled: true },
      renderEvidence: async () => ({ data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800, nodes: [], diagnostics: [] }),
      model: { respond: (_sentences, request) => {
        if (!request.tools) return;
        reviewCalls++; expect(request.maxOutputTokens).toBe(64000); expect(request.reasoningEffort).toBe('low');
        return { assistant: { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'test', timestamp: Date.now(), stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'finish', name: 'finish_scan', arguments: { summary: 'focused batch checked', defects: [] } }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
      } } });
    const docId = await openAndSubscribe(ctx);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => ctx.client.ofType('visualReviewReady').length === 4);
    expect(reviewCalls).toBe(2);
    expect(new Set((await snapshot(ctx, docId)).visualReviews!.map(report => report.batchId)).size).toBe(2);
  });
  it('retries transient visual failures using the attempt ledger and still completes all pages', async () => {
    let failed = false;
    const ctx = setup({ config: { layoutEnabled: true, visualReviewEnabled: true },
      renderEvidence: async () => ({ data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800, nodes: [], diagnostics: [] }),
      model: { respond: (_sentences, request) => {
        if (request.tools && !failed) { failed = true; return { stopReason: 'error', error: { code: 'rate_limit', retryable: true, message: 'slow endpoint', retryAfterMs: 0 } }; }
        return;
      } } });
    const docId = await openAndSubscribe(ctx);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => ctx.client.ofType('visualReviewReady').length === 4);
    expect(failed).toBe(true); expect((await snapshot(ctx, docId)).visualReviews).toHaveLength(4);
    expect(ctx.client.ofType('error').some(e => e.message.includes('slow endpoint'))).toBe(false);
  });
  it('checks two unchanged pages and both views in one conversation with no duplicate source images', async () => {
    let reviewCalls = 0; const captures: EvidenceRenderInput[] = [];
    const ctx = setup({ config: { layoutEnabled: true, visualReviewEnabled: true },
      renderEvidence: async input => { captures.push(input); return { data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800, nodes: [], diagnostics: [] }; },
      model: { respond: (_sentences, request) => {
        if (!request.tools) return;
        reviewCalls++;
        return { assistant: { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'test', timestamp: Date.now(), stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'finish', name: 'finish_scan', arguments: { summary: 'All supplied pages checked together', defects: [] } }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
      } } });
    const docId = await openAndSubscribe(ctx);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => ctx.client.ofType('visualReviewReady').length === 4);
    expect(reviewCalls).toBe(1); expect(captures).toHaveLength(6);
    expect(captures.filter(capture => capture.request.mode === 'source')).toHaveLength(2);
    const reports = (await snapshot(ctx, docId)).visualReviews!;
    expect(reports.every(report => report.workflow === 'defect-v3' && report.rounds === 1)).toBe(true);
    expect(new Set(reports.map(report => report.batchId)).size).toBe(1);
  });
  it('pauses visual review on quota failure and resumes the interrupted page without retranslating', async () => {
    let exhausted = true; let translationCalls = 0;
    const ctx = setup({ config: { layoutEnabled: true, visualReviewEnabled: true },
      renderEvidence: async () => ({ data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800, nodes: [], diagnostics: [] }),
      model: { respond: (_sentences, request) => {
        if (!request.tools) { translationCalls++; return; }
        if (exhausted) return { stopReason: 'error', error: { code: 'quota', retryable: false, message: 'test quota exhausted' } };
        return;
      } } });
    const docId = await openAndSubscribe(ctx);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => ctx.client.ofType('error').some(e => e.code === 'quota'));
    const callsBefore = translationCalls;
    expect((await snapshot(ctx, docId)).activity?.paused).toBe('quota');
    exhausted = false; await ctx.run({ type: 'resume', docId });
    await waitFor(() => ctx.client.ofType('visualReviewReady').length === 4);
    expect(translationCalls).toBe(callsBefore);
  });

  it('cancels screenshot inspection on pause and resumes the interrupted page', async () => {
    let waiting = false; let aborted = false;
    const ctx = setup({ config: { layoutEnabled: true, visualReviewEnabled: true }, renderEvidence: async (_input, signal) => {
      if (!waiting) {
        waiting = true;
        await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled capture')); }, { once: true }));
      }
      return { data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800, nodes: [], diagnostics: [] };
    } });
    const docId = await openAndSubscribe(ctx);
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    await waitFor(() => waiting);
    await ctx.run({ type: 'cancel', docId });
    await waitFor(() => aborted && ctx.client.ofType('sessionActivity').at(-1)?.activity.layout === null);
    expect((await snapshot(ctx, docId)).visualReviews).toHaveLength(0);
    await ctx.run({ type: 'resume', docId });
    await waitFor(() => ctx.client.ofType('visualReviewReady').length === 4);
    expect((await snapshot(ctx, docId)).visualReviews).toHaveLength(4);
  });

  it('pauses with an auth notice when no model is configured', async () => {
    const ctx = setup({ driver: () => Promise.reject(new Error('尚未设置 API Key')) });
    const docId = await openAndSubscribe(ctx);
    const heading = translatable(await snapshot(ctx, docId)).find((b) => b.kind === 'heading')!;
    await ctx.run({ type: 'requestTranslation', docId, nodeIds: [heading.id], priority: 'visible' });
    const notice = await waitFor(() => ctx.client.ofType('error').find((e) => e.code === 'auth'));
    expect(notice.message).toContain('API Key');
    expect((await snapshot(ctx, docId)).translations[heading.id]!.state).toBe('pending');
  });
});
