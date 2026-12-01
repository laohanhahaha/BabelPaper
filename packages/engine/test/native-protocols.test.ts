/** Real SDK wire tests against an isolated HTTP server; no provider keys or paid calls. */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PiModelDriver, type ProviderKind } from '../src/providers/PiModelDriver';

let server: Server;
let root = '';
let lastRequest: { path: string; headers: IncomingMessage['headers']; body: Record<string, any> };
const text = '{"sentenceId":"s0","target":"你好"}\n';

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    lastRequest = { path: req.url!, headers: req.headers, body: JSON.parse(body) };
    const key = req.headers.authorization?.replace(/^Bearer /, '') ?? req.headers['x-api-key'] ?? req.headers['x-goog-api-key'];
    if (key !== 'good-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 401, type: 'authentication_error', message: '401 invalid API key', status: 'UNAUTHENTICATED' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (data: object, event?: string) => res.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
    const truncated = body.includes('simulate length');
    if (body.includes('simulate stall')) {
      res.write(': awaiting model\n\n');
      return;
    }
    if (req.url?.split('?')[0] === '/v1/responses') {
      const item = { type: 'message', id: 'msg1', role: 'assistant', status: 'in_progress', content: [] };
      const response = { id: 'resp1', object: 'response', status: 'in_progress', model: 'gpt-5-mini', output: [] };
      send({ type: 'response.created', response }, 'response.created');
      send({ type: 'response.output_item.added', output_index: 0, item }, 'response.output_item.added');
      send({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text }, 'response.output_text.delta');
      const completed = { ...item, status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
      send({ type: 'response.output_item.done', output_index: 0, item: completed }, 'response.output_item.done');
      const terminal = truncated ? 'response.incomplete' : 'response.completed';
      send({ type: terminal, response: { ...response, status: truncated ? 'incomplete' : 'completed',
        incomplete_details: truncated ? { reason: 'max_output_tokens' } : null, output: [completed],
        usage: { input_tokens: 120, output_tokens: 9, total_tokens: 129, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } }, terminal);
    } else if (req.url?.split('?')[0] === '/v1/messages') {
      send({ type: 'message_start', message: { id: 'msg1', type: 'message', role: 'assistant', content: [],
        model: 'claude-haiku-4-5-20251001', stop_reason: null, stop_sequence: null, usage: { input_tokens: 120, output_tokens: 0 } } }, 'message_start');
      send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start');
      send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, 'content_block_delta');
      send({ type: 'content_block_stop', index: 0 }, 'content_block_stop');
      send({ type: 'message_delta', delta: { stop_reason: truncated ? 'max_tokens' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } }, 'message_delta');
      send({ type: 'message_stop' }, 'message_stop');
    } else if (req.url?.startsWith('/v1beta/models/') && req.url.includes(':streamGenerateContent')) {
      send({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason: truncated ? 'MAX_TOKENS' : 'STOP' }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 9, totalTokenCount: 129 }, responseId: 'gemini1' });
    } else {
      res.end();
      return;
    }
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const profiles: Array<{ provider: ProviderKind; model: string; suffix: string }> = [
  { provider: 'openai', model: 'gpt-5-mini', suffix: '/v1' },
  { provider: 'anthropic', model: 'claude-haiku-4-5-20251001', suffix: '' },
  { provider: 'gemini', model: 'gemini-2.5-flash', suffix: '/v1beta' },
];

describe('GPT-6.1 Sol on a Responses gateway', () => {
  it('preserves the gateway endpoint and sends high reasoning, high-detail images and the catalog output cap', async () => {
    const driver = await PiModelDriver.create({ provider: 'openai', model: 'gpt-6.1-sol', baseUrl: 'https://www.jisuanyun01.com/v1', apiKey: 'good-key', contextWindowTokens: 272000 }, {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        expect(request.url).toBe('https://www.jisuanyun01.com/v1/responses');
        return fetch(`${root}/v1/responses`, { method: request.method, headers: request.headers, body: await request.text(), signal: request.signal });
      },
    });
    const result = await driver.call({ system: 'review', user: 'a'.repeat(180000), images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }],
      reasoningEffort: 'high', maxOutputTokens: 300000, signal: new AbortController().signal, onText() {} });
    expect(result.stopReason).toBe('stop');
    expect(lastRequest.body).toMatchObject({ model: 'gpt-6.1-sol', max_output_tokens: 128000, reasoning: { effort: 'high' }, store: false });
    const parts = lastRequest.body.input.flatMap((item: { content?: unknown[] }) => Array.isArray(item.content) ? item.content : []);
    expect(parts.find((part: { type: string }) => part.type === 'input_image')).toMatchObject({ detail: 'high', image_url: 'data:image/png;base64,aW1hZ2U=' });
  });
  it('does not inherit the preceding DeepSeek 1M capacity when the Sol request exceeds its catalog context', async () => {
    let sent = false;
    const driver = await PiModelDriver.create({ provider: 'openai', model: 'gpt-6.1-sol', baseUrl: 'https://www.jisuanyun01.com/v1', apiKey: 'good-key', contextWindowTokens: 1048576 },
      { fetch: async () => { sent = true; throw new Error('must not send'); } });
    const result = await driver.call({ system: 'review', user: 'a'.repeat(240000), maxOutputTokens: 128000,
      signal: new AbortController().signal, onText() {} });
    expect(result.stopReason).toBe('error'); expect(result.error?.message).toContain('272000'); expect(sent).toBe(false);
  });
  it('uses the modern Responses reasoning+vision template for uncataloged GPT-6.2 ids', async () => {
    const driver = await PiModelDriver.create({ provider: 'openai', model: 'gpt-6.2-sol', baseUrl: 'https://gateway.example.com/v1', apiKey: 'good-key', contextWindowTokens: 272000 }, {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        expect(request.url).toBe('https://gateway.example.com/v1/responses');
        return fetch(`${root}/v1/responses`, { method: request.method, headers: request.headers, body: await request.text(), signal: request.signal });
      },
    });
    const result = await driver.call({ system: 'review', user: 'check layout', images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }],
      reasoningEffort: 'high', maxOutputTokens: 128000, signal: new AbortController().signal, onText() {} });
    expect(result.stopReason).toBe('stop');
    expect(lastRequest.body).toMatchObject({ model: 'gpt-6.2-sol', max_output_tokens: 128000, reasoning: { effort: 'high' }, store: false });
    const parts = lastRequest.body.input.flatMap((item: { content?: unknown[] }) => Array.isArray(item.content) ? item.content : []);
    expect(parts.find((part: { type: string }) => part.type === 'input_image')).toMatchObject({ detail: 'high', image_url: 'data:image/png;base64,aW1hZ2U=' });
  });
});

describe.each(profiles)('$provider native streaming protocol', ({ provider, model, suffix }) => {
  it('uses the native endpoint, headers, image content, output cap and token usage', async () => {
    const driver = await PiModelDriver.create({ provider, model, baseUrl: root + suffix, apiKey: 'good-key' });
    let output = '';
    const result = await driver.call({ system: 'translate faithfully', user: 'a sentence',
      images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }], maxOutputTokens: 200,
      signal: new AbortController().signal, onText: (delta) => { output += delta; } });
    expect(result, result.error?.message).toMatchObject({ stopReason: 'stop', inputTokens: 120, outputTokens: 9 });
    expect(output).toBe(text);
    const { path, headers, body } = lastRequest;
    expect(body.model ?? model).toBe(model);
    if (provider === 'openai') {
      expect(path).toBe('/v1/responses');
      expect(headers.authorization).toBe('Bearer good-key');
      expect(body.max_output_tokens).toBe(200);
      expect(JSON.stringify(body.input)).toContain('data:image/png;base64,aW1hZ2U=');
    } else if (provider === 'anthropic') {
      expect(path.split('?')[0]).toBe('/v1/messages');
      expect(headers['x-api-key']).toBe('good-key');
      expect(headers['anthropic-version']).toBeDefined();
      expect(body.max_tokens).toBe(200);
      expect(JSON.stringify(body.messages)).toContain('aW1hZ2U=');
    } else {
      expect(path).toContain(`/v1beta/models/${model}:streamGenerateContent`);
      expect(headers['x-goog-api-key']).toBe('good-key');
      expect(body.generationConfig.maxOutputTokens).toBe(200);
      expect(JSON.stringify(body.contents)).toContain('aW1hZ2U=');
    }
  });

  it('maps a native 401 to an auth failure', async () => {
    const driver = await PiModelDriver.create({ provider, model, baseUrl: root + suffix, apiKey: 'bad-key' });
    const result = await driver.call({ system: 's', user: 'u', maxOutputTokens: 200,
      signal: new AbortController().signal, onText() {} });
    expect(result).toMatchObject({ stopReason: 'error', error: { code: 'auth', retryable: false } });
  });

  it('reports truncated native output so the harness can retry missing sentences', async () => {
    const driver = await PiModelDriver.create({ provider, model, baseUrl: root + suffix, apiKey: 'good-key' });
    const result = await driver.call({ system: 's', user: 'simulate length', maxOutputTokens: 200,
      signal: new AbortController().signal, onText() {} });
    expect(result).toMatchObject({ stopReason: 'length', outputTokens: 9 });
  });

  it('bounds a stalled native stream after headers arrive', async () => {
    const driver = await PiModelDriver.create({ provider, model, baseUrl: root + suffix, apiKey: 'good-key' });
    const result = await driver.call({ system: 's', user: 'simulate stall', maxOutputTokens: 200, timeoutMs: 150,
      signal: new AbortController().signal, onText() {} });
    expect(result).toMatchObject({ stopReason: 'error', error: { code: 'network', retryable: true } });
  });
});
