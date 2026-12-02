/**
 * Mainstream BYOK general web search API adapters (Tavily, Exa, Brave Search,
 * Serper Google Search, Bocha, and StepFun `/v1/search`).
 *
 * Keys are supplied exclusively by the host process (Electron main / Node dev
 * server) and never exposed to renderer code.
 */

import type { WebSearchProviderId, WebSearchResponse, WebSearchResultItem } from './types';

const DEFAULT_TIMEOUT_MS = 14_000;

export interface WebSearchCallOptions {
  provider: Exclude<WebSearchProviderId, 'native'> | 'stepfun';
  query: string;
  apiKey: string;
  maxResults?: number;
  topic?: 'general' | 'research' | 'news';
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

function cleanSnippet(raw?: string | null, maxChars = 420): string {
  if (!raw) return '';
  const text = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

async function fetchJson(
  url: string,
  init: RequestInit,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${body ? `: ${body.slice(0, 180)}` : ''}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function runWebSearch(options: WebSearchCallOptions): Promise<WebSearchResponse> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResults = Math.max(1, Math.min(15, options.maxResults ?? 6));
  const query = options.query.trim();
  const apiKey = options.apiKey.trim();

  if (!query) throw new Error('搜索关键词不能为空');
  if (!apiKey) throw new Error(`尚未配置 ${options.provider} 搜索 API Key`);

  switch (options.provider) {
    case 'tavily': {
      const data = (await fetchJson(
        'https://api.tavily.com/search',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            api_key: apiKey,
            query,
            max_results: maxResults,
            search_depth: options.topic === 'research' ? 'advanced' : 'basic',
            topic: options.topic === 'news' ? 'news' : 'general',
            include_answer: true,
          }),
        },
        fetchImpl,
        timeoutMs,
      )) as {
        answer?: string;
        results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
      };
      const results: WebSearchResultItem[] = (data.results ?? [])
        .filter((r) => r.url)
        .map((r) => ({
          title: r.title || r.url!,
          url: r.url!,
          snippet: cleanSnippet(r.content),
          source: 'Tavily',
          publishedDate: r.published_date,
        }));
      return { provider: 'Tavily', query, answer: data.answer, results };
    }

    case 'exa': {
      const data = (await fetchJson(
        'https://api.exa.ai/search',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
          },
          body: JSON.stringify({
            query,
            numResults: maxResults,
            type: 'auto',
            ...(options.topic === 'research' ? { category: 'research paper' } : {}),
            contents: {
              highlights: { numSentences: 3 },
            },
          }),
        },
        fetchImpl,
        timeoutMs,
      )) as {
        results?: Array<{
          title?: string;
          url?: string;
          text?: string;
          highlights?: string[];
          publishedDate?: string;
        }>;
      };
      const results: WebSearchResultItem[] = (data.results ?? [])
        .filter((r) => r.url)
        .map((r) => ({
          title: r.title || r.url!,
          url: r.url!,
          snippet: cleanSnippet(r.highlights?.join(' ') || r.text),
          source: 'Exa',
          publishedDate: r.publishedDate,
        }));
      return { provider: 'Exa', query, results };
    }

    case 'brave': {
      const params = new URLSearchParams({ q: query, count: String(maxResults) });
      const data = (await fetchJson(
        `https://api.search.brave.com/res/v1/web/search?${params.toString()}`,
        {
          headers: {
            Accept: 'application/json',
            'X-Subscription-Token': apiKey,
          },
        },
        fetchImpl,
        timeoutMs,
      )) as {
        web?: {
          results?: Array<{ title?: string; url?: string; description?: string; age?: string }>;
        };
      };
      const results: WebSearchResultItem[] = (data.web?.results ?? [])
        .filter((r) => r.url)
        .map((r) => ({
          title: r.title || r.url!,
          url: r.url!,
          snippet: cleanSnippet(r.description),
          source: 'Brave',
          publishedDate: r.age,
        }));
      return { provider: 'Brave Search', query, results };
    }

    case 'serper': {
      const endpoint =
        options.topic === 'research'
          ? 'https://google.serper.dev/scholar'
          : 'https://google.serper.dev/search';
      const data = (await fetchJson(
        endpoint,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-API-KEY': apiKey,
          },
          body: JSON.stringify({ q: query, num: maxResults }),
        },
        fetchImpl,
        timeoutMs,
      )) as {
        answerBox?: { answer?: string; snippet?: string };
        organic?: Array<{ title?: string; link?: string; snippet?: string; date?: string; year?: string }>;
      };
      const results: WebSearchResultItem[] = (data.organic ?? [])
        .filter((r) => r.link)
        .map((r) => ({
          title: r.title || r.link!,
          url: r.link!,
          snippet: cleanSnippet(r.snippet),
          source: options.topic === 'research' ? 'Google Scholar (Serper)' : 'Google (Serper)',
          publishedDate: r.date || r.year,
        }));
      return {
        provider: options.topic === 'research' ? 'Serper Scholar' : 'Serper',
        query,
        answer: data.answerBox?.answer || data.answerBox?.snippet,
        results,
      };
    }

    case 'bocha': {
      const data = (await fetchJson(
        'https://api.bochaai.com/v1/web-search',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            query,
            count: maxResults,
            summary: true,
          }),
        },
        fetchImpl,
        timeoutMs,
      )) as {
        data?: {
          webPages?: {
            value?: Array<{
              name?: string;
              url?: string;
              summary?: string;
              snippet?: string;
              datePublished?: string;
            }>;
          };
        };
      };
      const results: WebSearchResultItem[] = (data.data?.webPages?.value ?? [])
        .filter((r) => r.url)
        .map((r) => ({
          title: r.name || r.url!,
          url: r.url!,
          snippet: cleanSnippet(r.summary || r.snippet),
          source: 'Bocha',
          publishedDate: r.datePublished,
        }));
      return { provider: '博查 Bocha', query, results };
    }

    case 'stepfun': {
      const root = (options.baseUrl?.trim() || 'https://api.stepfun.com/v1').replace(/\/+$/, '');
      const url = root.endsWith('/v1') ? `${root}/search` : `${root}/v1/search`;
      const data = (await fetchJson(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            query,
            n: maxResults,
            category: options.topic === 'research' ? 'research' : 'programming',
          }),
        },
        fetchImpl,
        timeoutMs,
      )) as {
        results?: Array<{ title?: string; url?: string; snippet?: string; content?: string }>;
        data?: Array<{ title?: string; url?: string; snippet?: string; content?: string }>;
      };
      const raw = data.results ?? data.data ?? [];
      const results: WebSearchResultItem[] = raw
        .filter((r) => r.url)
        .map((r) => ({
          title: r.title || r.url!,
          url: r.url!,
          snippet: cleanSnippet(r.snippet || r.content),
          source: 'StepFun Search',
        }));
      return { provider: 'StepFun Search', query, results };
    }
  }
}
