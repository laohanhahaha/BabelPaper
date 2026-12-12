/**
 * Zero-dependency BibTeX (`.bib`) and RIS (`.ris`) parser & exporter for
 * academic literature management in BabelPaper.
 */

import type { AcademicMetadata, WorkspaceDocument } from '../agent/types';

export interface CitationRecord {
  entryType?: string;
  citationKey?: string;
  title: string;
  authors: string[];
  year?: number;
  venue?: string;
  doi?: string;
  arxivId?: string;
  abstract?: string;
  url?: string;
  tags?: string[];
}

function cleanLatexText(raw: string): string {
  return raw
    .replace(/\r?\n/g, ' ')
    .replace(/\\["'`^~=.](?:\{([a-zA-Z])\}|([a-zA-Z]))/g, '$1$2')
    .replace(/\\&/g, '&')
    .replace(/\\%/g, '%')
    .replace(/\\_/g, '_')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeBibValue(raw: string): string {
  return raw.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
}

export function generateCitationKey(input: {
  authors?: readonly string[];
  year?: number;
  title?: string;
  fallbackId?: string;
}): string {
  const firstAuthor = input.authors?.[0]?.trim() ?? '';
  let surname = '';
  if (firstAuthor) {
    if (firstAuthor.includes(',')) {
      surname = firstAuthor.split(',')[0]!.trim();
    } else {
      const parts = firstAuthor.split(/\s+/).filter(Boolean);
      surname = parts[parts.length - 1] ?? '';
    }
  }
  const authorSlug = surname.toLowerCase().replace(/[^a-z0-9]/g, '') || 'paper';
  const yearPart = input.year && Number.isInteger(input.year) ? String(input.year) : 'nd';
  const stopWords = new Set(['a', 'an', 'the', 'of', 'on', 'in', 'for', 'to', 'with', 'via', 'by', 'and', 'from']);
  const titleWord =
    (input.title ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .find((w) => w.length >= 3 && !stopWords.has(w)) ?? (input.fallbackId?.slice(0, 6) || 'work');
  return `${authorSlug}${yearPart}${titleWord}`;
}

export function docToCitationRecord(doc: WorkspaceDocument): CitationRecord {
  const meta = doc.metadata ?? {};
  const authors = meta.authors?.filter(Boolean) ?? [];
  const citationKey =
    meta.citationKey?.trim() ||
    generateCitationKey({ authors, year: meta.year, title: doc.title, fallbackId: doc.docId });
  return {
    entryType: meta.venue ? 'inproceedings' : meta.arxivId ? 'misc' : 'article',
    citationKey,
    title: doc.title,
    authors,
    year: meta.year,
    venue: meta.venue,
    doi: meta.doi,
    arxivId: meta.arxivId,
    abstract: meta.abstract,
    url: meta.url,
    tags: doc.tags,
  };
}

/** Parses one or more BibTeX entries (`@article{...}`, `@inproceedings{...}`, etc.). */
export function parseBibTeX(raw: string): CitationRecord[] {
  const text = raw.replace(/^\uFEFF/, '');
  const records: CitationRecord[] = [];
  let i = 0;

  while (i < text.length) {
    const at = text.indexOf('@', i);
    if (at < 0) break;
    const typeMatch = /^@([a-zA-Z]+)\s*[{(]/.exec(text.slice(at));
    if (!typeMatch) {
      i = at + 1;
      continue;
    }
    const entryType = typeMatch[1]!.toLowerCase();
    const openPos = at + typeMatch[0].length - 1;
    const openChar = text[openPos]!;
    const closeChar = openChar === '{' ? '}' : ')';

    // Find matching closing delimiter with brace nesting.
    let depth = 0;
    let inQuotes = false;
    let endPos = -1;
    for (let j = openPos; j < text.length; j++) {
      const ch = text[j]!;
      if (ch === '"' && text[j - 1] !== '\\') {
        inQuotes = !inQuotes;
      } else if (!inQuotes) {
        if (ch === openChar) depth++;
        else if (ch === closeChar) {
          depth--;
          if (depth === 0) {
            endPos = j;
            break;
          }
        }
      }
    }
    if (endPos < 0) break;
    i = endPos + 1;

    if (entryType === 'comment' || entryType === 'preamble' || entryType === 'string') continue;

    const body = text.slice(openPos + 1, endPos).trim();
    const firstComma = body.indexOf(',');
    if (firstComma < 0) continue;
    const citationKey = body.slice(0, firstComma).trim();
    const fieldsRaw = body.slice(firstComma + 1);

    const fields: Record<string, string> = {};
    let p = 0;
    while (p < fieldsRaw.length) {
      while (p < fieldsRaw.length && /[\s,]/.test(fieldsRaw[p]!)) p++;
      if (p >= fieldsRaw.length) break;
      const keyStart = p;
      while (p < fieldsRaw.length && /[a-zA-Z0-9_-]/.test(fieldsRaw[p]!)) p++;
      const fieldName = fieldsRaw.slice(keyStart, p).toLowerCase();
      while (p < fieldsRaw.length && /\s/.test(fieldsRaw[p]!)) p++;
      if (fieldsRaw[p] !== '=') {
        while (p < fieldsRaw.length && fieldsRaw[p] !== ',') p++;
        continue;
      }
      p++; // skip '='
      while (p < fieldsRaw.length && /\s/.test(fieldsRaw[p]!)) p++;
      if (p >= fieldsRaw.length) break;

      let value = '';
      if (fieldsRaw[p] === '{') {
        let d = 0;
        const start = p + 1;
        while (p < fieldsRaw.length) {
          if (fieldsRaw[p] === '{' && fieldsRaw[p - 1] !== '\\') d++;
          else if (fieldsRaw[p] === '}' && fieldsRaw[p - 1] !== '\\') {
            d--;
            if (d === 0) {
              value = fieldsRaw.slice(start, p);
              p++;
              break;
            }
          }
          p++;
        }
      } else if (fieldsRaw[p] === '"') {
        const start = p + 1;
        p++;
        while (p < fieldsRaw.length) {
          if (fieldsRaw[p] === '"' && fieldsRaw[p - 1] !== '\\') {
            value = fieldsRaw.slice(start, p);
            p++;
            break;
          }
          p++;
        }
      } else {
        const start = p;
        while (p < fieldsRaw.length && fieldsRaw[p] !== ',' && fieldsRaw[p] !== '\n') p++;
        value = fieldsRaw.slice(start, p).trim();
      }
      if (fieldName && value) fields[fieldName] = cleanLatexText(value);
    }

    const title = fields.title ?? '';
    if (!title) continue;
    const authors = fields.author
      ? fields.author
          .split(/\s+and\s+/i)
          .map((a) => a.trim())
          .filter(Boolean)
      : [];
    const yearMatch = /\b(19|20)\d{2}\b/.exec(fields.year ?? fields.date ?? '');
    const year = yearMatch ? Number(yearMatch[0]) : undefined;
    const venue = fields.journal || fields.booktitle || fields.publisher || fields.series || undefined;
    const doi = fields.doi?.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim() || undefined;
    const arxivId =
      fields.eprint?.replace(/^arxiv:/i, '').trim() ||
      /(?:arxiv\.org\/(?:abs|pdf)\/)(\d{4}\.\d{4,5})/i.exec(fields.url ?? '')?.[1] ||
      undefined;
    const tags = fields.keywords
      ? fields.keywords
          .split(/[,;，；]/)
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined;

    records.push({
      entryType,
      citationKey: citationKey || generateCitationKey({ authors, year, title }),
      title,
      authors,
      ...(year ? { year } : {}),
      ...(venue ? { venue } : {}),
      ...(doi ? { doi } : {}),
      ...(arxivId ? { arxivId } : {}),
      ...(fields.abstract ? { abstract: fields.abstract } : {}),
      ...(fields.url ? { url: fields.url } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
    });
  }

  return records;
}

export function formatBibTeX(records: readonly CitationRecord[]): string {
  const usedKeys = new Set<string>();
  const blocks: string[] = [];

  for (const rec of records) {
    const type = rec.entryType || (rec.venue ? 'inproceedings' : rec.arxivId ? 'misc' : 'article');
    let key = (rec.citationKey || generateCitationKey(rec)).replace(/[^a-zA-Z0-9_:-]/g, '');
    if (!key) key = 'ref';
    let suffix = 2;
    let uniqueKey = key;
    while (usedKeys.has(uniqueKey)) {
      uniqueKey = `${key}_${suffix++}`;
    }
    usedKeys.add(uniqueKey);

    const lines: string[] = [`@${type}{${uniqueKey},`];
    lines.push(`  title = {${escapeBibValue(rec.title)}},`);
    if (rec.authors.length > 0) {
      lines.push(`  author = {${rec.authors.map(escapeBibValue).join(' and ')}},`);
    }
    if (rec.year) lines.push(`  year = {${rec.year}},`);
    if (rec.venue) {
      const venueField = type === 'inproceedings' ? 'booktitle' : 'journal';
      lines.push(`  ${venueField} = {${escapeBibValue(rec.venue)}},`);
    }
    if (rec.doi) lines.push(`  doi = {${escapeBibValue(rec.doi)}},`);
    if (rec.arxivId) {
      lines.push(`  eprint = {${escapeBibValue(rec.arxivId)}},`);
      lines.push(`  archivePrefix = {arXiv},`);
    }
    if (rec.url) lines.push(`  url = {${escapeBibValue(rec.url)}},`);
    if (rec.tags && rec.tags.length > 0) {
      lines.push(`  keywords = {${rec.tags.map(escapeBibValue).join(', ')}},`);
    }
    if (rec.abstract) {
      lines.push(`  abstract = {${escapeBibValue(rec.abstract.slice(0, 1200))}},`);
    }
    lines.push('}');
    blocks.push(lines.join('\n'));
  }

  return blocks.join('\n\n') + (blocks.length > 0 ? '\n' : '');
}

/** Parses standard RIS bibliographic records (`.ris`). */
export function parseRIS(raw: string): CitationRecord[] {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  const records: CitationRecord[] = [];
  let cur: {
    entryType?: string;
    title?: string;
    authors: string[];
    year?: number;
    venue?: string;
    doi?: string;
    arxivId?: string;
    abstract?: string;
    url?: string;
    tags: string[];
  } | null = null;

  const flush = () => {
    if (!cur || !cur.title) {
      cur = null;
      return;
    }
    records.push({
      entryType: cur.entryType,
      citationKey: generateCitationKey({ authors: cur.authors, year: cur.year, title: cur.title }),
      title: cur.title,
      authors: cur.authors,
      ...(cur.year ? { year: cur.year } : {}),
      ...(cur.venue ? { venue: cur.venue } : {}),
      ...(cur.doi ? { doi: cur.doi } : {}),
      ...(cur.arxivId ? { arxivId: cur.arxivId } : {}),
      ...(cur.abstract ? { abstract: cur.abstract } : {}),
      ...(cur.url ? { url: cur.url } : {}),
      ...(cur.tags.length > 0 ? { tags: [...new Set(cur.tags)] } : {}),
    });
    cur = null;
  };

  for (const line of lines) {
    const match = /^([A-Z0-9]{2})\s{1,2}-\s?(.*)$/.exec(line);
    if (!match) continue;
    const tag = match[1]!;
    const val = match[2]!.trim();

    if (tag === 'TY') {
      flush();
      cur = {
        entryType: val === 'CONF' || val === 'CPAPER' ? 'inproceedings' : val === 'BOOK' ? 'book' : 'article',
        authors: [],
        tags: [],
      };
      continue;
    }
    if (tag === 'ER') {
      flush();
      continue;
    }
    if (!cur) cur = { authors: [], tags: [] };
    if (!val) continue;

    switch (tag) {
      case 'TI':
      case 'T1':
        if (!cur.title) cur.title = val;
        break;
      case 'AU':
      case 'A1':
        cur.authors.push(val);
        break;
      case 'PY':
      case 'Y1': {
        const y = /\b(19|20)\d{2}\b/.exec(val);
        if (y && !cur.year) cur.year = Number(y[0]);
        break;
      }
      case 'JO':
      case 'JF':
      case 'T2':
      case 'BT':
        if (!cur.venue) cur.venue = val;
        break;
      case 'DO':
        cur.doi = val.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim();
        break;
      case 'AB':
      case 'N2':
        if (!cur.abstract) cur.abstract = val;
        break;
      case 'UR':
        if (!cur.url) cur.url = val;
        if (!cur.arxivId) {
          const ax = /arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})/i.exec(val);
          if (ax) cur.arxivId = ax[1];
        }
        break;
      case 'KW':
        cur.tags.push(val);
        break;
    }
  }
  flush();
  return records;
}

export function formatRIS(records: readonly CitationRecord[]): string {
  const out: string[] = [];
  for (const rec of records) {
    const ty = rec.entryType === 'inproceedings' ? 'CPAPER' : rec.entryType === 'book' ? 'BOOK' : 'JOUR';
    const lines: string[] = [`TY  - ${ty}`, `TI  - ${escapeBibValue(rec.title)}`];
    for (const a of rec.authors) lines.push(`AU  - ${escapeBibValue(a)}`);
    if (rec.year) lines.push(`PY  - ${rec.year}`);
    if (rec.venue) lines.push(`JO  - ${escapeBibValue(rec.venue)}`);
    if (rec.doi) lines.push(`DO  - ${escapeBibValue(rec.doi)}`);
    if (rec.url) lines.push(`UR  - ${escapeBibValue(rec.url)}`);
    else if (rec.arxivId) lines.push(`UR  - https://arxiv.org/abs/${escapeBibValue(rec.arxivId)}`);
    if (rec.abstract) lines.push(`AB  - ${escapeBibValue(rec.abstract.slice(0, 1200))}`);
    for (const kw of rec.tags ?? []) lines.push(`KW  - ${escapeBibValue(kw)}`);
    lines.push('ER  - ');
    out.push(lines.join('\r\n'));
  }
  return out.join('\r\n\r\n') + (out.length > 0 ? '\r\n' : '');
}

export function citationToAcademicMetadata(rec: CitationRecord): AcademicMetadata {
  return {
    ...(rec.authors.length > 0 ? { authors: rec.authors } : {}),
    ...(rec.year ? { year: rec.year } : {}),
    ...(rec.venue ? { venue: rec.venue } : {}),
    ...(rec.doi ? { doi: rec.doi } : {}),
    ...(rec.arxivId ? { arxivId: rec.arxivId } : {}),
    ...(rec.abstract ? { abstract: rec.abstract } : {}),
    ...(rec.citationKey ? { citationKey: rec.citationKey } : {}),
    ...(rec.url ? { url: rec.url } : {}),
  };
}
