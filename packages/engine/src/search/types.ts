/**
 * Shared types for provider-native web search, dedicated BYOK web search APIs,
 * and open academic literature search engines (arXiv, OpenAlex, Semantic Scholar,
 * Crossref, PubMed).
 */

export type WebSearchProviderId =
  | 'native'
  | 'tavily'
  | 'exa'
  | 'brave'
  | 'serper'
  | 'bocha';

export type LiteratureSourceId =
  | 'openalex'
  | 'arxiv'
  | 'semantic_scholar'
  | 'crossref'
  | 'pubmed';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  source: string;
  publishedDate?: string;
}

export interface WebSearchResponse {
  provider: string;
  query: string;
  answer?: string;
  results: WebSearchResultItem[];
}

export interface LiteraturePaper {
  id: string;
  source: LiteratureSourceId;
  title: string;
  authors: string[];
  year?: number;
  venue?: string;
  citationCount?: number;
  influentialCitationCount?: number;
  doi?: string;
  arxivId?: string;
  pmid?: string;
  url: string;
  pdfUrl?: string;
  abstract?: string;
  tldr?: string;
}

export interface LiteratureSearchResponse {
  query: string;
  sourcesQueried: LiteratureSourceId[];
  papers: LiteraturePaper[];
  warnings?: string[];
}

export interface PaperLookupResponse {
  paper: LiteraturePaper | null;
  references?: LiteraturePaper[];
  citations?: LiteraturePaper[];
  warnings?: string[];
}

/** Runtime search configuration passed from the desktop host / web dev server to the engine. */
export interface SearchRuntimeConfig {
  /** Preferred general web search mode (`native` uses provider server-side search when supported). */
  webProvider: WebSearchProviderId;
  /** Enabled academic literature backends (default: OpenAlex, arXiv, Semantic Scholar, Crossref, PubMed). */
  literatureSources: LiteratureSourceId[];
  /** Maximum results returned per search tool call (default 8). */
  maxResults?: number;
  /** Decrypted search API keys (held strictly inside main / Node engine process). */
  apiKeys?: Partial<Record<Exclude<WebSearchProviderId, 'native'> | 'semantic_scholar', string>>;
  /** Optional custom fetch (e.g. Electron `net.fetch` to honour OS proxy settings). */
  fetch?: typeof globalThis.fetch;
}

export const DEFAULT_LITERATURE_SOURCES: readonly LiteratureSourceId[] = [
  'openalex',
  'arxiv',
  'semantic_scholar',
  'crossref',
  'pubmed',
];
