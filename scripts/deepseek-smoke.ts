/** Bounded live protocol smoke; credentials stay in Electron's encrypted store. */
import { app, net } from 'electron';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import type { Message, Tool } from '@earendil-works/pi-ai';
import { PiModelDriver } from '@babelpaper/engine';
import { loadSettings, getApiKey } from '../packages/desktop/src/main/settings';

async function run() {
  const root = resolve(process.argv[2]!);
  app.setPath('userData', resolve(app.getPath('appData'), '@babelpaper/desktop'));
  await app.whenReady();
  const settings = loadSettings().model;
  assert(settings.provider === 'deepseek' && settings.translationModel === 'deepseek-flash' && settings.layoutModel === 'deepseek-flash');
  assert(settings.executionLimits?.reasoningPolicy === 'fixed' && settings.executionLimits.translationReasoningEffort === 'low' && settings.executionLimits.reviewReasoningEffort === 'low');
  const key = getApiKey('deepseek'); assert(key, 'DeepSeek credential missing');
  const output = resolve(root, 'scratch/deepseek-flash-low-2026-10-16'); mkdirSync(output, { recursive: true });
  const wire: unknown[] = [];
  const driver = await PiModelDriver.create({ ...settings, model: settings.translationModel, apiKey: key }, {
    fetch: async (input, init) => {
      if (typeof init?.body === 'string') {
        const body = JSON.parse(init.body);
        wire.push({ model: body.model, thinking: body.thinking, reasoning_effort: body.reasoning_effort, max_tokens: body.max_tokens,
          assistantReasoningPresent: body.messages.filter((m: { role: string }) => m.role === 'assistant')
            .map((m: { reasoning_content?: string }) => !!m.reasoning_content),
          toolResults: body.messages.filter((m: { role: string }) => m.role === 'tool').length });
      }
      return net.fetch(input, init);
    },
  });
  let translation = '';
  const started = Date.now();
  const translated = await driver.call({ system: 'Translate the supplied sentence into Chinese. Preserve names, numbers and units exactly. Return only the translation.',
    user: 'HDNet surpasses DGSMP by 1.71 dB in average PSNR.', maxOutputTokens: settings.executionLimits!.translationMaxOutputTokens!,
    reasoningEffort: 'low', timeoutMs: 60000, signal: new AbortController().signal, onText(text) { translation += text; } });
  assert(translated.stopReason === 'stop' && translation.includes('1.71') && translation.includes('dB') && /\p{Script=Han}/u.test(translation), 'Translation smoke failed');
  const translationMs = Date.now() - started;
  const input = JSON.parse(readFileSync(resolve(output, 'sample-11-crop/input.json'), 'utf8'));
  const previous = JSON.parse(readFileSync(resolve(output, 'sample-11-crop/report.json'), 'utf8'));
  const imageDir = resolve(output, 'sample-11/crop');
  const image = readFileSync(resolve(imageDir, readdirSync(imageDir).find(name => name.endsWith('.png'))!)).toString('base64');
  const messages: Message[] = input.messages.map((message: Message) => ({ ...message, content: Array.isArray(message.content)
    ? message.content.map(part => part.type === 'image' ? { ...part, data: image } : part) : message.content }));
  const call = previous.result.assistant.content.find((part: { type: string }) => part.type === 'toolCall'); assert(call);
  messages.push(previous.result.assistant, { role: 'toolResult', toolCallId: call.id, toolName: call.name, timestamp: Date.now(), isError: false,
    content: [{ type: 'text', text: 'Finding received. The diagnostic is complete.' }] }, { role: 'user', timestamp: Date.now(), content: 'The diagnostic is complete. Reply with ACK only, without calling any tools.' });
  let acknowledgement = '';
  const continuationStart = Date.now();
  const continued = await driver.call({ system: input.system, user: '', messages, tools: [input.tool as Tool],
    maxOutputTokens: settings.executionLimits!.reviewMaxOutputTokens!, reasoningEffort: 'low', timeoutMs: 60000,
    signal: new AbortController().signal, onText(text) { acknowledgement += text; } });
  assert(continued.stopReason === 'stop' && acknowledgement.trim() === 'ACK', 'Screenshot/tool continuation smoke failed');
  const report = { model: driver.model, reasoning: 'low', contextWindowTokens: settings.contextWindowTokens, wire,
    translation: { passed: true, text: translation, elapsedMs: translationMs, inputTokens: translated.inputTokens, outputTokens: translated.outputTokens },
    screenshotToolContinuation: { passed: true, acknowledgement, elapsedMs: Date.now() - continuationStart, inputTokens: continued.inputTokens, outputTokens: continued.outputTokens },
    finishedAt: new Date().toISOString() };
  writeFileSync(resolve(output, 'protocol-smoke.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report)); app.quit();
}
run().catch(() => { console.error('DeepSeek live smoke failed; no credentials logged.'); app.exit(1); });
