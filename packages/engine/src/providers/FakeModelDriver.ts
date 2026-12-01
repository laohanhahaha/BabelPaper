/**
 * A model that needs no network: it answers the translation prompt with
 * deterministic placeholder Chinese, keeps every protected token and
 * streams at a configurable speed. Used by tests and by `BABEL_FAKE_MODEL`
 * development runs; `respond` lets tests script failures.
 */

import type { ModelCall, ModelCallResult, ModelDriver, ModelError } from './ModelDriver';
import { parseRequestedSentences } from '../translation/prompt';
import { TOKEN_RE } from '../translation/protect';
import { sleep } from '../util';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';

export interface FakeResponse {
  assistant?: AssistantMessage;
  /** Raw model output; defaults to placeholder translations of every requested sentence. */
  text?: string;
  stopReason?: 'stop' | 'length' | 'error';
  error?: ModelError;
  /** Resolves before the stream starts, e.g. to hold a request open in a test. */
  wait?: Promise<void>;
}

export interface FakeModelOptions {
  /** Offline acceptance only: exercise adjacent screenshots and a visible candidate edit. */
  visualExercise?: boolean;
  /** Output speed in characters per second; 0 streams without delay. */
  charsPerSecond?: number;
  latencyMs?: number;
  respond?: (sentences: Array<{ sentenceId: string; source: string }>, call: ModelCall, callIndex: number) => FakeResponse | undefined;
}

const FILLER =
  '本文提出了一种基于深度残差学习的方法通过引入恒等映射使得网络能够更容易地优化并在显著增加深度的同时获得更高的准确率实验结果表明该框架在多个视觉识别任务上均取得了领先的性能我们进一步分析了模型的训练动态与表示能力并讨论了其局限性';

function seeded(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

function filler(length: number, rand: () => number): string {
  let out = '';
  while (out.length < length) {
    const start = Math.floor(rand() * FILLER.length);
    out += FILLER.slice(start, start + Math.min(length - out.length, 6 + Math.floor(rand() * 10)));
  }
  return out.slice(0, length);
}

/** Placeholder translation that keeps the tokens of `source` in order. */
export function fakeTranslation(source: string): string {
  const rand = seeded(source);
  const parts = source.split(TOKEN_RE);
  // split() with two capture groups yields [text, letter, number, text, ...].
  let out = '';
  for (let i = 0; i < parts.length; i += 3) {
    const text = parts[i] ?? '';
    if (text.trim()) out += filler(Math.max(2, Math.round(text.length * 0.5)), rand);
    if (i + 2 < parts.length) out += `⟦${parts[i + 1]}${parts[i + 2]}⟧`;
  }
  return out + (/[?？]\s*$/.test(source) ? '？' : '。');
}

export function fakeOutput(sentences: Array<{ sentenceId: string; source: string }>): string {
  return sentences
    .map((s) => JSON.stringify({ kind: 'segment', sentenceId: s.sentenceId, target: fakeTranslation(s.source) }) + '\n')
    .join('');
}

export class FakeModelDriver implements ModelDriver {
  readonly provider = 'fake';
  readonly model = 'placeholder';
  calls = 0;

  constructor(private readonly options: FakeModelOptions = {}) {}

  async call(request: ModelCall): Promise<ModelCallResult> {
    const index = this.calls++;
    const sentences = parseRequestedSentences(request.user);
    const scripted = this.options.respond?.(sentences, request, index) ?? {};
    await scripted.wait;
    if (request.tools && !scripted.text && !scripted.stopReason && !scripted.error) {
      const assistant = scripted.assistant ?? fakeReviewTurn(request, !!this.options.visualExercise);
      return { stopReason: 'stop', assistant, inputTokens: 20, outputTokens: 10, cacheReadTokens: 0 };
    }
    const defaultText = request.user.startsWith('{"task":"sourceLayout"')
      ? JSON.stringify({ readingOrder: JSON.parse(request.user).blocks.map((b: { nodeId: string }) => b.nodeId), kinds: [], captionLinks: [] })
      : request.user.startsWith('{"task":"targetLayout"') ? '{"rules":[]}' : fakeOutput(sentences);
    const text = scripted.text ?? defaultText;
    const inputTokens = Math.ceil((request.system.length + request.user.length) / 3.5);
    const usage = (sent: number) => {
      const outputTokens = Math.ceil(sent / 1.4);
      return {
        inputTokens,
        outputTokens,
        cacheReadTokens: 0,
      };
    };

    const cps = this.options.charsPerSecond ?? 0;
    if (this.options.latencyMs) await sleep(this.options.latencyMs, request.signal);
    let sent = 0;
    const step = cps > 0 ? Math.max(1, Math.round(cps / 20)) : 64;
    while (sent < text.length) {
      if (request.signal.aborted) return { stopReason: 'aborted', ...usage(sent) };
      const chunk = text.slice(sent, sent + step);
      sent += chunk.length;
      request.onText(chunk);
      await (cps > 0 ? sleep((chunk.length / cps) * 1000, request.signal) : Promise.resolve());
    }
    if (request.signal.aborted) return { stopReason: 'aborted', ...usage(sent) };
    if (scripted.stopReason === 'error') {
      return { stopReason: 'error', error: scripted.error ?? { code: 'network', message: 'fake failure', retryable: true }, ...usage(sent) };
    }
    return { stopReason: scripted.stopReason ?? 'stop', ...usage(sent) };
  }
}

/** Offline tool recipe exercises the application loop; it makes no quality claims. */
function fakeReviewTurn(request: ModelCall, exercise: boolean): AssistantMessage {
  const messages = request.messages ?? [];
  const task = JSON.parse(typeof messages[0]?.content === 'string' ? messages[0].content : '{}');
  const rounds = messages.filter((m) => m.role === 'assistant').length;
  if (task.phase === 'scan') {
    const block = task.currentPage?.blocks.find((b: { editable?: boolean }) => b.editable);
    const assistant: AssistantMessage = { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'placeholder', timestamp: Date.now(), stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'scan', name: 'finish_scan', arguments: { summary: '离线缺陷调度验证，不代表真实质量',
        defects: block ? [{ nodeIds: [block.nodeId], mode: 'faithful', kind: 'translation', description: '离线修订链路测试任务' }] : [] } }],
      usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    return assistant;
  }
  if (task.phase === 'repair' && exercise) {
    const page = task.currentPage;
    const block = page.blocks.find((b: { sentenceEditable?: boolean; sentences?: unknown[] }) => b.sentenceEditable && b.sentences?.length);
    const content: ToolCall[] = rounds === 0 && block ? [
      { type: 'toolCall', id: 'detail', name: 'render_page', arguments: { pageIndex: page.nextPage ?? page.previousPage ?? task.pageIndex,
        mode: 'source', region: [0, 0, 300, 400], scale: 2 } },
      { type: 'toolCall', id: 'patch', name: 'propose_revision', arguments: {
        translations: [{ nodeId: block.nodeId, sentences: [{ sentenceId: block.sentences[0].id, target: `复核：${fakeTranslation(block.sentences[0].source)}` }] }],
        layouts: [{ pageIndex: task.pageIndex, mode: 'faithful', rules: [{ nodeId: block.nodeId, lineHeight: 1.45 }] }] } },
    ] : [{ type: 'toolCall', id: 'checked', name: 'finish_review', arguments: { summary: '离线局部候选已查看', unresolved: ['离线模型不证明真实质量'] } }];
    return { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'placeholder', content, timestamp: Date.now(), stopReason: 'toolUse',
      usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  }
  let call: ToolCall = rounds === 0 ? { type: 'toolCall', id: `review-${rounds}`, name: 'get_page_context', arguments: { pageIndex: task.pageIndex } }
    : rounds === 1 ? { type: 'toolCall', id: `review-${rounds}`, name: 'propose_revision', arguments: { rules: [], translations: [] } }
    : rounds === 2 ? { type: 'toolCall', id: `review-${rounds}`, name: 'render_candidate', arguments: {} }
    : { type: 'toolCall', id: `review-${rounds}`, name: 'finish_review', arguments: { summary: '离线占位模型已检查渲染链路', unresolved: ['占位模型不能验证译文语义或排版质量'] } };
  if (exercise && rounds >= 1) {
    const context = messages.find((m) => m.role === 'toolResult' && m.toolName === 'get_page_context');
    if (context?.role === 'toolResult' && context.content[0]?.type === 'text') {
      const page = JSON.parse(context.content[0].text);
      const block = page.blocks.find((b: { sentences?: unknown[] }) => b.sentences?.length);
      if (rounds === 1) call = { type: 'toolCall', id: `review-${rounds}`, name: 'render_page', arguments: { pageIndex: page.nextPage ?? page.previousPage ?? task.pageIndex, mode: 'source', region: [0, 0, 300, 400], scale: 2 } };
      else if (rounds === 2) call = { type: 'toolCall', id: `review-${rounds}`, name: 'propose_revision', arguments: { rules: block ? [{ nodeId: block.nodeId, lineHeight: 1.45 }] : [], translations: block && task.mode === 'faithful'
        ? [{ nodeId: block.nodeId, sentences: block.sentences.map((s: { id: string; source: string }) => ({ sentenceId: s.id, target: `复核：${fakeTranslation(s.source)}` })) }] : [] } };
      else if (rounds === 3) call = { type: 'toolCall', id: `review-${rounds}`, name: 'render_candidate', arguments: {} };
    }
  }
  return { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'placeholder', content: [call], timestamp: Date.now(), stopReason: 'toolUse',
    usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
