/**
 * Automatic DOI / arXiv identifier extraction from PDF leading pages and
 * zero-Key academic metadata enrichment via Crossref, arXiv, OpenAlex, and
 * Semantic Scholar.
 */

import type { AcademicMetadata } from '../agent/types';
import { lookupPaper, type LiteratureClientOptions } from '../search/literatureSearch';
import { generateCitationKey } from './citationFormats';

const DOI_RE = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/;
const ARXIV_RE = /(?:arXiv\s*:\s*|arxiv\.org\/(?:abs|pdf)\/)(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)/i;

/** Scans leading PDF page text (or raw user string) for DOI and arXiv identifiers. */
export function extractIdentifiersFromText(text: string): { doi?: string; arxivId?: string } {
  const clean = text.slice(0, 20_000);
  const doiMatch = DOI_RE.exec(clean);
  const rawDoi = doiMatch?.[1]?.replace(/[.,;)\]]+$/, '');
  const arxivMatch = ARXIV_RE.exec(clean);
  const rawArxiv = arxivMatch?.[1]?.replace(/v\d+$/i, '');
  return {
    ...(rawDoi && rawDoi.length > 6 ? { doi: rawDoi } : {}),
    ...(rawArxiv ? { arxivId: rawArxiv } : {}),
  };
}

export interface MetadataEnrichmentResult {
  title?: string;
  metadata: AcademicMetadata;
  source: string;
  warnings?: string[];
}

/**
 * Queries Crossref / arXiv / OpenAlex / Semantic Scholar using explicit DOI,
 * arXiv ID, extracted identifiers from leading PDF text, or fallback title.
 */
export async function enrichAcademicMetadata(
  input: {
    doi?: string;
    arxivId?: string;
    title?: string;
    leadingText?: string;
  },
  options: LiteratureClientOptions = {},
): Promise<MetadataEnrichmentResult | null> {
  const extracted = input.leadingText ? extractIdentifiersFromText(input.leadingText) : {};
  const doi = input.doi?.trim() || extracted.doi;
  const arxivId = input.arxivId?.trim() || extracted.arxivId;
  const identifier = doi || (arxivId ? `arXiv:${arxivId}` : '') || input.title?.trim() || '';
  if (!identifier) return null;

  const res = await lookupPaper({ identifier }, options);
  if (!res.paper) return null;
  const p = res.paper;
  const authors = p.authors ?? [];
  const resolvedDoi = p.doi || doi;
  const resolvedArxiv = p.arxivId || arxivId;
  const citationKey = generateCitationKey({ authors, year: p.year, title: p.title || input.title });

  return {
    title: p.title || input.title,
    source: p.source,
    ...(res.warnings?.length ? { warnings: res.warnings } : {}),
    metadata: {
      ...(authors.length > 0 ? { authors } : {}),
      ...(p.year ? { year: p.year } : {}),
      ...(p.venue ? { venue: p.venue } : {}),
      ...(resolvedDoi ? { doi: resolvedDoi } : {}),
      ...(resolvedArxiv ? { arxivId: resolvedArxiv } : {}),
      ...(p.abstract ? { abstract: p.abstract } : {}),
      ...(p.url ? { url: p.url } : {}),
      citationKey,
    },
  };
}
