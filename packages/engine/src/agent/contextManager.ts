/**
 * Context window management for long multi-turn Document Agent sessions.
 *
 * Prevents "lost-in-the-middle" degradation, runaway token bloat, and image
 * accumulation when developers investigate 1,000–5,000 page chip manuals over
 * dozens of turns:
 * 1. Conversation History Budgeting: keeps recent turns verbatim within a token
 *    ceiling and folds older turns into a compact structured factual digest
 *    preserving cited pages and created artifact titles.
 * 2. Tool-Result Pruning (within an active agentic loop): keeps the latest tool
 *    evidence verbatim while compacting stale large `read_pages` dumps and old
 *    base64 `inspect_page_image` payloads into lossless re-fetchable stubs.
 */

import type { Message, ToolResultMessage } from '@earendil-works/pi-ai';
import { IMAGE_INPUT_ALLOWANCE_TOKENS } from '../providers/tokens';
import type { AgentMessage } from './types';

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

export interface HistoryCompactionResult {
  /** Compacted prior turns ready to prepend before the new user turn. */
  recentMessages: AgentMessage[];
  /** Optional structured summary of older folded turns (null when everything fits). */
  foldedSummary: string | null;
  foldedTurnCount: number;
}

/**
 * Keeps the most recent turns verbatim up to `budgetTokens` (always keeping at
 * least the last 4 messages) and summarizes older turns into a concise, citation-
 * preserving digest so long manual-debugging sessions stay sharp.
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
    `[早期对话摘要：已折叠更早的 ${foldedCount} 条消息，仅保留核验过的页码与要点；如需细节请用工具重读原页]`,
  ];
  const citedPages = new Set<number>();
  for (const m of older) {
    for (const p of m.citations) citedPages.add(p);
    const snippet = m.content.replace(/\s+/g, ' ').trim().slice(0, 140);
    const roleLabel = m.role === 'user' ? '用户问' : 'Agent 结论';
    const citeTag = m.citations.length > 0 ? ` (${m.citations.slice(0, 4).map((p) => `[p.${p + 1}]`).join(' ')})` : '';
    digestLines.push(`- ${roleLabel}：${snippet}${m.content.length > 140 ? '…' : ''}${citeTag}`);
  }
  if (citedPages.size > 0) {
    digestLines.push(`- 早期已核验页码：${[...citedPages].sort((a, b) => a - b).map((p) => `[p.${p + 1}]`).join(', ')}`);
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
  estimatedTokens: number;
}

/**
 * Compacts stale large tool results and earlier base64 images inside an active
 * multi-turn Agent loop so the model stays focused on current evidence without
 * blowing context limits or re-paying for stale 2MB page images every turn.
 */
export function pruneStaleToolResults(
  messages: readonly Message[],
  options: { keepRecentToolResults?: number; softTokenBudget?: number; staleTextThreshold?: number } = {},
): PruneToolResultsOutput {
  const keepRecent = options.keepRecentToolResults ?? 4;
  const softBudget = options.softTokenBudget ?? 42_000;
  const staleTextThreshold = options.staleTextThreshold ?? 1400;

  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role === 'toolResult') toolIndices.push(i);
  }
  const protectedIndices = new Set(toolIndices.slice(-keepRecent));
  const currentTokens = estimateMessageTokens(messages);

  let prunedCount = 0;
  const result = messages.map((msg, idx) => {
    if (msg.role !== 'toolResult' || protectedIndices.has(idx)) return msg;
    const tr = msg as ToolResultMessage;
    const hasImage = tr.content.some((p) => p.type === 'image');
    const textLen = tr.content.reduce((sum, p) => sum + (p.type === 'text' ? p.text.length : 0), 0);

    // Always prune stale base64 images outside the recent window; prune verbose text dumps when over soft budget or >threshold.
    if (!hasImage && textLen <= staleTextThreshold && currentTokens <= softBudget) return msg;

    const firstText = tr.content.find((p) => p.type === 'text');
    const head = firstText && firstText.type === 'text' ? firstText.text.slice(0, 180).replace(/\s+/g, ' ').trim() : '';
    const stub = hasImage
      ? `[Archived image tool output (${tr.toolName}): ${head}. Call inspect_page_image again if you need to re-inspect pixels.]`
      : `[Archived ${tr.toolName} output (${textLen} chars): ${head}… Call ${tr.toolName} again if you need exact verbatim text.]`;

    prunedCount++;
    return {
      ...tr,
      content: [{ type: 'text' as const, text: stub }],
    };
  });

  return {
    messages: result,
    prunedCount,
    estimatedTokens: estimateMessageTokens(result),
  };
}
