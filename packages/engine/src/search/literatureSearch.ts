/**
 * Multi-source academic literature search & citation lookup adapters:
 * - OpenAlex (250M+ scholarly works across IEEE/ACM/Springer/Nature/arXiv, zero-key)
 * - arXiv (CS/EE/Physics/Math preprints with direct PDF links, zero-key)
 * - Semantic Scholar Graph API (citation counts, TL;DR, reference/citation graph; free + optional key)
 * - Crossref (authoritative DOI & bibliographic metadata, zero-key)
 * - PubMed E-utilities (biomedical & life sciences, zero-key)
 */

import {
  DEFAULT_LITERATURE_SOURCES,
  type LiteraturePaper,
  type LiteratureSearchResponse,
  type LiteratureSourceId,
  type PaperLookupResponse,
} from './types';

const USER_AGENT = 'BabelPaper/0.1 (Academic Paper & Technical Manual Reader)';
const DEFAULT_TIMEOUT_MS = 14_000;

export interface LiteratureClientOptions {
  fetch?: typeof globalThis.fetch;
  semanticScholarApiKey?: string;
  timeoutMs?: number;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  options: LiteratureClientOptions,
): Promise<Response> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    return await fetchImpl(url, {
      ...init,
      headers: {
        'User-Agent': USER_AGENT,
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function cleanSnippet(text: string | undefined | null, maxChars = 480): string | undefined {
  if (!text) return undefined;
  const cleaned = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function normalizeDoi(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '');
  return trimmed.length > 3 ? trimmed : undefined;
}

function normalizeArxivId(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const match = raw.match(/(?:arxiv\.org\/(?:abs|pdf)\/|^arxiv:|^)(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)/i);
  return match?.[1]?.replace(/v\d+$/i, '');
}

/** Reconstructs plain text from OpenAlex's `abstract_inverted_index`. */
function reconstructOpenAlexAbstract(index?: Record<string, number[]> | null): string | undefined {
  if (!index || typeof index !== 'object') return undefined;
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (Number.isInteger(pos) && pos >= 0 && pos < 1200) {
        words[pos] = word;
      }
    }
  }
  const joined = words.filter(Boolean).join(' ');
  return cleanSnippet(joined, 500);
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function extractXmlTag(block: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i');
  const match = re.exec(block);
  return match?.[1] ? decodeXmlEntities(match[1].replace(/\s+/g, ' ').trim()) : undefined;
}

function extractXmlAllTags(block: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi');
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    if (match[1]) out.push(decodeXmlEntities(match[1].replace(/\s+/g, ' ').trim()));
  }
  return out;
}

/** Searches OpenAlex (`api.openalex.org/works`), zero API key required. */
export async function searchOpenAlex(
  query: string,
  limit = 6,
  yearFrom?: number,
  options: LiteratureClientOptions = {},
): Promise<LiteraturePaper[]> {
  const params = new URLSearchParams({
    search: query,
    'per-page': String(Math.max(1, Math.min(20, limit))),
    select: 'id,doi,display_name,publication_year,cited_by_count,authorships,primary_location,open_access,abstract_inverted_index',
  });
  if (yearFrom && Number.isInteger(yearFrom)) {
    params.set('filter', `publication_year:>=${yearFrom}`);
  }
  const res = await fetchWithTimeout(`https://api.openalex.org/works?${params.toString()}`, {}, options);
  if (!res.ok) throw new Error(`OpenAlex HTTP ${res.status}`);
  const data = (await res.json()) as {
    results?: Array<{
      id?: string;
      doi?: string;
      display_name?: string;
      publication_year?: number;
      cited_by_count?: number;
      authorships?: Array<{ author?: { display_name?: string } }>;
      primary_location?: { source?: { display_name?: string }; landing_page_url?: string; pdf_url?: string };
      open_access?: { oa_url?: string };
      abstract_inverted_index?: Record<string, number[]>;
    }>;
  };
  return (data.results ?? [])
    .filter((w) => w.display_name)
    .map((w): LiteraturePaper => {
      const doi = normalizeDoi(w.doi);
      const url = w.primary_location?.landing_page_url || (doi ? `https://doi.org/${doi}` : w.id || '');
      const pdfUrl = w.primary_location?.pdf_url || w.open_access?.oa_url || undefined;
      return {
        id: w.id || doi || w.display_name!,
        source: 'openalex',
        title: w.display_name!,
        authors: (w.authorships ?? [])
          .map((a) => a.author?.display_name)
          .filter((n): n is string => Boolean(n))
          .slice(0, 8),
        year: w.publication_year,
        venue: w.primary_location?.source?.display_name || undefined,
        citationCount: typeof w.cited_by_count === 'number' ? w.cited_by_count : undefined,
        doi,
        arxivId: normalizeArxivId(url) ?? normalizeArxivId(pdfUrl),
        url,
        pdfUrl,
        abstract: reconstructOpenAlexAbstract(w.abstract_inverted_index),
      };
    });
}

/** Searches arXiv Atom API (`export.arxiv.org/api/query`), zero API key required. */
export async function searchArxiv(
  query: string,
  limit = 6,
  options: LiteratureClientOptions = {},
): Promise<LiteraturePaper[]> {
  const cleanQ = query.trim();
  const isRawQuery = /^(all|ti|au|abs|cat|id):/i.test(cleanQ);
  const arxivId = normalizeArxivId(cleanQ);
  const params = new URLSearchParams({
    max_results: String(Math.max(1, Math.min(20, limit))),
  });
  if (arxivId && cleanQ.length < 40) {
    params.set('id_list', arxivId);
  } else {
    params.set('search_query', isRawQuery ? cleanQ : `all:${cleanQ}`);
    params.set('sortBy', 'relevance');
    params.set('sortOrder', 'descending');
  }
  const res = await fetchWithTimeout(`https://export.arxiv.org/api/query?${params.toString()}`, {}, options);
  if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`);
  const xml = await res.text();
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/gi) ?? [];
  const papers: LiteraturePaper[] = [];
  for (const entry of entries) {
    const title = extractXmlTag(entry, 'title');
    const idUrl = extractXmlTag(entry, 'id');
    if (!title || !idUrl) continue;
    const extractedId = normalizeArxivId(idUrl);
    const published = extractXmlTag(entry, 'published');
    const year = published ? Number(published.slice(0, 4)) || undefined : undefined;
    const summary = cleanSnippet(extractXmlTag(entry, 'summary'), 520);
    const authors = extractXmlAllTags(entry, 'name').slice(0, 8);
    const doi = normalizeDoi(extractXmlTag(entry, 'arxiv:doi'));
    const journalRef = extractXmlTag(entry, 'arxiv:journal_ref');
    const primaryCat = /<arxiv:primary_category[^>]*term="([^"]+)"/i.exec(entry)?.[1];
    const absUrl = extractedId ? `https://arxiv.org/abs/${extractedId}` : idUrl;
    const pdfUrl = extractedId ? `https://arxiv.org/pdf/${extractedId}.pdf` : undefined;
    papers.push({
      id: extractedId ? `arxiv:${extractedId}` : idUrl,
      source: 'arxiv',
      title,
      authors,
      year,
      venue: journalRef || (primaryCat ? `arXiv (${primaryCat})` : 'arXiv'),
      doi,
      arxivId: extractedId,
      url: absUrl,
      pdfUrl,
      abstract: summary,
    });
  }
  return papers;
}

interface SemanticScholarPaperRaw {
  paperId?: string;
  title?: string;
  year?: number;
  venue?: string;
  citationCount?: number;
  influentialCitationCount?: number;
  url?: string;
  abstract?: string;
  tldr?: { text?: string } | null;
  openAccessPdf?: { url?: string } | null;
  externalIds?: { DOI?: string; ArXiv?: string; PubMed?: string };
  authors?: Array<{ name?: string }>;
}

function mapSemanticScholarPaper(raw: SemanticScholarPaperRaw): LiteraturePaper | null {
  if (!raw.title) return null;
  const doi = normalizeDoi(raw.externalIds?.DOI);
  const arxivId = normalizeArxivId(raw.externalIds?.ArXiv);
  const url =
    raw.url ||
    (doi ? `https://doi.org/${doi}` : arxivId ? `https://arxiv.org/abs/${arxivId}` : '');
  return {
    id: raw.paperId || doi || arxivId || raw.title,
    source: 'semantic_scholar',
    title: raw.title,
    authors: (raw.authors ?? []).map((a) => a.name).filter((n): n is string => Boolean(n)).slice(0, 8),
    year: raw.year,
    venue: raw.venue || undefined,
    citationCount: typeof raw.citationCount === 'number' ? raw.citationCount : undefined,
    influentialCitationCount:
      typeof raw.influentialCitationCount === 'number' ? raw.influentialCitationCount : undefined,
    doi,
    arxivId,
    pmid: raw.externalIds?.PubMed,
    url,
    pdfUrl: raw.openAccessPdf?.url || (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined),
    abstract: cleanSnippet(raw.abstract, 500),
    tldr: cleanSnippet(raw.tldr?.text, 300),
  };
}

/** Searches Semantic Scholar Graph API (free + optional `x-api-key` for higher dedicated quota). */
export async function searchSemanticScholar(
  query: string,
  limit = 6,
  yearFrom?: number,
  options: LiteratureClientOptions = {},
): Promise<LiteraturePaper[]> {
  const params = new URLSearchParams({
    query,
    limit: String(Math.max(1, Math.min(20, limit))),
    fields:
      'paperId,title,year,venue,citationCount,influentialCitationCount,url,abstract,tldr,openAccessPdf,externalIds,authors',
  });
  if (yearFrom && Number.isInteger(yearFrom)) {
    params.set('year', `${yearFrom}-`);
  }
  const headers: Record<string, string> = {};
  if (options.semanticScholarApiKey) {
    headers['x-api-key'] = options.semanticScholarApiKey;
  }
  const res = await fetchWithTimeout(
    `https://api.semanticscholar.org/graph/v1/paper/search?${params.toString()}`,
    { headers },
    options,
  );
  if (!res.ok) throw new Error(`Semantic Scholar HTTP ${res.status}`);
  const data = (await res.json()) as { data?: SemanticScholarPaperRaw[] };
  return (data.data ?? [])
    .map(mapSemanticScholarPaper)
    .filter((p): p is LiteraturePaper => p !== null);
}

/** Searches Crossref (`api.crossref.org/works`), zero API key required. */
export async function searchCrossref(
  query: string,
  limit = 5,
  yearFrom?: number,
  options: LiteratureClientOptions = {},
): Promise<LiteraturePaper[]> {
  const params = new URLSearchParams({
    query,
    rows: String(Math.max(1, Math.min(15, limit))),
    select: 'DOI,title,author,issued,container-title,is-referenced-by-count,URL,abstract',
  });
  if (yearFrom && Number.isInteger(yearFrom)) {
    params.set('filter', `from-pub-date:${yearFrom}`);
  }
  const res = await fetchWithTimeout(`https://api.crossref.org/works?${params.toString()}`, {}, options);
  if (!res.ok) throw new Error(`Crossref HTTP ${res.status}`);
  const data = (await res.json()) as {
    message?: {
      items?: Array<{
        DOI?: string;
        title?: string[];
        author?: Array<{ given?: string; family?: string; name?: string }>;
        issued?: { 'date-parts'?: number[][] };
        'container-title'?: string[];
        'is-referenced-by-count'?: number;
        URL?: string;
        abstract?: string;
      }>;
    };
  };
  return (data.message?.items ?? [])
    .filter((item) => item.title?.[0])
    .map((item): LiteraturePaper => {
      const doi = normalizeDoi(item.DOI);
      const authors = (item.author ?? [])
        .map((a) => a.name || [a.given, a.family].filter(Boolean).join(' '))
        .filter(Boolean)
        .slice(0, 8);
      return {
        id: doi ? `doi:${doi}` : item.title![0]!,
        source: 'crossref',
        title: item.title![0]!,
        authors,
        year: item.issued?.['date-parts']?.[0]?.[0],
        venue: item['container-title']?.[0] || undefined,
        citationCount:
          typeof item['is-referenced-by-count'] === 'number' ? item['is-referenced-by-count'] : undefined,
        doi,
        url: item.URL || (doi ? `https://doi.org/${doi}` : ''),
        abstract: cleanSnippet(item.abstract, 480),
      };
    });
}

/** Searches PubMed E-utilities (`esearch` + `esummary`), zero API key required. */
export async function searchPubMed(
  query: string,
  limit = 5,
  yearFrom?: number,
  options: LiteratureClientOptions = {},
): Promise<LiteraturePaper[]> {
  const searchParams = new URLSearchParams({
    db: 'pubmed',
    term: yearFrom ? `${query} AND (${yearFrom}[pdat] : 3000[pdat])` : query,
    retmax: String(Math.max(1, Math.min(15, limit))),
    retmode: 'json',
    sort: 'relevance',
  });
  const searchRes = await fetchWithTimeout(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?${searchParams.toString()}`,
    {},
    options,
  );
  if (!searchRes.ok) throw new Error(`PubMed esearch HTTP ${searchRes.status}`);
  const searchJson = (await searchRes.json()) as { esearchresult?: { idlist?: string[] } };
  const ids = searchJson.esearchresult?.idlist ?? [];
  if (ids.length === 0) return [];

  const sumParams = new URLSearchParams({
    db: 'pubmed',
    id: ids.join(','),
    retmode: 'json',
  });
  const sumRes = await fetchWithTimeout(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?${sumParams.toString()}`,
    {},
    options,
  );
  if (!sumRes.ok) throw new Error(`PubMed esummary HTTP ${sumRes.status}`);
  const sumJson = (await sumRes.json()) as {
    result?: Record<
      string,
      {
        uid?: string;
        title?: string;
        pubdate?: string;
        fulljournalname?: string;
        source?: string;
        authors?: Array<{ name?: string }>;
        articleids?: Array<{ idtype?: string; value?: string }>;
      }
    >;
  };

  const papers: LiteraturePaper[] = [];
  for (const id of ids) {
    const item = sumJson.result?.[id];
    if (!item?.title) continue;
    const doi = normalizeDoi(item.articleids?.find((a) => a.idtype === 'doi')?.value);
    const yearMatch = item.pubdate?.match(/\b(19|20)\d{2}\b/);
    papers.push({
      id: `pmid:${id}`,
      source: 'pubmed',
      title: item.title.replace(/\.$/, ''),
      authors: (item.authors ?? []).map((a) => a.name).filter((n): n is string => Boolean(n)).slice(0, 8),
      year: yearMatch ? Number(yearMatch[0]) : undefined,
      venue: item.fulljournalname || item.source || 'PubMed',
      doi,
      pmid: id,
      url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
    });
  }
  return papers;
}

function dedupeKey(paper: LiteraturePaper): string {
  if (paper.doi) return `doi:${paper.doi.toLowerCase()}`;
  if (paper.arxivId) return `arxiv:${paper.arxivId.toLowerCase()}`;
  if (paper.pmid) return `pmid:${paper.pmid}`;
  return `title:${paper.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')}`;
}

function mergePaper(existing: LiteraturePaper, incoming: LiteraturePaper): LiteraturePaper {
  return {
    ...existing,
    authors: existing.authors.length >= incoming.authors.length ? existing.authors : incoming.authors,
    year: existing.year ?? incoming.year,
    venue: existing.venue || incoming.venue,
    citationCount: Math.max(existing.citationCount ?? -1, incoming.citationCount ?? -1) >= 0
      ? Math.max(existing.citationCount ?? 0, incoming.citationCount ?? 0)
      : undefined,
    influentialCitationCount: existing.influentialCitationCount ?? incoming.influentialCitationCount,
    doi: existing.doi ?? incoming.doi,
    arxivId: existing.arxivId ?? incoming.arxivId,
    pmid: existing.pmid ?? incoming.pmid,
    pdfUrl: existing.pdfUrl ?? incoming.pdfUrl,
    abstract: existing.abstract && existing.abstract.length >= (incoming.abstract?.length ?? 0)
      ? existing.abstract
      : incoming.abstract,
    tldr: existing.tldr ?? incoming.tldr,
  };
}

/**
 * Fans out across configured academic literature sources in parallel, merges
 * duplicates by DOI / arXiv ID / normalized title, and returns cleanly ranked
 * results with clickable URLs and citation counts.
 */
export async function searchLiterature(
  request: {
    query: string;
    source?: LiteratureSourceId | 'auto';
    limit?: number;
    yearFrom?: number;
    enabledSources?: readonly LiteratureSourceId[];
  },
  options: LiteratureClientOptions = {},
): Promise<LiteratureSearchResponse> {
  const limit = Math.max(1, Math.min(20, request.limit ?? 8));
  const enabled = request.enabledSources?.length ? [...request.enabledSources] : [...DEFAULT_LITERATURE_SOURCES];

  let targets: LiteratureSourceId[];
  if (request.source && request.source !== 'auto') {
    targets = [request.source];
  } else {
    // In `auto` mode, query fast open scholarly engines in parallel (OpenAlex + arXiv + Semantic Scholar if enabled).
    const preferredOrder: LiteratureSourceId[] = ['openalex', 'arxiv', 'semantic_scholar', 'crossref', 'pubmed'];
    const defaultAuto = preferredOrder.filter((s) => enabled.includes(s)).slice(0, 3);
    targets = defaultAuto.length > 0 ? defaultAuto : ['openalex', 'arxiv'];
  }

  const perSourceLimit = Math.max(3, Math.ceil((limit * 1.2) / targets.length));
  const warnings: string[] = [];

  const settled = await Promise.all(
    targets.map(async (src) => {
      try {
        switch (src) {
          case 'openalex':
            return await searchOpenAlex(request.query, perSourceLimit, request.yearFrom, options);
          case 'arxiv':
            return await searchArxiv(request.query, perSourceLimit, options);
          case 'semantic_scholar':
            return await searchSemanticScholar(request.query, perSourceLimit, request.yearFrom, options);
          case 'crossref':
            return await searchCrossref(request.query, perSourceLimit, request.yearFrom, options);
          case 'pubmed':
            return await searchPubMed(request.query, perSourceLimit, request.yearFrom, options);
        }
      } catch (error) {
        warnings.push(`${src}: ${error instanceof Error ? error.message : String(error)}`);
        return [] as LiteraturePaper[];
      }
    }),
  );

  const merged = new Map<string, LiteraturePaper>();
  for (const list of settled) {
    for (const paper of list) {
      const key = dedupeKey(paper);
      const prev = merged.get(key);
      merged.set(key, prev ? mergePaper(prev, paper) : paper);
    }
  }

  const papers = [...merged.values()].slice(0, limit);
  return {
    query: request.query,
    sourcesQueried: targets,
    papers,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Looks up a specific paper by DOI, arXiv ID, Semantic Scholar ID, or exact
 * title, and optionally retrieves its cited references and citing papers.
 */
export async function lookupPaper(
  request: {
    identifier: string;
    includeCitations?: boolean;
    includeReferences?: boolean;
    limit?: number;
  },
  options: LiteratureClientOptions = {},
): Promise<PaperLookupResponse> {
  const raw = request.identifier.trim();
  const limit = Math.max(1, Math.min(15, request.limit ?? 8));
  const warnings: string[] = [];
  const doi = normalizeDoi(raw.includes('10.') ? raw : undefined);
  const arxivId = normalizeArxivId(raw);

  // 1. Prefer Semantic Scholar direct lookup (gives citation graph + TL;DR + metadata in 1 call)
  const s2Id = doi
    ? `DOI:${doi}`
    : arxivId
      ? `ARXIV:${arxivId}`
      : /^[a-f0-9]{40}$/i.test(raw)
        ? raw
        : null;

  if (s2Id) {
    const headers: Record<string, string> = {};
    if (options.semanticScholarApiKey) headers['x-api-key'] = options.semanticScholarApiKey;
    const fields = [
      'paperId',
      'title',
      'year',
      'venue',
      'citationCount',
      'influentialCitationCount',
      'url',
      'abstract',
      'tldr',
      'openAccessPdf',
      'externalIds',
      'authors',
      ...(request.includeCitations ? ['citations.title', 'citations.year', 'citations.venue', 'citations.citationCount', 'citations.url', 'citations.externalIds', 'citations.authors'] : []),
      ...(request.includeReferences ? ['references.title', 'references.year', 'references.venue', 'references.citationCount', 'references.url', 'references.externalIds', 'references.authors'] : []),
    ].join(',');
    try {
      const res = await fetchWithTimeout(
        `https://api.semanticscholar.org/graph/v1/paper/${encodeURIComponent(s2Id)}?fields=${encodeURIComponent(fields)}`,
        { headers },
        options,
      );
      if (res.ok) {
        const data = (await res.json()) as SemanticScholarPaperRaw & {
          citations?: SemanticScholarPaperRaw[];
          references?: SemanticScholarPaperRaw[];
        };
        const paper = mapSemanticScholarPaper(data);
        if (paper) {
          const citations = request.includeCitations
            ? (data.citations ?? [])
                .map(mapSemanticScholarPaper)
                .filter((p): p is LiteraturePaper => p !== null)
                .sort((a, b) => (b.citationCount ?? 0) - (a.citationCount ?? 0))
                .slice(0, limit)
            : undefined;
          const references = request.includeReferences
            ? (data.references ?? [])
                .map(mapSemanticScholarPaper)
                .filter((p): p is LiteraturePaper => p !== null)
                .sort((a, b) => (b.citationCount ?? 0) - (a.citationCount ?? 0))
                .slice(0, limit)
            : undefined;
          return { paper, citations, references };
        }
      } else {
        warnings.push(`Semantic Scholar HTTP ${res.status}`);
      }
    } catch (error) {
      warnings.push(`Semantic Scholar: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 2. Direct fallback to arXiv or Crossref / OpenAlex
  if (arxivId) {
    try {
      const hits = await searchArxiv(arxivId, 1, options);
      if (hits[0]) return { paper: hits[0], ...(warnings.length ? { warnings } : {}) };
    } catch (error) {
      warnings.push(`arXiv: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (doi) {
    try {
      const res = await fetchWithTimeout(
        `https://api.crossref.org/works/${encodeURIComponent(doi)}`,
        {},
        options,
      );
      if (res.ok) {
        const json = (await res.json()) as {
          message?: {
            DOI?: string;
            title?: string[];
            author?: Array<{ given?: string; family?: string; name?: string }>;
            issued?: { 'date-parts'?: number[][] };
            'container-title'?: string[];
            'is-referenced-by-count'?: number;
            URL?: string;
            abstract?: string;
          };
        };
        const m = json.message;
        if (m?.title?.[0]) {
          return {
            paper: {
              id: `doi:${doi}`,
              source: 'crossref',
              title: m.title[0],
              authors: (m.author ?? [])
                .map((a) => a.name || [a.given, a.family].filter(Boolean).join(' '))
                .filter(Boolean)
                .slice(0, 8),
              year: m.issued?.['date-parts']?.[0]?.[0],
              venue: m['container-title']?.[0],
              citationCount: m['is-referenced-by-count'],
              doi,
              url: m.URL || `https://doi.org/${doi}`,
              abstract: cleanSnippet(m.abstract, 600),
            },
            ...(warnings.length ? { warnings } : {}),
          };
        }
      }
    } catch (error) {
      warnings.push(`Crossref: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 3. Title search fallback via OpenAlex
  try {
    const hits = await searchOpenAlex(raw, 1, undefined, options);
    return { paper: hits[0] ?? null, ...(warnings.length ? { warnings } : {}) };
  } catch (error) {
    warnings.push(`OpenAlex: ${error instanceof Error ? error.message : String(error)}`);
    return { paper: null, warnings };
  }
}
