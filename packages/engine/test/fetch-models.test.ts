/** Isolated HTTP tests for remote `/models` discovery and multi-vendor capability clamping. */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchProviderModels } from '../src/providers/fetchModels';
import { PiModelDriver } from '../src/providers/PiModelDriver';

let server: Server;
let root = '';
let lastPostBody: Record<string, any> = {};
let lastGetHeaders: IncomingMessage['headers'] = {};

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET') {
      lastGetHeaders = req.headers;
      if (path === '/v1/models') {
        if (req.headers.authorization !== 'Bearer test-key') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'gpt-6.2-astra' },
              { id: 'gpt-4.1', context_length: 1000000 },
              { id: 'o3' },
            ],
          }),
        );
        return;
      }
      if (path === '/anthropic/v1/models') {
        if (req.headers['x-api-key'] !== 'ant-key') {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' },
              { id: 'claude-haiku-4-5-20251001' },
            ],
          }),
        );
        return;
      }
      if (path === '/v1beta/models') {
        if (req.headers['x-goog-api-key'] !== 'gem-key') {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-pro',
                displayName: 'Gemini 2.5 Pro',
                inputTokenLimit: 1048576,
                supportedGenerationMethods: ['generateContent', 'countTokens'],
              },
              {
                name: 'models/text-embedding-004',
                displayName: 'Embedding',
                inputTokenLimit: 2048,
                supportedGenerationMethods: ['embedContent'],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }

    let raw = '';
    for await (const chunk of req) raw += chunk;
    lastPostBody = JSON.parse(raw);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (data: object, event?: string) =>
      res.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
    const text = 'ok';
    const item = { type: 'message', id: 'm1', role: 'assistant', status: 'in_progress', content: [] };
    const response = { id: 'r1', object: 'response', status: 'in_progress', model: lastPostBody?.model ?? 'gpt-6.2-astra', output: [] };
    send({ type: 'response.created', response }, 'response.created');
    send({ type: 'response.output_item.added', output_index: 0, item }, 'response.output_item.added');
    send({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text }, 'response.output_text.delta');
    const completed = { ...item, status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    send({ type: 'response.output_item.done', output_index: 0, item: completed }, 'response.output_item.done');
    send(
      {
        type: 'response.completed',
        response: {
          ...response,
          status: 'completed',
          output: [completed],
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        },
      },
      'response.completed',
    );
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('fetchProviderModels', () => {
  it('fetches OpenAI-style /v1/models and enriches capabilities with remote context_length when provided', async () => {
    const models = await fetchProviderModels({
      provider: 'openai',
      baseUrl: `${root}/v1`,
      apiKey: 'test-key',
    });
    expect(models.map((m) => m.id)).toEqual(['gpt-4.1', 'gpt-6.2-astra', 'o3']);
    const gpt62 = models.find((m) => m.id === 'gpt-6.2-astra')!;
    expect(gpt62).toMatchObject({ effortPreset: 'off-xhigh', contextWindowTokens: 272_000, supportsServiceTier: true });
    const gpt41 = models.find((m) => m.id === 'gpt-4.1')!;
    expect(gpt41).toMatchObject({ effortPreset: 'none', contextWindowTokens: 1_000_000 });
    const o3 = models.find((m) => m.id === 'o3')!;
    expect(o3).toMatchObject({ effortPreset: 'low-xhigh', contextWindowTokens: 200_000 });
  });

  it('fetches Anthropic /v1/models with x-api-key and anthropic-version headers', async () => {
    const models = await fetchProviderModels({
      provider: 'anthropic',
      baseUrl: `${root}/anthropic`,
      apiKey: 'ant-key',
    });
    expect(lastGetHeaders?.['anthropic-version']).toBeDefined();
    expect(models.find((m) => m.id === 'claude-sonnet-5-5')).toMatchObject({
      displayName: 'Claude Sonnet 5.5',
      effortPreset: 'off-xhigh',
    });
    expect(models.find((m) => m.id === 'claude-haiku-4-5-20251001')).toMatchObject({
      effortPreset: 'off-high',
    });
  });

  it('fetches Gemini /v1beta/models, filters non-generateContent models, and preserves inputTokenLimit', async () => {
    const models = await fetchProviderModels({
      provider: 'gemini',
      baseUrl: `${root}/v1beta`,
      apiKey: 'gem-key',
    });
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      id: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      contextWindowTokens: 1_048_576,
      effortPreset: 'low-high',
    });
  });
});

describe('PiModelDriver multi-tier effort & opt-in service_tier', () => {
  it('forwards xhigh reasoning and opt-in priority service_tier on OpenAI Responses', async () => {
    lastPostBody = {};
    const driver = await PiModelDriver.create({
      provider: 'openai',
      model: 'gpt-6.2-astra',
      baseUrl: `${root}/v1`,
      apiKey: 'test-key',
      effortPreset: 'off-xhigh',
      serviceTier: 'priority',
    });
    const res = await driver.call({
      system: 'sys',
      user: 'hi',
      reasoningEffort: 'xhigh',
      maxOutputTokens: 200,
      signal: new AbortController().signal,
      onText() {},
    });
    expect(res.stopReason).toBe('stop');
    expect(lastPostBody).toMatchObject({
      model: 'gpt-6.2-astra',
      reasoning: { effort: 'xhigh' },
      service_tier: 'priority',
    });
  });

  it('omits reasoning and service_tier when effortPreset is none and serviceTier is default', async () => {
    lastPostBody = {};
    const driver = await PiModelDriver.create({
      provider: 'openai',
      model: 'gpt-4.1',
      baseUrl: `${root}/v1`,
      apiKey: 'test-key',
      effortPreset: 'none',
      serviceTier: 'default',
    });
    const res = await driver.call({
      system: 'sys',
      user: 'hi',
      reasoningEffort: 'xhigh',
      maxOutputTokens: 200,
      signal: new AbortController().signal,
      onText() {},
    });
    expect(res.stopReason).toBe('stop');
    expect(lastPostBody?.reasoning).toBeUndefined();
    expect(lastPostBody?.service_tier).toBeUndefined();
  });
});
