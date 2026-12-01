/**
 * Zero-dependency multimodal, structured, and complex-office attachment parser
 * & deterministic query engine for DocumentAgent.
 *
 * Supports:
 * - Images (PNG / JPG / WebP / GIF): header dimension sniffing + base64 Vision payload
 * - Structured tables (CSV / TSV / XLSX): RFC-4180 + built-in ZIP/XML sheet reader
 *   materialized into read-only SQLite tables for deterministic `SELECT` queries
 * - Semi-structured & hardware files (JSON / YAML / XML / ARM CMSIS-SVD / DTS / C headers)
 * - Office documents (DOCX paragraphs + Markdown tables, PPTX slide decks)
 * - Auxiliary PDFs (metadata & on-demand FTS5 / page text / page image rendering)
 */

import { extname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inflateRawSync } from 'node:zlib';
import type { AttachmentColumnSchema, AttachmentKind, AttachmentSummary } from './types';

const MIME_BY_EXT: Record<string, { kind: AttachmentKind; mimeType: string }> = {
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.gif': { kind: 'image', mimeType: 'image/gif' },
  '.csv': { kind: 'table', mimeType: 'text/csv' },
  '.tsv': { kind: 'table', mimeType: 'text/tab-separated-values' },
  '.xlsx': { kind: 'table', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  '.pdf': { kind: 'pdf', mimeType: 'application/pdf' },
  '.docx': { kind: 'office', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  '.pptx': { kind: 'office', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  '.json': { kind: 'structured', mimeType: 'application/json' },
  '.yaml': { kind: 'structured', mimeType: 'application/yaml' },
  '.yml': { kind: 'structured', mimeType: 'application/yaml' },
  '.xml': { kind: 'structured', mimeType: 'application/xml' },
  '.svd': { kind: 'structured', mimeType: 'application/xml' },
  '.dts': { kind: 'structured', mimeType: 'text/plain' },
  '.dtsi': { kind: 'structured', mimeType: 'text/plain' },
  '.toml': { kind: 'structured', mimeType: 'text/plain' },
  '.ini': { kind: 'structured', mimeType: 'text/plain' },
  '.md': { kind: 'text', mimeType: 'text/markdown' },
  '.markdown': { kind: 'text', mimeType: 'text/markdown' },
  '.txt': { kind: 'text', mimeType: 'text/plain' },
  '.log': { kind: 'text', mimeType: 'text/plain' },
  '.h': { kind: 'text', mimeType: 'text/x-c' },
  '.hpp': { kind: 'text', mimeType: 'text/x-c++' },
  '.c': { kind: 'text', mimeType: 'text/x-c' },
  '.cc': { kind: 'text', mimeType: 'text/x-c++' },
  '.cpp': { kind: 'text', mimeType: 'text/x-c++' },
  '.py': { kind: 'text', mimeType: 'text/x-python' },
  '.ts': { kind: 'text', mimeType: 'text/typescript' },
  '.tsx': { kind: 'text', mimeType: 'text/typescript' },
  '.js': { kind: 'text', mimeType: 'text/javascript' },
  '.jsx': { kind: 'text', mimeType: 'text/javascript' },
  '.rs': { kind: 'text', mimeType: 'text/x-rust' },
  '.go': { kind: 'text', mimeType: 'text/x-go' },
  '.html': { kind: 'text', mimeType: 'text/html' },
  '.htm': { kind: 'text', mimeType: 'text/html' },
};

export function classifyAttachment(fileName: string, providedMime?: string): { kind: AttachmentKind; mimeType: string } {
  const ext = extname(fileName).toLowerCase();
  const mapped = MIME_BY_EXT[ext];
  if (mapped) return mapped;
  const mime = (providedMime ?? '').toLowerCase().split(';')[0]!.trim();
  if (mime.startsWith('image/')) return { kind: 'image', mimeType: mime };
  if (mime === 'application/pdf') return { kind: 'pdf', mimeType: mime };
  if (mime === 'text/csv' || mime === 'text/tab-separated-values') return { kind: 'table', mimeType: mime };
  if (mime === 'application/json' || mime.endsWith('+json') || mime.includes('xml') || mime.includes('yaml')) {
    return { kind: 'structured', mimeType: mime };
  }
  return { kind: 'text', mimeType: mime || 'text/plain' };
}

// ----------------------------------------------------- image header sniffing

export function sniffImageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 16) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..23
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes.byteLength >= 24) {
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }

  // GIF: GIF87a / GIF89a
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes.byteLength >= 10) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50 &&
    bytes.byteLength >= 30
  ) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === 'VP8X') {
      const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return { width: w, height: h };
    }
    if (chunk === 'VP8 ') {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    }
    if (chunk === 'VP8L') {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }

  // JPEG: scan SOF0/SOF1/SOF2 markers
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1]!;
      offset += 2;
      if (marker === 0xd9 || marker === 0xda) break;
      const len = view.getUint16(offset, false);
      if (len < 2 || offset + len > bytes.byteLength) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return { height: view.getUint16(offset + 3, false), width: view.getUint16(offset + 5, false) };
      }
      offset += len;
    }
  }
  return null;
}

// -------------------------------------------------- minimal ZIP reader (OOXML)

/** Reads stored (0) and deflate (8) entries from standard ZIP archives (DOCX / XLSX / PPTX). */
export function readZipEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  const entries = new Map<string, Uint8Array>();
  const len = bytes.byteLength;
  if (len < 22) return entries;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  // Locate End of Central Directory (0x06054b50) scanning backwards (max 64KB comment).
  const minPos = Math.max(0, len - 65_557);
  let eocd = -1;
  for (let i = len - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return entries;

  const cdCount = view.getUint16(eocd + 10, true);
  let cdOffset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder('utf-8');

  for (let idx = 0; idx < cdCount && cdOffset + 46 <= len; idx++) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) break;
    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localOffset = view.getUint32(cdOffset + 42, true);
    const name = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/') || localOffset + 30 > len) continue;
    if (view.getUint32(localOffset, true) !== 0x04034b50) continue;
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > len) continue;

    const compressed = bytes.subarray(dataStart, dataEnd);
    try {
      if (method === 0) {
        entries.set(name, compressed);
      } else if (method === 8) {
        entries.set(name, new Uint8Array(inflateRawSync(compressed)));
      }
    } catch {
      // Skip corrupt individual entries cleanly.
    }
  }
  return entries;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

// -------------------------------------------------- CSV / TSV / XLSX tables

export interface ParsedSheet {
  name: string;
  columns: AttachmentColumnSchema[];
  rows: string[][];
}

function sanitizeSqlIdent(raw: string, index: number, used: Set<string>): string {
  let base = raw
    .trim()
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fff]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!base || /^\d/.test(base)) base = `col_${index + 1}${base ? `_${base}` : ''}`;
  if (base.toLowerCase() === 'row_num') base = 'src_row_num';
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base}_${suffix++}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function isNumericCell(val: string): boolean {
  const s = val.trim();
  if (!s) return false;
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s);
}

function buildColumns(rawHeaders: string[], rows: string[][]): AttachmentColumnSchema[] {
  const used = new Set<string>();
  return rawHeaders.map((raw, colIdx) => {
    const name = raw.trim() || `Column ${colIdx + 1}`;
    const sqlName = sanitizeSqlIdent(name, colIdx, used);
    let nonEmpty = 0;
    let numeric = 0;
    for (let r = 0; r < Math.min(rows.length, 200); r++) {
      const cell = (rows[r]?.[colIdx] ?? '').trim();
      if (!cell) continue;
      nonEmpty++;
      if (isNumericCell(cell)) numeric++;
    }
    const type: 'number' | 'text' = nonEmpty > 0 && numeric === nonEmpty ? 'number' : 'text';
    return { name, sqlName, type };
  });
}

/** RFC-4180 compliant CSV/TSV parser handling quoted commas, escaped quotes, and multiline cells. */
export function parseDelimitedTable(rawText: string, forceDelimiter?: ',' | '\t'): ParsedSheet {
  const text = rawText.replace(/^\uFEFF/, '');
  const firstLine = text.slice(0, 2000).split(/\r?\n/)[0] ?? '';
  const delimiter: ',' | '\t' =
    forceDelimiter ?? ((firstLine.match(/\t/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? '\t' : ',');

  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((c) => c.trim() !== '')) records.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((c) => c.trim() !== '')) records.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) records.push(row);

  if (records.length === 0) {
    return { name: 'Sheet1', columns: [], rows: [] };
  }
  const width = Math.max(...records.map((r) => r.length));
  const rawHeaders = Array.from({ length: width }, (_, i) => records[0]![i] ?? `Column ${i + 1}`);
  const dataRows = records.slice(1).map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
  return {
    name: 'Sheet1',
    columns: buildColumns(rawHeaders, dataRows),
    rows: dataRows,
  };
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Za-z]/g, '').toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

/** Parses `.xlsx` worksheets using built-in ZIP + XML extraction (zero external dependencies). */
export function parseXlsxSheets(bytes: Uint8Array): ParsedSheet[] {
  const zip = readZipEntries(bytes);
  const decoder = new TextDecoder('utf-8');

  // 1. Shared strings table (`xl/sharedStrings.xml`)
  const sharedStrings: string[] = [];
  const ssBytes = zip.get('xl/sharedStrings.xml');
  if (ssBytes) {
    const ssXml = decoder.decode(ssBytes);
    for (const m of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const pieces = [...m[1]!.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXmlEntities(t[1]!));
      sharedStrings.push(pieces.join(''));
    }
  }

  // 2. Sheet names from `xl/workbook.xml`
  const sheetNames: string[] = [];
  const wbBytes = zip.get('xl/workbook.xml');
  if (wbBytes) {
    const wbXml = decoder.decode(wbBytes);
    for (const m of wbXml.matchAll(/<sheet\b[^>]*name="([^"]+)"/g)) {
      sheetNames.push(decodeXmlEntities(m[1]!));
    }
  }

  // 3. Worksheet XML files sorted numerically (`sheet1.xml`, `sheet2.xml`, ...)
  const sheetPaths = [...zip.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0));

  const sheets: ParsedSheet[] = [];
  for (let sIdx = 0; sIdx < sheetPaths.length; sIdx++) {
    const xml = decoder.decode(zip.get(sheetPaths[sIdx]!)!);
    const rawRows: string[][] = [];
    let maxCols = 0;

    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      let nextCol = 0;
      for (const cellMatch of rowMatch[1]!.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cellMatch[1]!;
        const inner = cellMatch[2]!;
        const refMatch = attrs.match(/\br="([A-Za-z]+\d+)"/);
        const colIdx = refMatch ? colRefToIndex(refMatch[1]!) : nextCol;
        nextCol = colIdx + 1;
        const typeMatch = attrs.match(/\bt="([^"]+)"/);
        const cellType = typeMatch?.[1] ?? '';

        let val = '';
        if (cellType === 'inlineStr') {
          val = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXmlEntities(t[1]!)).join('');
        } else {
          const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          const rawVal = vMatch ? decodeXmlEntities(vMatch[1]!) : '';
          if (cellType === 's') {
            val = sharedStrings[Number(rawVal)] ?? rawVal;
          } else if (cellType === 'b') {
            val = rawVal === '1' ? 'TRUE' : 'FALSE';
          } else {
            val = rawVal;
          }
        }
        cells[colIdx] = val;
      }
      if (cells.some((c) => (c ?? '').trim() !== '')) {
        maxCols = Math.max(maxCols, cells.length);
        rawRows.push(cells);
      }
    }

    const name = sheetNames[sIdx] ?? `Sheet${sIdx + 1}`;
    if (rawRows.length === 0 || maxCols === 0) {
      sheets.push({ name, columns: [], rows: [] });
      continue;
    }
    const rawHeaders = Array.from({ length: maxCols }, (_, i) => rawRows[0]![i] ?? `Column ${i + 1}`);
    const dataRows = rawRows.slice(1).map((r) => Array.from({ length: maxCols }, (_, i) => r[i] ?? ''));
    sheets.push({
      name,
      columns: buildColumns(rawHeaders, dataRows),
      rows: dataRows,
    });
  }
  return sheets;
}

export function parseTabularAttachment(bytes: Uint8Array, fileName: string): ParsedSheet[] {
  const ext = extname(fileName).toLowerCase();
  if (ext === '.xlsx') {
    return parseXlsxSheets(bytes);
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  return [parseDelimitedTable(text, ext === '.tsv' ? '\t' : undefined)];
}

const FORBIDDEN_SQL = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|VACUUM|REPLACE|REINDEX|TRIGGER)\b/i;

export interface TabularQueryResult {
  sheetName: string;
  availableSheets: string[];
  columns: AttachmentColumnSchema[];
  totalRows: number;
  returnedRows: number;
  rows: Record<string, unknown>[];
  truncated: boolean;
}

/**
 * Deterministic read-only SQLite query engine over uploaded CSV / TSV / XLSX tables.
 * Materializes the chosen sheet into table `data` with 1-based `row_num` so the Agent
 * performs exact filtering, joins, min/max/avg/count without arithmetic hallucinations.
 */
export function queryTabularAttachment(
  bytes: Uint8Array,
  fileName: string,
  options: { sheet?: string; sql?: string; search?: string; limit?: number } = {},
): TabularQueryResult {
  const sheets = parseTabularAttachment(bytes, fileName);
  if (sheets.length === 0) {
    throw new Error('表格文件为空或无法解析');
  }
  const target =
    (options.sheet ? sheets.find((s) => s.name.toLowerCase() === options.sheet!.trim().toLowerCase()) : undefined) ??
    sheets[0]!;
  const maxRows = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));

  const db = new DatabaseSync(':memory:');
  try {
    const colDefs = target.columns.map((c) => `"${c.sqlName}" ${c.type === 'number' ? 'REAL' : 'TEXT'}`);
    db.exec(`CREATE TABLE data (row_num INTEGER PRIMARY KEY${colDefs.length ? `, ${colDefs.join(', ')}` : ''});`);

    if (target.columns.length > 0 && target.rows.length > 0) {
      const placeholders = ['?', ...target.columns.map(() => '?')].join(', ');
      const colNames = ['row_num', ...target.columns.map((c) => `"${c.sqlName}"`)].join(', ');
      const ins = db.prepare(`INSERT INTO data (${colNames}) VALUES (${placeholders})`);
      db.exec('BEGIN');
      for (let i = 0; i < target.rows.length; i++) {
        const r = target.rows[i]!;
        const vals: Array<string | number | null> = [i + 1];
        for (let c = 0; c < target.columns.length; c++) {
          const raw = (r[c] ?? '').trim();
          if (target.columns[c]!.type === 'number') {
            vals.push(raw === '' ? null : Number(raw));
          } else {
            vals.push(raw);
          }
        }
        ins.run(...vals);
      }
      db.exec('COMMIT');
    }

    let querySql: string;
    let params: Array<string | number> = [];

    if (options.sql?.trim()) {
      const cleaned = options.sql.trim().replace(/;+\s*$/, '');
      if (cleaned.includes(';')) throw new Error('仅允许执行单条只读 SELECT 查询');
      if (!/^(SELECT|WITH)\b/i.test(cleaned) || FORBIDDEN_SQL.test(cleaned)) {
        throw new Error('仅允许只读 SELECT 查询（禁止修改或系统语句）');
      }
      querySql = /\bLIMIT\b/i.test(cleaned) ? cleaned : `${cleaned} LIMIT ${maxRows + 1}`;
    } else if (options.search?.trim()) {
      const needle = `%${options.search.trim().toLowerCase()}%`;
      const conds = target.columns.map((c) => `lower(CAST("${c.sqlName}" AS TEXT)) LIKE ?`);
      querySql =
        conds.length > 0
          ? `SELECT * FROM data WHERE ${conds.join(' OR ')} ORDER BY row_num ASC LIMIT ?`
          : `SELECT * FROM data ORDER BY row_num ASC LIMIT ?`;
      params = [...target.columns.map(() => needle), maxRows + 1];
    } else {
      querySql = `SELECT * FROM data ORDER BY row_num ASC LIMIT ?`;
      params = [maxRows + 1];
    }

    const rawResult = db.prepare(querySql).all(...params) as Record<string, unknown>[];
    const truncated = rawResult.length > maxRows;
    const rows = truncated ? rawResult.slice(0, maxRows) : rawResult;

    return {
      sheetName: target.name,
      availableSheets: sheets.map((s) => s.name),
      columns: target.columns,
      totalRows: target.rows.length,
      returnedRows: rows.length,
      rows: rows.map((r) => ({ ...r })),
      truncated,
    };
  } finally {
    db.close();
  }
}

// -------------------------------------------------- DOCX / PPTX extraction

/** Extracts structured text + Markdown tables from a `.docx` file (plus embedded image names). */
export function extractDocxContent(bytes: Uint8Array): { text: string; embeddedImages: string[] } {
  const zip = readZipEntries(bytes);
  const decoder = new TextDecoder('utf-8');
  const embeddedImages = [...zip.keys()].filter((k) => /^word\/media\//i.test(k)).map((k) => k.replace(/^word\/media\//i, ''));
  const docBytes = zip.get('word/document.xml');
  if (!docBytes) return { text: '', embeddedImages };
  const xml = decoder.decode(docBytes);

  const extractParagraphText = (pXml: string) =>
    [...pXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => decodeXmlEntities(m[1]!)).join('').trim();

  // Walk top-level body children (paragraphs and tables) in document order.
  const bodyMatch = xml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
  const body = bodyMatch ? bodyMatch[1]! : xml;
  const blocks: string[] = [];

  for (const m of body.matchAll(/<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)) {
    const chunk = m[0];
    if (chunk.startsWith('<w:tbl')) {
      const tableRows: string[][] = [];
      for (const tr of chunk.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
        const cells: string[] = [];
        for (const tc of tr[1]!.matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
          const cellLines = [...tc[1]!.matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)]
            .map((p) => extractParagraphText(p[0]))
            .filter(Boolean);
          cells.push(cellLines.join(' ').replace(/\|/g, '\\|'));
        }
        if (cells.length > 0) tableRows.push(cells);
      }
      if (tableRows.length > 0) {
        const colCount = Math.max(...tableRows.map((r) => r.length));
        const pad = (r: string[]) => Array.from({ length: colCount }, (_, i) => r[i] ?? '');
        const head = pad(tableRows[0]!);
        const lines = [
          `| ${head.join(' | ')} |`,
          `| ${head.map(() => '---').join(' | ')} |`,
          ...tableRows.slice(1).map((r) => `| ${pad(r).join(' | ')} |`),
        ];
        blocks.push(lines.join('\n'));
      }
    } else {
      const text = extractParagraphText(chunk);
      if (text) blocks.push(text);
    }
  }

  return { text: blocks.join('\n\n'), embeddedImages };
}

/** Extracts slide-by-slide text from a `.pptx` presentation (plus embedded image names). */
export function extractPptxSlides(bytes: Uint8Array): { slides: Array<{ slide: number; text: string }>; embeddedImages: string[] } {
  const zip = readZipEntries(bytes);
  const decoder = new TextDecoder('utf-8');
  const embeddedImages = [...zip.keys()].filter((k) => /^ppt\/media\//i.test(k)).map((k) => k.replace(/^ppt\/media\//i, ''));
  const slidePaths = [...zip.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => Number(a.match(/slide(\d+)\.xml$/i)?.[1] ?? 0) - Number(b.match(/slide(\d+)\.xml$/i)?.[1] ?? 0));

  const slides: Array<{ slide: number; text: string }> = [];
  for (let i = 0; i < slidePaths.length; i++) {
    const xml = decoder.decode(zip.get(slidePaths[i]!)!);
    const paragraphs: string[] = [];
    for (const p of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
      const line = [...p[1]!.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)].map((t) => decodeXmlEntities(t[1]!)).join('').trim();
      if (line) paragraphs.push(line);
    }
    slides.push({ slide: i + 1, text: paragraphs.join('\n') });
  }
  return { slides, embeddedImages };
}

// ------------------------------------------------ text / JSON / SVD helpers

export function extractAttachmentText(bytes: Uint8Array, fileName: string, kind: AttachmentKind): string {
  const ext = extname(fileName).toLowerCase();
  if (kind === 'office') {
    if (ext === '.docx') return extractDocxContent(bytes).text;
    if (ext === '.pptx') {
      const { slides } = extractPptxSlides(bytes);
      return slides.map((s) => `=== Slide ${s.slide} ===\n${s.text}`).join('\n\n');
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export function searchTextLines(
  text: string,
  query: string,
  maxResults = 25,
): Array<{ line: number; text: string; context: string }> {
  const clean = query.trim();
  if (!clean) return [];
  const needle = clean.toLowerCase();
  const lines = text.split(/\r?\n/);
  const hits: Array<{ line: number; text: string; context: string }> = [];

  for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
    const line = lines[i]!;
    if (line.toLowerCase().includes(needle)) {
      const prev = i > 0 ? lines[i - 1]!.trim() : '';
      const next = i + 1 < lines.length ? lines[i + 1]!.trim() : '';
      const ctx = [prev, line.trim(), next].filter(Boolean).join(' | ').slice(0, 260);
      hits.push({ line: i + 1, text: line.trim().slice(0, 200), context: ctx });
    }
  }
  return hits;
}

export function readTextLineRange(
  text: string,
  startLine = 1,
  endLine?: number,
  maxChars = 14_000,
): { startLine: number; endLine: number; totalLines: number; truncated: boolean; content: string } {
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const lo = Math.max(1, Math.min(totalLines, Math.trunc(startLine)));
  const hi = Math.max(lo, Math.min(totalLines, Math.trunc(endLine ?? lo + 119)));

  const out: string[] = [];
  let chars = 0;
  let actualEnd = lo - 1;
  let truncated = false;

  for (let i = lo; i <= hi; i++) {
    const formatted = `L${i}: ${lines[i - 1]!}`;
    if (chars + formatted.length > maxChars && out.length > 0) {
      truncated = true;
      break;
    }
    out.push(formatted);
    chars += formatted.length + 1;
    actualEnd = i;
  }

  return {
    startLine: lo,
    endLine: Math.max(lo, actualEnd),
    totalLines,
    truncated,
    content: out.join('\n'),
  };
}

export function queryJsonPath(rawText: string, pathExpr: string): { found: boolean; value: unknown } {
  const root = JSON.parse(rawText) as unknown;
  const trimmed = pathExpr.trim().replace(/^\$\.?/, '');
  if (!trimmed) return { found: true, value: root };
  const tokens = trimmed
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);
  let cur: unknown = root;
  for (const key of tokens) {
    if (cur === null || cur === undefined) return { found: false, value: null };
    if (Array.isArray(cur)) {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { found: false, value: null };
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      const obj = cur as Record<string, unknown>;
      if (!(key in obj)) return { found: false, value: null };
      cur = obj[key];
    } else {
      return { found: false, value: null };
    }
  }
  return { found: true, value: cur };
}

// -------------------------------------------------- unified attachment summary

export function summarizeAttachmentBytes(
  fileName: string,
  mimeType: string,
  bytes: Uint8Array,
  extra?: { pdfPageCount?: number },
): { kind: AttachmentKind; mimeType: string; summary: AttachmentSummary } {
  const { kind, mimeType: resolvedMime } = classifyAttachment(fileName, mimeType);
  const ext = extname(fileName).toLowerCase();

  if (kind === 'image') {
    const dims = sniffImageDimensions(bytes);
    const label = dims ? `${ext.replace('.', '').toUpperCase() || 'IMG'} ${dims.width}×${dims.height}` : `图像 (${Math.round(bytes.byteLength / 1024)} KB)`;
    return {
      kind,
      mimeType: resolvedMime,
      summary: { kind, preview: label, ...(dims ?? {}) },
    };
  }

  if (kind === 'table') {
    const sheets = parseTabularAttachment(bytes, fileName);
    const first = sheets[0];
    const rowCount = first?.rows.length ?? 0;
    const cols = first?.columns ?? [];
    const sampleRows = (first?.rows.slice(0, 4) ?? []).map((r) => {
      const obj: Record<string, string> = {};
      cols.forEach((c, idx) => {
        obj[c.sqlName] = (r[idx] ?? '').slice(0, 80);
      });
      return obj;
    });
    const colPreview = cols.slice(0, 5).map((c) => c.name).join(', ');
    const sheetNote = sheets.length > 1 ? `${sheets.length} 个工作表 · ` : '';
    return {
      kind,
      mimeType: resolvedMime,
      summary: {
        kind,
        preview: `${sheetNote}${rowCount} 行 × ${cols.length} 列${colPreview ? ` (${colPreview}${cols.length > 5 ? '…' : ''})` : ''}`,
        rowCount,
        sheetNames: sheets.map((s) => s.name),
        columns: cols,
        sampleRows,
      },
    };
  }

  if (kind === 'pdf') {
    const pages = extra?.pdfPageCount ?? 0;
    return {
      kind,
      mimeType: resolvedMime,
      summary: {
        kind,
        preview: pages > 0 ? `参考 PDF · ${pages} 页` : `参考 PDF (${Math.max(1, Math.round(bytes.byteLength / 1024))} KB)`,
        pageCount: pages || undefined,
      },
    };
  }

  if (kind === 'office') {
    if (ext === '.docx') {
      const { text, embeddedImages } = extractDocxContent(bytes);
      const lineCount = text ? text.split(/\r?\n/).length : 0;
      return {
        kind,
        mimeType: resolvedMime,
        summary: {
          kind,
          preview: `DOCX · ${lineCount} 行${embeddedImages.length ? ` · ${embeddedImages.length} 张内嵌图` : ''}`,
          lineCount,
          embeddedImages: embeddedImages.slice(0, 30),
        },
      };
    }
    if (ext === '.pptx') {
      const { slides, embeddedImages } = extractPptxSlides(bytes);
      return {
        kind,
        mimeType: resolvedMime,
        summary: {
          kind,
          preview: `PPTX · ${slides.length} 页幻灯片${embeddedImages.length ? ` · ${embeddedImages.length} 张内嵌图` : ''}`,
          pageCount: slides.length,
          embeddedImages: embeddedImages.slice(0, 30),
        },
      };
    }
  }

  // Structured (JSON/YAML/XML/SVD/DTS) or plain text / code / logs
  const text = new TextDecoder('utf-8').decode(bytes);
  const lineCount = text ? text.split(/\r?\n/).length : 0;
  let topLevelKeys: string[] | undefined;
  if (ext === '.json') {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        topLevelKeys = Object.keys(parsed as Record<string, unknown>).slice(0, 25);
      }
    } catch {
      // Malformed JSON still remains readable line-by-line.
    }
  } else if (ext === '.xml' || ext === '.svd') {
    const tagMatches = [...text.slice(0, 40_000).matchAll(/<peripheral>[\s\S]*?<name>([^<]+)<\/name>/g)].map((m) => m[1]!.trim());
    if (tagMatches.length > 0) topLevelKeys = [...new Set(tagMatches)].slice(0, 25);
  }

  const keyNote = topLevelKeys?.length ? ` · 键: ${topLevelKeys.slice(0, 5).join(', ')}${topLevelKeys.length > 5 ? '…' : ''}` : '';
  return {
    kind,
    mimeType: resolvedMime,
    summary: {
      kind,
      preview: `${ext.replace('.', '').toUpperCase() || 'TXT'} · ${lineCount} 行${keyNote}`,
      lineCount,
      topLevelKeys,
    },
  };
}
