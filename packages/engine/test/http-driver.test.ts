/**
 * Drives PiModelDriver over real HTTP against a local OpenAI-compatible
 * server, covering the wire path the faux provider skips: streaming SSE,
 * usage, auth header and HTTP error mapping.
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PiModelDriver } from '../src/providers/PiModelDriver';
import type { Tool, Message } from '@earendil-works/pi-ai';

let server: Server;
let baseUrl = '';
let lastAuth: string | undefined;
let lastBody: string;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => resolve(body));
  });
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    lastAuth = req.headers.authorization;
    lastBody = await readBody(req);
    if (lastAuth !== 'Bearer good-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: object, extra: object = {}) =>
      res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`);
    chunk({ role: 'assistant', content: '' });
    if (lastBody.includes('simulate tool conversation') && !lastBody.includes('tool_call_id')) {
      chunk({ reasoning_content: 'test continuation state' });
      chunk({ tool_calls: [{ index: 0, id: 'tool-1', type: 'function', function: { name: 'render_page', arguments: '{"pageIndex":' } }] });
      chunk({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] });
      res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      res.end('data: [DONE]\n\n'); return;
    }
    if (lastBody.includes('simulate stalled stream')) {
      chunk({ content: '{"sentenceId":"s0",' });
      return; // Headers arrived, but the SSE body never finishes.
    }
    for (const piece of ['{"sentenceId":"s0",', '"target":"你好"}\n']) chunk({ content: piece });
    res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    if (!lastBody.includes('simulate missing usage')) res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [], usage: { prompt_tokens: 120, completion_tokens: 9, total_tokens: 129 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('PiModelDriver over HTTP (openai-compatible)', () => {
  it.each([
    ['DeepSeek', 'https://api.deepseek.com', 'deepseek-flash', 'deepseek' as const],
    ['StepFun', 'https://api.stepfun.com/v1', 'step-5-preview', 'stepfun' as const],
  ])('%s preserves streamed tool calls and sends screenshots back with their tool association', async (_name, endpoint, model, provider) => {
    const driver = await PiModelDriver.create({ provider, baseUrl: '', model, apiKey: 'good-key' }, {
      fetch: async (input, init) => { const request = new Request(input, init); expect(request.url).toBe(`${endpoint}/chat/completions`); return fetch(`${baseUrl}/chat/completions`, {
        method: request.method, headers: request.headers, body: await request.text(), signal: request.signal }); },
    });
    const tool: Tool = { name: 'render_page', description: 'Render a page', parameters: { type: 'object', properties: { pageIndex: { type: 'integer' } }, required: ['pageIndex'] } as Tool['parameters'] };
    const messages: Message[] = [{ role: 'user', content: 'simulate tool conversation', timestamp: 0 }];
    const first = await driver.call({ system: 'review', user: '', messages, tools: [tool], maxOutputTokens: 800, signal: new AbortController().signal, onText() {} });
    expect(first.stopReason).toBe('stop');
    expect(first.assistant?.content).toContainEqual({ type: 'toolCall', id: 'tool-1', name: 'render_page', arguments: { pageIndex: 1 } });
    expect(JSON.parse(lastBody).max_tokens).toBe(800); expect(JSON.parse(lastBody).max_completion_tokens).toBeUndefined();
    expect(JSON.parse(lastBody).reasoning_effort).toBe('low');
    messages.push(first.assistant!, { role: 'toolResult', toolCallId: 'tool-1', toolName: 'render_page', isError: false, timestamp: 1,
      content: [{ type: 'text', text: '{"evidenceId":"e1","pageIndex":1}' }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] });
    const second = await driver.call({ system: 'review', user: '', messages, tools: [tool], maxOutputTokens: 800, signal: new AbortController().signal, onText() {} });
    expect(second.stopReason).toBe('stop'); const body = JSON.parse(lastBody);
    expect(body.messages.some((m: { role: string; tool_call_id?: string }) => m.role === 'tool' && m.tool_call_id === 'tool-1')).toBe(true);
    expect(body.messages.flatMap((m: { content: unknown }) => Array.isArray(m.content) ? m.content : []).some((c: { type?: string; image_url?: { url: string } }) => c.type === 'image_url' && c.image_url?.url === 'data:image/png;base64,aGVsbG8=')).toBe(true);
    expect(body.tools[0].function.name).toBe('render_page');
    if (provider === 'deepseek') {
      expect(body.thinking).toEqual({ type: 'enabled' });
      expect(body.reasoning_effort).toBe('low');
      expect(body.messages.find((m: { role: string }) => m.role === 'assistant').reasoning_content).toBe('test continuation state');
      expect(body.messages.flatMap((m: { content: unknown }) => Array.isArray(m.content) ? m.content : [])
        .find((p: { type: string }) => p.type === 'image_url').image_url.detail).toBe('high');
    }
  });
  it.each(['deepseek', 'openai-compatible'] as const)('uses Flash 1M context, 384K output and explicit low thinking with %s', async (provider) => {
    const driver = await PiModelDriver.create({ provider, model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', apiKey: 'good-key' }, {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        return fetch(`${baseUrl}/chat/completions`, { method: request.method, headers: request.headers,
          body: await request.text(), signal: request.signal });
      },
    });
    const result = await driver.call({ system: 'review', user: 'a'.repeat(700000),
      images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }], maxOutputTokens: 500000, reasoningEffort: 'low',
      signal: new AbortController().signal, onText() {} });
    expect(result.stopReason).toBe('stop');
    const body = JSON.parse(lastBody);
    expect(body.max_tokens).toBe(393216);
    expect(body.max_completion_tokens).toBeUndefined();
    expect(body.thinking).toEqual({ type: 'enabled' });
    expect(body.reasoning_effort).toBe('low');
    expect(body.messages[0].role).toBe('system');
    expect(body.messages.flatMap((m: { content: unknown }) => Array.isArray(m.content) ? m.content : [])
      .find((p: { type: string }) => p.type === 'image_url').image_url.detail).toBe('high');
  });
  it('rejects a Flash request that exceeds context after reserving output without sending it', async () => {
    let sent = false;
    const driver = await PiModelDriver.create({ provider: 'deepseek', model: 'deepseek-flash', baseUrl: '', apiKey: 'good-key' }, {
      fetch: async () => { sent = true; throw new Error('must not send'); },
    });
    const result = await driver.call({ system: 'review', user: 'a'.repeat(950000), maxOutputTokens: 393216,
      signal: new AbortController().signal, onText() {} });
    expect(result.stopReason).toBe('error');
    expect(result.error?.message).toContain('未截断或发送请求');
    expect(sent).toBe(false);
  });
  it('honors a shorter background-call deadline while keeping the provider timeout as an upper bound', async () => {
    const driver = await PiModelDriver.create({ provider: 'openai-compatible', model: 'm', baseUrl, apiKey: 'good-key' }, { timeoutMs: 5000 });
    const started = Date.now();
    const result = await driver.call({ system: 's', user: 'simulate stalled stream', maxOutputTokens: 200, timeoutMs: 100,
      signal: new AbortController().signal, onText() {} });
    expect(result.stopReason).toBe('error'); expect(result.error?.code).toBe('network');
    expect(Date.now() - started).toBeLessThan(3000);
  });
  it('uses Step 5 low reasoning and its documented output cap on the wire', async () => {
    const driver = await PiModelDriver.create({ provider: 'openai-compatible', model: 'step-5-preview',
      baseUrl: 'https://api.stepfun.com/step_plan/v1', apiKey: 'good-key' }, {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        expect(new URL(request.url).hostname).toBe('api.stepfun.com');
        return fetch(`${baseUrl}/chat/completions`, { method: request.method, headers: request.headers,
          body: await request.text(), signal: request.signal });
      },
    });
    const result = await driver.call({ system: 'translate', user: 'a sentence', maxOutputTokens: 200,
      signal: new AbortController().signal, onText() {} });
    expect(result.stopReason).toBe('stop');
    const body = JSON.parse(lastBody);
    expect(body.max_tokens).toBe(200);
    expect(body.max_completion_tokens).toBeUndefined();
    expect(body.reasoning_effort).toBe('low');
    expect(body.messages[0].role).toBe('system');
  });

  it('allows Step 5 context above 500K and sends its 64K/high/high-detail configuration', async () => {
    const driver = await PiModelDriver.create({ provider: 'stepfun', model: 'step-5-preview',
      baseUrl: 'https://api.stepfun.com/step_plan/v1', apiKey: 'good-key', contextWindowTokens: 1000000 }, {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        return fetch(`${baseUrl}/chat/completions`, { method: request.method, headers: request.headers,
          body: await request.text(), signal: request.signal });
      },
    });
    const result = await driver.call({ system: 'translate', user: 'a'.repeat(800000),
      images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }], maxOutputTokens: 128000, reasoningEffort: 'high',
      signal: new AbortController().signal, onText() {} });
    expect(result.stopReason).toBe('stop');
    const body = JSON.parse(lastBody);
    expect(body.max_tokens).toBe(64000); expect(body.max_completion_tokens).toBeUndefined();
    expect(body.reasoning_effort).toBe('high');
    expect(body.messages.flatMap((m: { content: unknown }) => Array.isArray(m.content) ? m.content : [])
      .find((p: { type: string }) => p.type === 'image_url').image_url.detail).toBe('high');
  });

  it('streams text and reports provider usage', async () => {
    const driver = await PiModelDriver.create({ provider: 'openai-compatible', model: 'm', baseUrl, apiKey: 'good-key' });
    let text = '';
    const result = await driver.call({ system: 's', user: 'u', maxOutputTokens: 200, signal: new AbortController().signal, onText: (t) => (text += t) });
    expect(result.error).toBeUndefined();
    expect(result.stopReason).toBe('stop');
    expect(text).toBe('{"sentenceId":"s0","target":"你好"}\n');
    expect(result.inputTokens).toBe(120);
    expect(result.outputTokens).toBe(9);
    expect(lastAuth).toBe('Bearer good-key');
    expect(JSON.parse(lastBody).max_completion_tokens).toBe(200);
    expect(JSON.parse(lastBody).reasoning_effort).toBeUndefined();
  });

  it('maps a 401 to a non-retryable auth error', async () => {
    const driver = await PiModelDriver.create({ provider: 'openai-compatible', model: 'm', baseUrl, apiKey: 'bad-key' });
    const result = await driver.call({ system: 's', user: 'u', maxOutputTokens: 200, signal: new AbortController().signal, onText: () => {} });
    expect(result.stopReason).toBe('error');
    expect(result.error).toMatchObject({ code: 'auth', retryable: false });
  });

  it('sends page images and preserves an input estimate when image usage is absent', async () => {
    const driver = await PiModelDriver.create({ provider: 'openai-compatible', model: 'm', baseUrl, apiKey: 'good-key' });
    const result = await driver.call({ system: 'simulate missing usage', user: 'check this page',
      images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }], maxOutputTokens: 200,
      signal: new AbortController().signal, onText: () => {} });
    expect(result.stopReason).toBe('stop');
    expect(result.inputTokens).toBeGreaterThanOrEqual(8192);
    expect(lastBody).toContain('data:image/png;base64,aW1hZ2U=');
  });

  it('never picks up keys from the environment', async () => {
    process.env.OPENAI_API_KEY = 'good-key';
    try {
      const driver = await PiModelDriver.create({ provider: 'openai-compatible', model: 'm', baseUrl, apiKey: '' });
      const result = await driver.call({ system: 's', user: 'u', maxOutputTokens: 200, signal: new AbortController().signal, onText: () => {} });
      expect(result.stopReason).toBe('error');
    } finally {
      delete process.env.OPENAI_API_KEY;
    }
  });

  it('bounds the whole SSE stream even after response headers arrive', async () => {
    const driver = await PiModelDriver.create({ provider: 'openai-compatible', model: 'm', baseUrl, apiKey: 'good-key' }, { timeoutMs: 150 });
    let text = '';
    const result = await driver.call({ system: 'simulate stalled stream', user: 'u', maxOutputTokens: 200,
      signal: new AbortController().signal, onText: (delta) => { text += delta; } });
    expect(text).toContain('sentenceId');
    expect(result.stopReason).toBe('error');
    expect(result.error).toMatchObject({ code: 'network', retryable: true });
    expect(result.error?.message).toContain('150 ms');
    expect(result.inputTokens).toBeGreaterThan(0);
    expect(result.outputTokens).toBeGreaterThan(0);
  });

  it('keeps caller cancellation distinct from a stream deadline', async () => {
    const driver = await PiModelDriver.create({ provider: 'openai-compatible', model: 'm', baseUrl, apiKey: 'good-key' }, { timeoutMs: 5000 });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 150);
    try {
      const result = await driver.call({ system: 'simulate stalled stream', user: 'u', maxOutputTokens: 200,
        signal: controller.signal, onText() {} });
      expect(result.stopReason).toBe('aborted');
      expect(result.error).toBeUndefined();
    } finally { clearTimeout(timer); }
  });
});
