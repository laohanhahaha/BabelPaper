/**
 * Pure (browser & Node safe) global/document glossary merging plus
 * zero-dependency CSV / TSV / JSON import and export codecs.
 */

import type { GlobalGlossaryEntry, GlossaryEntry } from './documentMemory';

export interface ParsedGlossaryItem {
  source: string;
  target: string;
  domain?: string;
  sourceLang?: string;
  targetLang?: string;
  note?: string;
}

export interface GlossaryImportResult {
  entries: ParsedGlossaryItem[];
  skipped: number;
  format: 'json' | 'csv' | 'tsv';
}

/**
 * Merges document-local glossary with global shared glossary.
 * Document entries always win on case-insensitive source conflict.
 */
export function mergeGlossaries(
  docEntries: readonly GlossaryEntry[],
  globalEntries: readonly GlossaryEntry[],
): GlossaryEntry[] {
  const bySource = new Map<string, GlossaryEntry>();
  for (const entry of globalEntries) {
    const src = entry.source.trim();
    const tgt = entry.target.trim();
    if (!src || !tgt) continue;
    bySource.set(src.toLowerCase(), { id: entry.id, source: src, target: tgt });
  }
  for (const entry of docEntries) {
    const src = entry.source.trim();
    const tgt = entry.target.trim();
    if (!src || !tgt) continue;
    bySource.set(src.toLowerCase(), { id: entry.id, source: src, target: tgt });
  }
  return [...bySource.values()];
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function parseDelimitedRows(text: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, '');

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim().length > 0)) rows.push(row);
  return rows;
}

function cleanField(value: unknown, maxLen: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLen) : '';
}

const SOURCE_HEADERS = new Set(['source', 'term', 'src', 'en', 'original', '原文', '原文术语', '术语']);
const TARGET_HEADERS = new Set(['target', 'translation', 'tgt', 'zh', 'translated', '译文', '固定译法', '译法']);
const DOMAIN_HEADERS = new Set(['domain', 'category', 'tag', 'field', '领域', '分类']);
const NOTE_HEADERS = new Set(['note', 'notes', 'comment', 'remark', '备注', '说明']);
const SOURCE_LANG_HEADERS = new Set(['sourcelang', 'source_lang', 'src_lang', '源语言']);
const TARGET_LANG_HEADERS = new Set(['targetlang', 'target_lang', 'tgt_lang', '目标语言']);

export function parseGlossaryImport(
  rawText: string,
  hintFormat?: 'json' | 'csv' | 'tsv',
): GlossaryImportResult {
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return { entries: [], skipped: 0, format: hintFormat ?? 'csv' };

  const looksJson = hintFormat === 'json' || trimmed.startsWith('[') || trimmed.startsWith('{');
  if (looksJson) {
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object'
        ? ((parsed as Record<string, unknown>).entries ?? (parsed as Record<string, unknown>).glossary ?? [])
        : [];
    if (!Array.isArray(list)) {
      throw new Error('JSON 术语文件需为数组或包含 entries 数组的对象');
    }
    const entries: ParsedGlossaryItem[] = [];
    let skipped = 0;
    for (const item of list) {
      if (!item || typeof item !== 'object') {
        skipped++;
        continue;
      }
      const obj = item as Record<string, unknown>;
      const source = cleanField(obj.source ?? obj.term ?? obj.src ?? obj.original, 200);
      const target = cleanField(obj.target ?? obj.translation ?? obj.tgt, 200);
      if (!source || !target) {
        skipped++;
        continue;
      }
      entries.push({
        source,
        target,
        ...(cleanField(obj.domain ?? obj.category, 80) ? { domain: cleanField(obj.domain ?? obj.category, 80) } : {}),
        ...(cleanField(obj.sourceLang ?? obj.source_lang, 24)
          ? { sourceLang: cleanField(obj.sourceLang ?? obj.source_lang, 24) }
          : {}),
        ...(cleanField(obj.targetLang ?? obj.target_lang, 24)
          ? { targetLang: cleanField(obj.targetLang ?? obj.target_lang, 24) }
          : {}),
        ...(cleanField(obj.note ?? obj.comment, 300) ? { note: cleanField(obj.note ?? obj.comment, 300) } : {}),
      });
    }
    return { entries, skipped, format: 'json' };
  }

  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? '';
  const delimiter: ',' | '\t' =
    hintFormat === 'tsv' || (hintFormat !== 'csv' && firstLine.includes('\t') && !firstLine.includes(','))
      ? '\t'
      : ',';
  const rows = parseDelimitedRows(trimmed, delimiter);
  if (rows.length === 0) return { entries: [], skipped: 0, format: delimiter === '\t' ? 'tsv' : 'csv' };

  const headerCells = rows[0]!.map((c) => c.trim().toLowerCase());
  const srcIdxHeader = headerCells.findIndex((c) => SOURCE_HEADERS.has(c));
  const tgtIdxHeader = headerCells.findIndex((c) => TARGET_HEADERS.has(c));
  const hasHeader = srcIdxHeader >= 0 && tgtIdxHeader >= 0;

  const srcIdx = hasHeader ? srcIdxHeader : 0;
  const tgtIdx = hasHeader ? tgtIdxHeader : 1;
  const domainIdx = hasHeader ? headerCells.findIndex((c) => DOMAIN_HEADERS.has(c)) : 2;
  const noteIdx = hasHeader ? headerCells.findIndex((c) => NOTE_HEADERS.has(c)) : 3;
  const srcLangIdx = hasHeader ? headerCells.findIndex((c) => SOURCE_LANG_HEADERS.has(c)) : -1;
  const tgtLangIdx = hasHeader ? headerCells.findIndex((c) => TARGET_LANG_HEADERS.has(c)) : -1;

  const entries: ParsedGlossaryItem[] = [];
  let skipped = 0;
  for (let r = hasHeader ? 1 : 0; r < rows.length; r++) {
    const row = rows[r]!;
    const source = cleanField(row[srcIdx], 200);
    const target = cleanField(row[tgtIdx], 200);
    if (!source || !target) {
      skipped++;
      continue;
    }
    const domain = domainIdx >= 0 ? cleanField(row[domainIdx], 80) : '';
    const note = noteIdx >= 0 ? cleanField(row[noteIdx], 300) : '';
    const sourceLang = srcLangIdx >= 0 ? cleanField(row[srcLangIdx], 24) : '';
    const targetLang = tgtLangIdx >= 0 ? cleanField(row[tgtLangIdx], 24) : '';
    entries.push({
      source,
      target,
      ...(domain ? { domain } : {}),
      ...(sourceLang ? { sourceLang } : {}),
      ...(targetLang ? { targetLang } : {}),
      ...(note ? { note } : {}),
    });
  }
  return { entries, skipped, format: delimiter === '\t' ? 'tsv' : 'csv' };
}

export function exportGlossaryToCsv(entries: readonly (GlossaryEntry | GlobalGlossaryEntry)[]): string {
  const lines = ['source,target,domain,targetLang,note'];
  for (const e of entries) {
    const g = e as GlobalGlossaryEntry;
    lines.push(
      [
        escapeCsvCell(e.source),
        escapeCsvCell(e.target),
        escapeCsvCell(g.domain ?? ''),
        escapeCsvCell(g.targetLang ?? ''),
        escapeCsvCell(g.note ?? ''),
      ].join(','),
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function exportGlossaryToJson(entries: readonly (GlossaryEntry | GlobalGlossaryEntry)[]): string {
  const normalized = entries.map((e) => {
    const g = e as GlobalGlossaryEntry;
    return {
      source: e.source,
      target: e.target,
      ...(g.domain ? { domain: g.domain } : {}),
      ...(g.sourceLang ? { sourceLang: g.sourceLang } : {}),
      ...(g.targetLang ? { targetLang: g.targetLang } : {}),
      ...(g.note ? { note: g.note } : {}),
    };
  });
  return `${JSON.stringify({ version: 1, entries: normalized }, null, 2)}\n`;
}
