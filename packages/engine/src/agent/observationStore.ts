/**
 * Lossless tool-output offloading store (`ref://obs-NNN`) for Context Engineering.
 *
 * Large tool results (verbose PDF pages, long FTS5 search dumps, multi-row SQL
 * results, wide literature batches) are stored outside the active prompt window
 * and replaced with a compact structured summary + extracted anchors + handle.
 * The Agent can zoom into any exact line range or grep inside an offloaded
 * handle via `read_observation` without re-executing expensive tools or paying
 * full-payload tokens every turn.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ObservationSummaryEntry {
  refId: string;
  toolName: string;
  lineCount: number;
  charCount: number;
  anchors: string[];
  createdAt: string;
}

interface StoredObservation extends ObservationSummaryEntry {
  content: string;
  diskPath?: string;
}

export interface OffloadOutcome {
  offloaded: boolean;
  refId?: string;
  text: string;
  originalChars: number;
  returnedChars: number;
}

export interface ObservationReadResult {
  refId: string;
  toolName: string;
  totalLines: number;
  totalChars: number;
  startLine: number;
  endLine: number;
  query?: string;
  matchCount?: number;
  content: string;
}

export interface ObservationStoreOptions {
  /** Optional directory where offloaded observations are also persisted for auditing. */
  diskDir?: string;
  /** Maximum characters before offloading (default 3,200). */
  maxInlineChars?: number;
  /** Maximum lines before offloading (default 75). */
  maxInlineLines?: number;
  /** Bounded FIFO cap per session (default 48). */
  maxEntries?: number;
}

const DEFAULT_MAX_INLINE_CHARS = 3_200;
const DEFAULT_MAX_INLINE_LINES = 75;
const DEFAULT_MAX_ENTRIES = 48;

function extractAnchors(text: string): string[] {
  const anchors = new Set<string>();
  const patterns = [
    /\[p\.\d+\]/g,
    /0x[0-9a-fA-F]{4,10}\b/g,
    /\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/g,
    /\barXiv:\d{4}\.\d{4,5}\b/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      anchors.add(m[0]);
      if (anchors.size >= 16) return [...anchors];
    }
  }
  return [...anchors];
}

export class ObservationStore {
  private readonly entries = new Map<string, StoredObservation>();
  private readonly diskDir?: string;
  private readonly maxInlineChars: number;
  private readonly maxInlineLines: number;
  private readonly maxEntries: number;
  private seq = 0;

  constructor(options: ObservationStoreOptions = {}) {
    this.diskDir = options.diskDir;
    this.maxInlineChars = options.maxInlineChars ?? DEFAULT_MAX_INLINE_CHARS;
    this.maxInlineLines = options.maxInlineLines ?? DEFAULT_MAX_INLINE_LINES;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Stores raw text under a stable handle `obs-NNN` unconditionally and returns its metadata. */
  put(toolName: string, rawText: string): ObservationSummaryEntry {
    const normalized = rawText.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const refId = `obs-${String(++this.seq).padStart(3, '0')}`;
    const anchors = extractAnchors(normalized);
    const createdAt = new Date().toISOString();

    let diskPath: string | undefined;
    if (this.diskDir) {
      try {
        mkdirSync(this.diskDir, { recursive: true });
        diskPath = join(this.diskDir, `${refId}.txt`);
        writeFileSync(diskPath, normalized, 'utf8');
      } catch {
        diskPath = undefined;
      }
    }

    const record: StoredObservation = {
      refId,
      toolName,
      lineCount: lines.length,
      charCount: normalized.length,
      anchors,
      createdAt,
      content: normalized,
      diskPath,
    };
    this.entries.set(refId, record);

    // Bounded FIFO eviction so multi-hour sessions never bloat memory.
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const old = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (old?.diskPath) {
        try {
          rmSync(old.diskPath, { force: true });
        } catch {
          // Ignore best-effort cleanup failure.
        }
      }
    }

    return {
      refId: record.refId,
      toolName: record.toolName,
      lineCount: record.lineCount,
      charCount: record.charCount,
      anchors: record.anchors,
      createdAt: record.createdAt,
    };
  }

  /**
   * Keeps short tool outputs inline verbatim; offloads large outputs into
   * `obs-NNN` and returns a high-signal bounded preview with anchors.
   */
  maybeOffload(
    toolName: string,
    rawText: string,
    overrides?: { maxInlineChars?: number; maxInlineLines?: number },
  ): OffloadOutcome {
    const normalized = rawText.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const charCap = overrides?.maxInlineChars ?? this.maxInlineChars;
    const lineCap = overrides?.maxInlineLines ?? this.maxInlineLines;

    if (normalized.length <= charCap && lines.length <= lineCap) {
      return {
        offloaded: false,
        text: normalized,
        originalChars: normalized.length,
        returnedChars: normalized.length,
      };
    }

    const meta = this.put(toolName, normalized);
    const headLines = lines.slice(0, 14).map((l, i) => `L${i + 1}: ${l.slice(0, 220)}`);
    const tailStart = Math.max(14, lines.length - 6);
    const tailLines = lines.slice(tailStart).map((l, i) => `L${tailStart + i + 1}: ${l.slice(0, 220)}`);

    const parts: string[] = [
      `[Observation Offloaded: ${meta.refId} | tool=${toolName} | ${meta.lineCount} lines, ${meta.charCount} chars]`,
      ...(meta.anchors.length > 0 ? [`Key anchors: ${meta.anchors.join(', ')}`] : []),
      '--- Preview (Head) ---',
      ...headLines,
    ];
    if (tailStart > 14) {
      parts.push(`... (${tailStart - 14} lines omitted; use read_observation({ refId: "${meta.refId}", query / startLine }) to inspect exact slices) ...`);
    }
    if (tailLines.length > 0) {
      parts.push('--- Preview (Tail) ---', ...tailLines);
    }
    const text = parts.join('\n');
    return {
      offloaded: true,
      refId: meta.refId,
      text,
      originalChars: normalized.length,
      returnedChars: text.length,
    };
  }

  /** Reads a bounded line slice or filtered grep window from an offloaded handle. */
  read(
    refId: string,
    options: { startLine?: number; maxLines?: number; query?: string } = {},
  ): ObservationReadResult | null {
    const entry = this.entries.get(refId.trim());
    if (!entry) return null;

    let raw = entry.content;
    if (!raw && entry.diskPath && existsSync(entry.diskPath)) {
      raw = readFileSync(entry.diskPath, 'utf8');
    }
    const lines = raw.split('\n');
    const maxLines = Math.max(5, Math.min(120, Math.round(options.maxLines ?? 60)));
    const q = options.query?.trim();

    if (q) {
      const needle = q.toLowerCase();
      const matchedLineIndices = new Set<number>();
      let matchCount = 0;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.toLowerCase().includes(needle)) {
          matchCount++;
          for (let ctx = Math.max(0, i - 2); ctx <= Math.min(lines.length - 1, i + 2); ctx++) {
            matchedLineIndices.add(ctx);
          }
        }
      }
      const sorted = [...matchedLineIndices].sort((a, b) => a - b).slice(0, maxLines);
      const rendered =
        sorted.length > 0
          ? sorted.map((idx) => `L${idx + 1}: ${lines[idx]}`).join('\n')
          : `(未在 ${refId} 中找到包含 “${q}” 的行；共 ${lines.length} 行)`;
      return {
        refId: entry.refId,
        toolName: entry.toolName,
        totalLines: lines.length,
        totalChars: raw.length,
        startLine: sorted.length > 0 ? sorted[0]! + 1 : 1,
        endLine: sorted.length > 0 ? sorted[sorted.length - 1]! + 1 : 0,
        query: q,
        matchCount,
        content: rendered,
      };
    }

    const startLine = Math.max(1, Math.min(lines.length, Math.round(options.startLine ?? 1)));
    const slice = lines.slice(startLine - 1, startLine - 1 + maxLines);
    const rendered = slice.map((l, i) => `L${startLine + i}: ${l}`).join('\n');
    return {
      refId: entry.refId,
      toolName: entry.toolName,
      totalLines: lines.length,
      totalChars: raw.length,
      startLine,
      endLine: startLine + slice.length - 1,
      content: rendered,
    };
  }

  list(): ObservationSummaryEntry[] {
    return [...this.entries.values()].map(({ content: _c, diskPath: _d, ...meta }) => meta);
  }
}
