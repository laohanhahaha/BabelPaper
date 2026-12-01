import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { createAnalysisState, pdfLoader } from '../src/pdf/source';
import { PiModelDriver } from '../src/providers/PiModelDriver';
import { classifyError } from '../src/providers/ModelDriver';

const sample = resolve(__dirname, '../../../samples/resnet.pdf');

describe.skipIf(!existsSync(sample))('pdfLoader', () => {
  it('parses a real paper in Node with the legacy pdf.js build', async () => {
    const source = await pdfLoader.load(new Uint8Array(readFileSync(sample)), 'resnet.pdf');
    try {
      expect(source.pages.length).toBe(12);
      const state = createAnalysisState();
      const blocks = await source.analyzePage(0, state);
      expect(blocks.some((b) => b.kind === 'title')).toBe(true);
      expect(blocks.filter((b) => b.kind === 'paragraph').length).toBeGreaterThan(3);
      // The analysis state survives a JSON round trip, which is how it is persisted between pages.
      const restored = JSON.parse(JSON.stringify(state));
      expect((await source.analyzePage(1, restored)).length).toBeGreaterThan(0);
      const preview = await source.previewPage!(0);
      expect(preview.mimeType).toBe('image/png');
      expect(Buffer.from(preview.data, 'base64').subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    } finally {
      await source.close();
    }
  });
});

describe('PiModelDriver', () => {
  function driver(responses: Parameters<ReturnType<typeof fauxProvider>['setResponses']>[0]) {
    const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } }] });
    faux.setResponses(responses);
    const models = createModels();
    models.setProvider(faux.provider);
    return { faux, driver: PiModelDriver.fromModels(models, faux.getModel(), 'test-key') };
  }

  it('streams text deltas and reports token usage without monetary data', async () => {
    const { driver: d } = driver([fauxAssistantMessage('{"sentenceId":"s0","target":"你好"}\n')]);
    let text = '';
    const result = await d.call({ system: 's', user: 'u', maxOutputTokens: 100, signal: new AbortController().signal, onText: (t) => (text += t) });
    expect(text).toBe('{"sentenceId":"s0","target":"你好"}\n');
    expect(result.stopReason).toBe('stop');
    expect(result.outputTokens).toBeGreaterThan(0);
    expect(result).not.toHaveProperty('costMicroUsd');
    expect(result).not.toHaveProperty('costKnown');
  });

  it('maps provider errors to error codes instead of throwing', async () => {
    const { driver: d } = driver([fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401 invalid x-api-key' })]);
    const result = await d.call({ system: 's', user: 'u', maxOutputTokens: 100, signal: new AbortController().signal, onText: () => {} });
    expect(result.stopReason).toBe('error');
    expect(result.error?.code).toBe('auth');
    expect(result.error?.retryable).toBe(false);
  });

  it('classifies common failures', () => {
    expect(classifyError('rate limit exceeded', 429).retryable).toBe(true);
    expect(classifyError('insufficient_quota').code).toBe('quota');
    expect(classifyError('fetch failed').code).toBe('network');
    expect(classifyError('net::ERR_HTTP2_PROTOCOL_ERROR')).toMatchObject({ code: 'network', retryable: true });
    expect(classifyError('bad request', 400).retryable).toBe(false);
  });

  it('enforces the configured context ceiling before sending a paid request, with output reserved', async () => {
    let calls = 0;
    const d = await PiModelDriver.create({ provider: 'stepfun', model: 'step-5-preview', baseUrl: '', apiKey: 'test-key', contextWindowTokens: 32_000 },
      { fetch: async () => { calls++; throw new Error('must not send oversized context'); } });
    const result = await d.call({ system: 's', user: 'a'.repeat(43_400), maxOutputTokens: 2048, signal: new AbortController().signal, onText() {} });
    expect(result.stopReason).toBe('error'); expect(result.error?.message).toContain('32000');
    expect(result.error?.retryable).toBe(false); expect(calls).toBe(0); expect(result.inputTokens).toBe(0);
  });

  it('enforces Step 5 1M context and does not silently truncate oversized tool history', async () => {
    let calls = 0;
    const d = await PiModelDriver.create({ provider: 'stepfun', model: 'step-5-preview', baseUrl: '', apiKey: 'test-key', contextWindowTokens: 1_000_000 },
      { fetch: async () => { calls++; throw new Error('must not send'); } });
    const messages = [{ role: 'user' as const, timestamp: 0, content: 'a'.repeat(1_400_000) }];
    const result = await d.call({ system: 's', user: '', messages, maxOutputTokens: 100, signal: new AbortController().signal, onText() {} });
    expect(result.error?.message).toContain('1000000'); expect(messages[0]!.content).toHaveLength(1_400_000); expect(calls).toBe(0);
  });
  it('rejects more than 60 Step 5 images without silently dropping any', async () => {
    let calls = 0;
    const d = await PiModelDriver.create({ provider: 'stepfun', model: 'step-5-preview', baseUrl: '', apiKey: 'test-key' },
      { fetch: async () => { calls++; throw new Error('must not send'); } });
    const result = await d.call({ system: 's', user: 'u', images: Array.from({ length: 61 }, () => ({ data: 'aW1hZ2U=', mimeType: 'image/png' })),
      maxOutputTokens: 64000, signal: new AbortController().signal, onText() {} });
    expect(result.error?.message).toContain('60'); expect(calls).toBe(0);
  });
});
