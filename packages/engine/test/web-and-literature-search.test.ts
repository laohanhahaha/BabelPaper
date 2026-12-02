/**
 * Isolated unit & wire tests for:
 * 1. Provider-native server-side web search parameter adaptation & citation extraction
 *    (OpenAI Responses, Anthropic Messages, Google Gemini, DeepSeek, StepFun + HTTP 400 relay fallback).
 * 2. Mainstream academic literature search & lookup adapters
 *    (OpenAlex, arXiv Atom XML, Semantic Scholar, Crossref, PubMed + parallel dedupe/merge).
 * 3. BYOK general web search API adapters (Tavily, Exa, Brave, Serper Web/Scholar, Bocha, StepFun).
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Type } from '@earendil-works/pi-ai';
import { PiModelDriver } from '../src/providers/PiModelDriver';
import {
  lookupPaper,
  searchArxiv,
  searchCrossref,
  searchLiterature,
  searchOpenAlex,
  searchPubMed,
  searchSemanticScholar,
} from '../src/search/literatureSearch';
import { runWebSearch } from '../src/search/webSearch';

interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, any>;
}

let server: Server;
let root = '';
let requests: RecordedRequest[] = [];
let rejectWebSearchOnce = false;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    const parsedBody = rawBody ? JSON.parse(rawBody) : {};
    requests.push({
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      headers: req.headers,
      body: parsedBody,
    });

    const pathname = (req.url ?? '/').split('?')[0]!;

    // StepFun standalone /v1/search endpoint
    if (pathname === '/v1/search') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [
            {
              title: 'StepFun Research Note',
              url: 'https://example.org/stepfun-note',
              snippet: 'Grounded StepFun search result.',
            },
          ],
        }),
      );
      return;
    }

    // Simulate third-party relay rejecting server-side web_search tool schema with HTTP 400
    if (
      rejectWebSearchOnce &&
      Array.isArray(parsedBody.tools) &&
      parsedBody.tools.some((t: any) => t?.type === 'web_search')
    ) {
      rejectWebSearchOnce = false;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: '400 unsupported tool type: web_search',
            type: 'invalid_request_error',
          },
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (data: object, event?: string) =>
      res.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);

    if (pathname === '/v1/responses') {
      const item = { type: 'message', id: 'msg1', role: 'assistant', status: 'in_progress', content: [] };
      const response = { id: 'resp1', object: 'response', status: 'in_progress', model: parsedBody.model, output: [] };
      send({ type: 'response.created', response }, 'response.created');
      send({ type: 'response.output_item.added', output_index: 0, item }, 'response.output_item.added');
      send(
        {
          type: 'response.output_text.delta',
          output_index: 0,
          content_index: 0,
          delta: 'OpenAI grounded answer.',
        },
        'response.output_text.delta',
      );
      send(
        {
          type: 'response.output_text.annotation.added',
          output_index: 0,
          content_index: 0,
          annotation: {
            type: 'url_citation',
            url: 'https://arxiv.org/abs/2302.13800',
            title: 'SAFMN Paper',
          },
        },
        'response.output_text.annotation.added',
      );
      const completed = {
        ...item,
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'OpenAI grounded answer.',
            annotations: [
              {
                type: 'url_citation',
                url: 'https://arxiv.org/abs/2302.13800',
                title: 'SAFMN Paper',
              },
            ],
          },
        ],
      };
      send({ type: 'response.output_item.done', output_index: 0, item: completed }, 'response.output_item.done');
      send(
        {
          type: 'response.completed',
          response: {
            ...response,
            status: 'completed',
            output: [completed],
            usage: {
              input_tokens: 40,
              output_tokens: 12,
              total_tokens: 52,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          },
        },
        'response.completed',
      );
    } else if (pathname === '/v1/messages') {
      send(
        {
          type: 'message_start',
          message: {
            id: 'msg_anth',
            type: 'message',
            role: 'assistant',
            content: [],
            model: parsedBody.model,
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 45, output_tokens: 0 },
          },
        },
        'message_start',
      );
      send(
        {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'web_search_tool_result',
            tool_use_id: 'srvtoolu_1',
            content: [
              {
                type: 'web_search_result',
                url: 'https://docs.anthropic.com/web-search',
                title: 'Anthropic Web Search Docs',
              },
            ],
          },
        },
        'content_block_start',
      );
      send({ type: 'content_block_stop', index: 0 }, 'content_block_stop');
      send({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, 'content_block_start');
      send(
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Claude grounded answer.' } },
        'content_block_delta',
      );
      send(
        {
          type: 'content_block_delta',
          index: 1,
          delta: {
            type: 'citations_delta',
            citation: {
              type: 'web_search_result_location',
              url: 'https://example.org/claude-cite',
              title: 'Cited Paper',
              cited_text: 'Quoted evidence from cited paper.',
            },
          },
        },
        'content_block_delta',
      );
      send({ type: 'content_block_stop', index: 1 }, 'content_block_stop');
      send(
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
        'message_delta',
      );
      send({ type: 'message_stop' }, 'message_stop');
    } else if (pathname.startsWith('/v1beta/models/') && pathname.includes(':streamGenerateContent')) {
      send({
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts: [{ text: 'Gemini grounded answer.' }] },
            finishReason: 'STOP',
            groundingMetadata: {
              groundingChunks: [
                {
                  web: {
                    uri: 'https://ai.google.dev/gemini-api/docs/grounding',
                    title: 'Google Search Grounding',
                  },
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 8, totalTokenCount: 38 },
        responseId: 'gem_1',
      });
    } else if (pathname === '/chat/completions' || pathname === '/v1/chat/completions') {
      send({
        id: 'chatcmpl_1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: parsedBody.model,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Chat completions answer.' }, finish_reason: null }],
      });
      send({
        id: 'chatcmpl_1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: parsedBody.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 25, completion_tokens: 6, total_tokens: 31 },
      });
      res.write('data: [DONE]\n\n');
    }
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  requests = [];
  rejectWebSearchOnce = false;
});

const dummyTool = {
  name: 'read_page',
  description: 'Read a PDF page',
  parameters: Type.Object({ page: Type.Integer() }),
};

describe('Provider-native server-side web search adaptation', () => {
  it('reports accurate nativeWebSearchCapability per provider & model', async () => {
    const openai = await PiModelDriver.create({ provider: 'openai', model: 'gpt-5-mini', baseUrl: `${root}/v1`, apiKey: 'k' });
    const anthropic = await PiModelDriver.create({ provider: 'anthropic', model: 'claude-sonnet-4-5', baseUrl: root, apiKey: 'k' });
    const gemini = await PiModelDriver.create({ provider: 'gemini', model: 'gemini-2.5-flash', baseUrl: `${root}/v1beta`, apiKey: 'k' });
    const deepseek = await PiModelDriver.create({ provider: 'deepseek', model: 'deepseek-chat', baseUrl: root, apiKey: 'k' });
    const step5 = await PiModelDriver.create({ provider: 'stepfun', model: 'step-5-preview', baseUrl: `${root}/v1`, apiKey: 'k' });
    const stepLegacy = await PiModelDriver.create({ provider: 'stepfun', model: 'step-2-16k', baseUrl: `${root}/v1`, apiKey: 'k' });
    const generic = await PiModelDriver.create({ provider: 'openai-compatible', model: 'llama-3', baseUrl: `${root}/v1`, apiKey: 'k' });

    expect(openai.nativeWebSearchCapability()).toBe('inline');
    expect(anthropic.nativeWebSearchCapability()).toBe('inline');
    expect(gemini.nativeWebSearchCapability()).toBe('subcall');
    expect(deepseek.nativeWebSearchCapability()).toBe('inline');
    expect(step5.nativeWebSearchCapability()).toBe('stepfun-api');
    expect(stepLegacy.nativeWebSearchCapability()).toBe('inline');
    expect(generic.nativeWebSearchCapability()).toBe('none');
  });

  it('injects OpenAI Responses { type: "web_search" } and extracts url_citation webSources', async () => {
    const driver = await PiModelDriver.create({
      provider: 'openai',
      model: 'gpt-5-mini',
      baseUrl: `${root}/v1`,
      apiKey: 'test-key',
    });
    const res = await driver.call({
      system: 'research assistant',
      user: 'Find SAFMN details',
      tools: [dummyTool],
      webSearch: 'auto',
      maxOutputTokens: 256,
      signal: new AbortController().signal,
      onText() {},
    });
    expect(res.stopReason).toBe('stop');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'function', name: 'read_page' }),
        { type: 'web_search' },
      ]),
    );
    expect(res.webSources).toEqual([
      { url: 'https://arxiv.org/abs/2302.13800', title: 'SAFMN Paper' },
    ]);
  });

  it('auto-falls back cleanly once when a relay rejects native web_search with HTTP 400', async () => {
    rejectWebSearchOnce = true;
    const driver = await PiModelDriver.create({
      provider: 'openai',
      model: 'gpt-5-mini',
      baseUrl: `${root}/v1`,
      apiKey: 'test-key',
    });
    const res = await driver.call({
      system: 'research assistant',
      user: 'Find SAFMN details',
      tools: [dummyTool],
      webSearch: 'auto',
      maxOutputTokens: 256,
      signal: new AbortController().signal,
      onText() {},
    });
    expect(res.stopReason).toBe('stop');
    expect(requests).toHaveLength(2);
    expect(requests[0]!.body.tools).toContainEqual({ type: 'web_search' });
    expect(requests[1]!.body.tools).not.toContainEqual({ type: 'web_search' });
  });

  it('injects Anthropic { type: "web_search_20250305" } and harvests web_search_tool_result + citations_delta', async () => {
    const driver = await PiModelDriver.create({
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      baseUrl: root,
      apiKey: 'test-key',
    });
    const res = await driver.call({
      system: 'research assistant',
      user: 'Check latest Anthropic docs',
      tools: [dummyTool],
      webSearch: 'auto',
      maxOutputTokens: 256,
      signal: new AbortController().signal,
      onText() {},
    });
    expect(res.stopReason).toBe('stop');
    expect(requests[0]!.body.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'read_page' }),
        { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
      ]),
    );
    expect(res.webSources).toEqual([
      { url: 'https://docs.anthropic.com/web-search', title: 'Anthropic Web Search Docs' },
      {
        url: 'https://example.org/claude-cite',
        title: 'Cited Paper',
        snippet: 'Quoted evidence from cited paper.',
      },
    ]);
  });

  it('uses zero-function-declaration googleSearch sub-call on Gemini and extracts groundingChunks', async () => {
    const driver = await PiModelDriver.create({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: `${root}/v1beta`,
      apiKey: 'test-key',
    });
    const res = await driver.call({
      system: 'search helper',
      user: 'Latest Gemini grounding docs',
      tools: [dummyTool],
      webSearch: 'native-only',
      maxOutputTokens: 256,
      signal: new AbortController().signal,
      onText() {},
    });
    expect(res.stopReason).toBe('stop');
    expect(requests[0]!.body.tools).toEqual([{ googleSearch: {} }]);
    expect(res.webSources).toEqual([
      {
        url: 'https://ai.google.dev/gemini-api/docs/grounding',
        title: 'Google Search Grounding',
      },
    ]);
  });

  it('injects DeepSeek { type: "deepseek_web_search" } on DeepSeek provider', async () => {
    const driver = await PiModelDriver.create({
      provider: 'deepseek',
      model: 'deepseek-chat',
      baseUrl: root,
      apiKey: 'test-key',
    });
    const res = await driver.call({
      system: 'assistant',
      user: 'search topic',
      tools: [dummyTool],
      webSearch: 'auto',
      maxOutputTokens: 256,
      signal: new AbortController().signal,
      onText() {},
    });
    expect(res.stopReason).toBe('stop');
    expect(requests[0]!.body.tools).toContainEqual({
      type: 'deepseek_web_search',
      name: 'deepseek_web_search',
    });
  });

  it('injects legacy StepFun web_search tool on step-2-16k and uses /v1/search for step-5-preview', async () => {
    const legacy = await PiModelDriver.create({
      provider: 'stepfun',
      model: 'step-2-16k',
      baseUrl: `${root}/v1`,
      apiKey: 'step-key',
    });
    await legacy.call({
      system: 'assistant',
      user: 'search topic',
      webSearch: 'auto',
      maxOutputTokens: 256,
      signal: new AbortController().signal,
      onText() {},
    });
    expect(requests[0]!.body.tools).toEqual([
      {
        type: 'web_search',
        function: { description: 'Search the internet for up-to-date information.' },
      },
    ]);

    const step5 = await PiModelDriver.create({
      provider: 'stepfun',
      model: 'step-5-preview',
      baseUrl: `${root}/v1`,
      apiKey: 'step-key',
    });
    const searchRes = await step5.runProviderWebSearch('super resolution', 5, 'research');
    expect(searchRes.provider).toBe('StepFun Search');
    expect(searchRes.results).toHaveLength(1);
    expect(requests[1]!.path).toBe('/v1/search');
    expect(requests[1]!.headers.authorization).toBe('Bearer step-key');
  });
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string, status = 200, contentType = 'application/xml'): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType },
  });
}

describe('Academic literature search & lookup adapters', () => {
  it('parses OpenAlex inverted abstract, authors, year filter, DOI and OA PDF link', async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      return jsonResponse({
        results: [
          {
            id: 'https://openalex.org/W123',
            doi: 'https://doi.org/10.1109/CVPR.2023.001',
            display_name: 'Spatially-Adaptive Feature Modulation for Efficient Image Super-Resolution',
            publication_year: 2023,
            cited_by_count: 240,
            authorships: [{ author: { display_name: 'Long Sun' } }, { author: { display_name: 'Jinshan Pan' } }],
            primary_location: {
              source: { display_name: 'ICCV 2023' },
              landing_page_url: 'https://arxiv.org/abs/2302.13800',
              pdf_url: 'https://arxiv.org/pdf/2302.13800.pdf',
            },
            abstract_inverted_index: {
              Efficient: [0],
              feature: [1],
              modulation: [2],
              for: [3],
              SR: [4],
            },
          },
        ],
      });
    };

    const papers = await searchOpenAlex('SAFMN super resolution', 5, 2022, { fetch: mockFetch });
    expect(calledUrls[0]).toContain('publication_year%3A%3E%3D2022');
    expect(papers).toHaveLength(1);
    expect(papers[0]).toMatchObject({
      source: 'openalex',
      doi: '10.1109/CVPR.2023.001',
      arxivId: '2302.13800',
      year: 2023,
      citationCount: 240,
      venue: 'ICCV 2023',
      authors: ['Long Sun', 'Jinshan Pan'],
      abstract: 'Efficient feature modulation for SR',
      pdfUrl: 'https://arxiv.org/pdf/2302.13800.pdf',
    });
  });

  it('parses arXiv Atom XML feed and uses id_list for direct arXiv IDs', async () => {
    const calledUrls: string[] = [];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
        <entry>
          <id>http://arxiv.org/abs/2302.13800v2</id>
          <published>2023-02-27T10:00:00Z</published>
          <title>Spatially-Adaptive Feature Modulation &amp; Super-Resolution</title>
          <summary>We propose SAFMN for lightweight image super-resolution.</summary>
          <author><name>Long Sun</name></author>
          <author><name>Jiangxin Dong</name></author>
          <arxiv:doi>10.1109/ICCV51070.2023.01211</arxiv:doi>
          <arxiv:primary_category term="cs.CV"/>
        </entry>
      </feed>`;
    const mockFetch: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      return textResponse(xml);
    };

    const papers = await searchArxiv('2302.13800', 3, { fetch: mockFetch });
    expect(calledUrls[0]).toContain('id_list=2302.13800');
    expect(papers).toHaveLength(1);
    expect(papers[0]).toMatchObject({
      id: 'arxiv:2302.13800',
      source: 'arxiv',
      title: 'Spatially-Adaptive Feature Modulation & Super-Resolution',
      arxivId: '2302.13800',
      doi: '10.1109/ICCV51070.2023.01211',
      year: 2023,
      venue: 'arXiv (cs.CV)',
      url: 'https://arxiv.org/abs/2302.13800',
      pdfUrl: 'https://arxiv.org/pdf/2302.13800.pdf',
      authors: ['Long Sun', 'Jiangxin Dong'],
    });
  });

  it('supports Semantic Scholar (with optional key), Crossref, and PubMed', async () => {
    let s2Header: string | null = null;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.includes('api.semanticscholar.org')) {
        s2Header = headers.get('x-api-key');
        return jsonResponse({
          data: [
            {
              paperId: 's2-abc',
              title: 'Attention Is All You Need',
              year: 2017,
              venue: 'NeurIPS',
              citationCount: 120000,
              influentialCitationCount: 15000,
              url: 'https://www.semanticscholar.org/paper/s2-abc',
              tldr: { text: 'Introduces the Transformer architecture.' },
              externalIds: { DOI: '10.48550/arXiv.1706.03762', ArXiv: '1706.03762' },
              authors: [{ name: 'Ashish Vaswani' }],
            },
          ],
        });
      }
      if (url.includes('api.crossref.org')) {
        return jsonResponse({
          message: {
            items: [
              {
                DOI: '10.1038/s41586-021-03819-2',
                title: ['Highly accurate protein structure prediction with AlphaFold'],
                author: [{ given: 'John', family: 'Jumper' }],
                issued: { 'date-parts': [[2021, 7, 15]] },
                'container-title': ['Nature'],
                'is-referenced-by-count': 30000,
                URL: 'https://doi.org/10.1038/s41586-021-03819-2',
              },
            ],
          },
        });
      }
      if (url.includes('esearch.fcgi')) {
        return jsonResponse({ esearchresult: { idlist: ['34265844'] } });
      }
      if (url.includes('esummary.fcgi')) {
        return jsonResponse({
          result: {
            uids: ['34265844'],
            '34265844': {
              uid: '34265844',
              title: 'Highly accurate protein structure prediction with AlphaFold.',
              authors: [{ name: 'Jumper J' }],
              pubdate: '2021 Aug',
              fulljournalname: 'Nature',
              articleids: [{ idtype: 'doi', value: '10.1038/s41586-021-03819-2' }],
            },
          },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const s2 = await searchSemanticScholar('Transformer', 3, undefined, {
      fetch: mockFetch,
      semanticScholarApiKey: 's2-secret',
    });
    expect(s2Header).toBe('s2-secret');
    expect(s2[0]).toMatchObject({
      source: 'semantic_scholar',
      tldr: 'Introduces the Transformer architecture.',
      citationCount: 120000,
      influentialCitationCount: 15000,
    });

    const cr = await searchCrossref('AlphaFold', 3, undefined, { fetch: mockFetch });
    expect(cr[0]).toMatchObject({
      source: 'crossref',
      doi: '10.1038/s41586-021-03819-2',
      authors: ['John Jumper'],
      year: 2021,
      venue: 'Nature',
    });

    const pm = await searchPubMed('AlphaFold', 3, undefined, { fetch: mockFetch });
    expect(pm[0]).toMatchObject({
      source: 'pubmed',
      pmid: '34265844',
      doi: '10.1038/s41586-021-03819-2',
      url: 'https://pubmed.ncbi.nlm.nih.gov/34265844/',
    });
  });

  it('fans out searchLiterature in parallel, isolates failures, and deduplicates/merges shared DOIs', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('api.openalex.org')) {
        return jsonResponse({
          results: [
            {
              id: 'https://openalex.org/W1',
              doi: 'https://doi.org/10.1145/123456',
              display_name: 'Merged Paper Title',
              publication_year: 2024,
              cited_by_count: 55,
              authorships: [{ author: { display_name: 'Alice' } }],
              primary_location: { landing_page_url: 'https://example.org/p1', pdf_url: 'https://example.org/p1.pdf' },
              abstract_inverted_index: { Full: [0], abstract: [1], here: [2] },
            },
          ],
        });
      }
      if (url.includes('api.semanticscholar.org')) {
        return jsonResponse({
          data: [
            {
              paperId: 's2-1',
              title: 'Merged Paper Title',
              year: 2024,
              venue: 'SIGCOMM',
              citationCount: 72,
              tldr: { text: 'Concise TLDR summary.' },
              externalIds: { DOI: '10.1145/123456' },
              authors: [{ name: 'Alice' }],
            },
          ],
        });
      }
      if (url.includes('export.arxiv.org')) {
        return new Response('Upstream busy', { status: 503 });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const res = await searchLiterature(
      {
        query: 'Merged Paper',
        enabledSources: ['openalex', 'semantic_scholar', 'arxiv'],
        limit: 5,
      },
      { fetch: mockFetch },
    );

    expect(res.warnings).toEqual([expect.stringContaining('arxiv:')]);
    expect(res.papers).toHaveLength(1);
    expect(res.papers[0]).toMatchObject({
      title: 'Merged Paper Title',
      doi: '10.1145/123456',
      citationCount: 72,
      tldr: 'Concise TLDR summary.',
      abstract: 'Full abstract here',
      pdfUrl: 'https://example.org/p1.pdf',
    });
  });

  it('resolves DOI + citations & references in lookupPaper', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('api.semanticscholar.org/graph/v1/paper/')) {
        return jsonResponse({
          paperId: 'p-main',
          title: 'Target Paper',
          year: 2023,
          citationCount: 80,
          externalIds: { DOI: '10.1000/test.doi' },
          authors: [{ name: 'Bob' }],
          citations: [{ paperId: 'c1', title: 'Follow-up Study', year: 2025, citationCount: 12 }],
          references: [{ paperId: 'r1', title: 'Foundational Work', year: 2020, citationCount: 500 }],
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const lookedUp = await lookupPaper(
      {
        identifier: 'https://doi.org/10.1000/test.doi',
        includeCitations: true,
        includeReferences: true,
      },
      { fetch: mockFetch },
    );
    expect(lookedUp.paper?.title).toBe('Target Paper');
    expect(lookedUp.citations?.[0]?.title).toBe('Follow-up Study');
    expect(lookedUp.references?.[0]?.title).toBe('Foundational Work');
  });
});

describe('BYOK general web search API adapters', () => {
  it('routes Tavily, Exa, Brave, Serper (Web & Scholar), and Bocha with exact headers and schemas', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body: any }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method: init?.method ?? 'GET', headers, body });

      if (url === 'https://api.tavily.com/search') {
        return jsonResponse({
          answer: 'Tavily direct summary',
          results: [{ title: 'T1', url: 'https://t.example/1', content: 'Tavily content' }],
        });
      }
      if (url === 'https://api.exa.ai/search') {
        return jsonResponse({
          results: [{ title: 'E1', url: 'https://e.example/1', highlights: ['Exa highlight'] }],
        });
      }
      if (url.startsWith('https://api.search.brave.com/res/v1/web/search')) {
        return jsonResponse({
          web: { results: [{ title: 'B1', url: 'https://b.example/1', description: '<b>Brave</b> desc' }] },
        });
      }
      if (url === 'https://google.serper.dev/search' || url === 'https://google.serper.dev/scholar') {
        return jsonResponse({
          answerBox: { answer: 'Serper answer' },
          organic: [{ title: 'S1', link: 'https://s.example/1', snippet: 'Serper snippet', year: '2025' }],
        });
      }
      if (url === 'https://api.bochaai.com/v1/web-search') {
        return jsonResponse({
          data: {
            webPages: {
              value: [{ name: '博查结果', url: 'https://bocha.example/1', summary: '中文摘要' }],
            },
          },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const tavily = await runWebSearch({ provider: 'tavily', query: 'flash attention 3', apiKey: 'tvly-k', topic: 'research', fetch: mockFetch });
    expect(tavily.answer).toBe('Tavily direct summary');
    expect(calls[0]!.body).toMatchObject({ api_key: 'tvly-k', search_depth: 'advanced' });

    const exa = await runWebSearch({ provider: 'exa', query: 'flash attention 3', apiKey: 'exa-k', topic: 'research', fetch: mockFetch });
    expect(exa.results[0]!.snippet).toBe('Exa highlight');
    expect(calls[1]!.headers.get('x-api-key')).toBe('exa-k');
    expect(calls[1]!.body.category).toBe('research paper');

    const brave = await runWebSearch({ provider: 'brave', query: 'flash attention 3', apiKey: 'bsa-k', fetch: mockFetch });
    expect(brave.results[0]!.snippet).toBe('Brave desc');
    expect(calls[2]!.headers.get('x-subscription-token')).toBe('bsa-k');

    const serperWeb = await runWebSearch({ provider: 'serper', query: 'flash attention 3', apiKey: 'serp-k', topic: 'general', fetch: mockFetch });
    expect(serperWeb.provider).toBe('Serper');
    expect(calls[3]!.url).toBe('https://google.serper.dev/search');
    expect(calls[3]!.headers.get('x-api-key')).toBe('serp-k');

    const serperScholar = await runWebSearch({ provider: 'serper', query: 'flash attention 3', apiKey: 'serp-k', topic: 'research', fetch: mockFetch });
    expect(serperScholar.provider).toBe('Serper Scholar');
    expect(calls[4]!.url).toBe('https://google.serper.dev/scholar');

    const bocha = await runWebSearch({ provider: 'bocha', query: '大语言模型推理优化', apiKey: 'bocha-k', fetch: mockFetch });
    expect(bocha.results[0]).toMatchObject({ title: '博查结果', snippet: '中文摘要' });
    expect(calls[5]!.headers.get('authorization')).toBe('Bearer bocha-k');
  });
});
