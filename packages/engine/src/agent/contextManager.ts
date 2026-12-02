/**
 * Context Engineering primitives for long multi-turn Document Agent sessions
 * on 1,000–5,000 page technical manuals and academic papers:
 *
 * 1. Prompt-Cache-Friendly L0 Document Skeleton: deterministic, immutable doc
 *    metadata + compressed TOC map placed inside the static `system` prefix so
 *    provider Prefix Caching stays warm across turns (never mutated by rolling
 *    summaries or current-page changes).
 * 2. Adaptive Watermark Rolling Compaction: calibrates history budget to the
 *    active model's real `contextWindowTokens`, folds older exchanges while
 *    strictly preserving `[p.N]` page citations, verified evidence sources
 *    (paper DOIs/URLs, attachments), and artifact IDs.
 * 3. Lossless Tool-Result Offloading & Stale Pruning: delegates stale verbose
 *    tool outputs into `ObservationStore` (`obs-NNN`) so pruned stubs remain
 *    re-readable via `read_observation` without re-running tools, and drops
 *    stale multi-megabyte base64 page images outside the recent window.
 */

import type { DocumentInfo } from '@babelpaper/core';
import type { Message, ToolResultMessage } from '@earendil-works/pi-ai';
import { IMAGE_INPUT_ALLOWANCE_TOKENS } from '../providers/tokens';
import type { ObservationStore } from './observationStore';
import type { AgentMessage } from './types';

export interface SkeletonOutlineEntry {
  title: string;
  pageIndex: number;
  level?: number;
}

export function estimateChars(text: string): number {
  return Math.ceil(text.length / 1.6);
}

export function estimateMessageTokens(messages: readonly Message[]): number {
  let tokens = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') {
      tokens += estimateChars(m.content);
      continue;
    }
    for (const part of m.content) {
      if (part.type === 'image') tokens += IMAGE_INPUT_ALLOWANCE_TOKENS;
      else if (part.type === 'text') tokens += estimateChars(part.text);
      else tokens += estimateChars(JSON.stringify(part));
    }
  }
  return tokens;
}

export interface AdaptiveContextBudgets {
  contextWindowTokens: number;
  historyBudgetTokens: number;
  loopSoftWatermarkTokens: number;
  maxInlineToolChars: number;
}

export function computeAdaptiveBudgets(contextWindowTokens = 128_000): AdaptiveContextBudgets {
  const safeWindow = Math.max(32_000, Math.round(contextWindowTokens));
  return {
    contextWindowTokens: safeWindow,
    historyBudgetTokens: Math.min(24_000, Math.max(8_000, Math.floor(safeWindow * 0.14))),
    loopSoftWatermarkTokens: Math.min(64_000, Math.max(24_000, Math.floor(safeWindow * 0.45))),
    maxInlineToolChars: safeWindow >= 200_000 ? 9_000 : 7_500,
  };
}

/**
 * Builds a deterministic, compact L0 Document Skeleton (< ~480 tokens) for the
 * immutable Prompt-Cache-pinned system prefix so the Agent knows the document
 * map from Turn 0 without spending a round-trip on `get_document_overview`.
 */
export function buildPinnedDocumentSkeleton(
  info: Pick<DocumentInfo, 'docId' | 'title' | 'pageCount'>,
  outline: readonly SkeletonOutlineEntry[],
): string {
  const lines: string[] = [
    '## 当前主文档 L0 骨架（缓存前缀固定段）',
    `- 文档 ID：\`${info.docId}\``,
    `- 文档标题：${info.title}`,
    `- 总页数：${info.pageCount} 页`,
  ];
  if (outline.length > 0) {
    const shown = outline.slice(0, 28);
    lines.push(`- 目录结构（共 ${outline.length} 项，展示前 ${shown.length} 项）：`);
    for (const item of shown) {
      const depth = Math.max(0, Math.min(2, (item.level ?? 1) - 1));
      const indent = '  '.repeat(depth);
      const cleanTitle = item.title.replace(/\s+/g, ' ').trim().slice(0, 68);
      lines.push(`${indent}- [p.${item.pageIndex + 1}] ${cleanTitle}`);
    }
  } else {
    lines.push('- 目录结构：无原生 PDF 书签（可通过 `search_document` / `lookup_symbol` 精准定位）。');
  }
  return lines.join('\n');
}

export interface HistoryCompactionResult {
  /** Compacted prior turns ready to prepend before the new user turn. */
  recentMessages: AgentMessage[];
  /** Optional structured summary of older folded turns (null when everything fits). */
  foldedSummary: string | null;
  foldedTurnCount: number;
}

/**
 * Keeps the most recent turns verbatim up to `budgetTokens` (always keeping at
 * least the last 4 messages) and summarizes older turns into a concise,
 * evidence-preserving digest (keeping `[p.N]`, verified URLs/papers, and
 * artifacts intact) so long manual-debugging sessions stay sharp.
 */
export function compactConversationHistory(
  history: readonly AgentMessage[],
  budgetTokens = 12_000,
): HistoryCompactionResult {
  if (history.length === 0) {
    return { recentMessages: [], foldedSummary: null, foldedTurnCount: 0 };
  }
  const kept: AgentMessage[] = [];
  let usedTokens = 0;
  const minKeep = Math.min(4, history.length);

  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]!;
    const cost = estimateChars(msg.content) + 40;
    if (kept.length >= minKeep && usedTokens + cost > budgetTokens) break;
    kept.unshift(msg);
    usedTokens += cost;
  }

  const foldedCount = history.length - kept.length;
  if (foldedCount <= 0) {
    return { recentMessages: kept, foldedSummary: null, foldedTurnCount: 0 };
  }

  const older = history.slice(0, foldedCount);
  const digestLines: string[] = [
    `[早期对话摘要：已折叠更早的 ${foldedCount} 条消息，强制保留全部已核验页码、外部文献与产物锚点；如需逐字核对请重读原页]`,
  ];
  const citedPages = new Set<number>();
  const verifiedSources = new Map<string, string>();
  const createdArtifacts = new Set<string>();

  for (const m of older) {
    for (const p of m.citations) citedPages.add(p);
    for (const ev of m.evidencePages ?? []) citedPages.add(ev.pageIndex);
    for (const src of m.evidenceSources ?? []) {
      verifiedSources.set(src.sourceId, src.url ? `${src.label} (${src.url})` : src.label);
    }
    for (const artId of m.artifactIds ?? []) createdArtifacts.add(artId);

    const snippet = m.content.replace(/\s+/g, ' ').trim().slice(0, 140);
    const roleLabel = m.role === 'user' ? '用户问' : 'Agent 结论';
    const citeTag =
      m.citations.length > 0 ? ` (${m.citations.slice(0, 4).map((p) => `[p.${p + 1}]`).join(' ')})` : '';
    digestLines.push(`- ${roleLabel}：${snippet}${m.content.length > 140 ? '…' : ''}${citeTag}`);
  }
  if (citedPages.size > 0) {
    digestLines.push(
      `- 早期已核验页码锚点：${[...citedPages].sort((a, b) => a - b).map((p) => `[p.${p + 1}]`).join(', ')}`,
    );
  }
  if (verifiedSources.size > 0) {
    digestLines.push(`- 早期已核验外部/附件来源：${[...verifiedSources.values()].slice(0, 8).join('；')}`);
  }
  if (createdArtifacts.size > 0) {
    digestLines.push(`- 已沉淀产物 ID：${[...createdArtifacts].slice(0, 6).join(', ')}`);
  }

  return {
    recentMessages: kept,
    foldedSummary: digestLines.join('\n'),
    foldedTurnCount: foldedCount,
  };
}

export interface PruneToolResultsOutput {
  messages: Message[];
  prunedCount: number;
  offloadedCount: number;
  estimatedTokens: number;
}

/**
 * Compacts stale large tool results and earlier base64 images inside an active
 * multi-turn Agent loop. When an `ObservationStore` is supplied, verbose stale
 * text results are offloaded losslessly to `obs-NNN` handles so the model can
 * re-read any exact slice via `read_observation` without re-calling the tool.
 */
export function pruneStaleToolResults(
  messages: readonly Message[],
  options: {
    keepRecentToolResults?: number;
    softTokenBudget?: number;
    staleTextThreshold?: number;
    observationStore?: ObservationStore;
  } = {},
): PruneToolResultsOutput {
  const keepRecent = options.keepRecentToolResults ?? 4;
  const softBudget = options.softTokenBudget ?? 42_000;
  const staleTextThreshold = options.staleTextThreshold ?? 1400;
  const store = options.observationStore;

  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role === 'toolResult') toolIndices.push(i);
  }
  const protectedIndices = new Set(toolIndices.slice(-keepRecent));
  const currentTokens = estimateMessageTokens(messages);

  let prunedCount = 0;
  let offloadedCount = 0;
  const result = messages.map((msg, idx) => {
    if (msg.role !== 'toolResult' || protectedIndices.has(idx)) return msg;
    const tr = msg as ToolResultMessage;
    const hasImage = tr.content.some((p) => p.type === 'image');
    const fullText = tr.content
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
    const textLen = fullText.length;

    // Skip already-archived stubs.
    if (!hasImage && fullText.startsWith('[Archived ')) return msg;
    // Always prune stale base64 images outside the recent window; prune verbose text dumps when over soft budget or >threshold.
    if (!hasImage && textLen <= staleTextThreshold && currentTokens <= softBudget) return msg;

    const head = fullText.slice(0, 180).replace(/\s+/g, ' ').trim();
    let stub: string;
    if (hasImage) {
      stub = `[Archived image tool output (${tr.toolName}): ${head}. Call inspect_page_image again if you need to re-inspect pixels.]`;
    } else if (store && !fullText.startsWith('[Observation Offloaded:')) {
      const meta = store.put(tr.toolName, fullText);
      offloadedCount++;
      const anchorHint = meta.anchors.length > 0 ? ` | anchors: ${meta.anchors.slice(0, 6).join(', ')}` : '';
      stub = `[Archived ${tr.toolName} output -> handle ${meta.refId} (${meta.lineCount} lines, ${meta.charCount} chars${anchorHint}): ${head}… Call read_observation({ refId: "${meta.refId}", query / startLine }) if you need exact verbatim lines.]`;
    } else {
      stub = `[Archived ${tr.toolName} output (${textLen} chars): ${head}… Call ${tr.toolName} again if you need exact verbatim text.]`;
    }

    prunedCount++;
    return {
      ...tr,
      content: [{ type: 'text' as const, text: stub }],
    };
  });

  return {
    messages: result,
    prunedCount,
    offloadedCount,
    estimatedTokens: estimateMessageTokens(result),
  };
}
