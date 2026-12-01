/** Real provider acceptance; deliberately excluded from the offline test suite. */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { strict as assert } from 'node:assert';
import { DocumentHarness, PiModelDriver, pdfLoader, type ModelProfile, type ModelDriver,
  type ModelCall, type HarnessClient, type DocumentLoader } from '../packages/engine/src/index';
import { PROTOCOL_VERSION, segmentsText, isTranslatable, type Block, type EngineCommand,
  type EngineMessage, type DocumentSnapshot } from '@babelpaper/core';
import { SYSTEM_PROMPT, buildUserPrompt } from '../packages/engine/src/translation/prompt';
import { planBlock } from '../packages/engine/src/translation/plan';
import { SegmentStreamDecoder } from '../packages/engine/src/translation/decoder';
import { checkSentence } from '../packages/engine/src/translation/validate';
import { SOURCE_SYSTEM, validateSourceRepair } from '../packages/engine/src/layout/sourceQuality';

const root = process.argv[2]!;
const profile = JSON.parse(await new Promise<string>((resolve, reject) => {
  let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (s) => { input += s; });
  process.stdin.on('end', () => resolve(input)); process.stdin.on('error', reject);
})) as ModelProfile;
assert(profile.apiKey && profile.model && profile.baseUrl, 'A complete profile on stdin is required');
const output = resolve(root, 'scratch', `live-model-${Date.now()}`);
mkdirSync(output, { recursive: true });
const clean = (s: string) => s.replaceAll(profile.apiKey, '[REDACTED]');
const report = { startedAt: new Date().toISOString(), provider: profile.provider, model: profile.model,
  baseUrl: profile.baseUrl, requestLimit: 20, requests: [] as any[], checks: [] as any[],
  scope: 'Engine/SQLite/API acceptance. Does not measure Electron rendering or office laptop performance.' };
const save = () => writeFileSync(resolve(output, 'report.json'), clean(JSON.stringify(report, null, 2)));
const log = (text: string) => console.log(clean(text));
log(`Artifacts: ${output}`);
let driver = await PiModelDriver.create(profile, { timeoutMs: 90_000 });
const measured: ModelDriver = {
  provider: driver.provider, model: driver.model,
  async call(request: ModelCall) {
    assert(report.requests.length < report.requestLimit, 'Real request cap reached');
    const sample: any = { index: report.requests.length + 1,
      kind: request.images?.length ? 'sourceLayout' : request.user.startsWith('{"task":"targetLayout"') ? 'targetLayout' : 'translation',
      maxOutputTokens: request.maxOutputTokens, inputChars: request.system.length + request.user.length, text: '', deltaCount: 0 };
    report.requests.push(sample);
    const start = performance.now();
    log(`Request ${sample.index}: ${sample.kind}`);
    save();
    try {
      const result = await driver.call({ ...request, onText(delta) {
        sample.firstTextMs ??= Math.round(performance.now() - start);
        sample.deltaCount++; sample.text += delta; request.onText(delta);
      } });
      Object.assign(sample, result, { elapsedMs: Math.round(performance.now() - start) });
      log(`Request ${sample.index}: ${result.stopReason}, ${sample.elapsedMs} ms, ${result.inputTokens}/${result.outputTokens} tokens`);
      save(); return result;
    } catch (error) {
      Object.assign(sample, { thrown: clean(String(error)), elapsedMs: Math.round(performance.now() - start) });
      save(); throw error;
    }
  },
};
async function check(name: string, run: () => Promise<unknown>) {
  if (process.argv.includes('--faults') && !['abort an in-flight real request',
    'provider enforces the output token cap', 'real authentication failure is non-retryable'].includes(name)) return;
  const start = performance.now(); log(`Check: ${name}`);
  try { const details = await run(); report.checks.push({ name, passed: true, elapsedMs: Math.round(performance.now() - start), details }); }
  catch (error) { report.checks.push({ name, passed: false, elapsedMs: Math.round(performance.now() - start), error: clean(String(error)) }); }
  save(); log(`Check ${name}: ${report.checks.at(-1)!.passed ? 'PASS' : 'FAIL'}`);
}
const block = (id: string, text: string, order = 0, kind: Block['kind'] = 'paragraph'): Block =>
  ({ id, sourceText: text, order, kind, pageIndex: 0, bbox: [40, 80 + order * 70, 560, 130 + order * 70], lines: [], fontSize: 10 });
const glossary = [{ id: 'g1', source: 'shifted window attention', target: '移位窗口注意力' },
  { id: 'g2', source: 'deep neural networks', target: '深度神经网络' }];
await check('protected sentences and mathematical notation', async () => {
  const source = block('gold', 'Deep neural networks [12, 17, 24] improve recognition. Shifted window attention reduces computational cost (see Fig. 3). We use x = Wz + b, a learning rate of 0.001, and 224 × 224 inputs.');
  const plan = planBlock(source, () => 'fig3', glossary);
  const decoder = new SegmentStreamDecoder(); const accepted: any[] = []; const errors: string[] = [];
  const start = performance.now();
  const accept = (result: ReturnType<SegmentStreamDecoder['push']>) => {
    errors.push(...result.errors);
    for (const record of result.records) {
      const index = plan.sentences.findIndex((s) => s.id === record.sentenceId);
      assert(index >= 0, 'Unknown sentence ID');
      const checked = checkSentence(plan, plan.sentences[index]!, index, record.target);
      assert(checked.ok, checked.ok ? '' : checked.problem);
      accepted.push({ ...checked.segment, completeRecordMs: Math.round(performance.now() - start) });
    }
  };
  const result = await measured.call({ system: SYSTEM_PROMPT, user: buildUserPrompt({ title: 'Academic Translation Acceptance', kind: 'paragraph' }, plan.sentences),
    maxOutputTokens: 6144, signal: AbortSignal.timeout(100_000), onText: (delta) => accept(decoder.push(delta)) });
  accept(decoder.end()); assert.equal(result.stopReason, 'stop'); assert.deepEqual(errors, []);
  assert.equal(accepted.length, plan.sentences.length); assert.deepEqual(accepted.map((s) => s.sentenceId), plan.sentences.map((s) => s.id));
  const target = segmentsText(accepted);
  for (const literal of ['[12, 17, 24]', '移位窗口注意力', '深度神经网络', '0.001', '224', 'Wz', 'b']) assert(target.includes(literal), `Missing ${literal}`);
  return { source: source.sourceText, target, segments: accepted, firstSentenceMs: accepted[0].completeRecordMs,
    firstSentenceBeforeCompletion: accepted[0].completeRecordMs < report.requests.at(-1)!.elapsedMs };
});

const fixtureBlocks = [block('title', 'Structure-Preserving Bilingual Reading', 0, 'title'),
  block('intro', '1. Introduction', 1, 'heading'),
  block('body', 'Deep neural networks [1-3] improve recognition. Shifted window attention reduces computation. The gain is 2.5% (see Fig. 1).', 2),
  { ...block('figure', '', 3, 'figure'), label: 'Figure 1' },
  { ...block('caption', 'Figure 1. A residual block preserves x = F(x) + x.', 4, 'caption'), captionOf: 'figure', label: 'Figure 1' }];
const fixtureLoader: DocumentLoader = { async load() { return { title: 'Acceptance Fixture', pages: [{ index: 0, width: 600, height: 800 }],
  async analyzePage(_index, state) { return fixtureBlocks.map((b) => ({ ...b, order: state.nextOrder++ })); }, async close() {} }; } };
let messages: EngineMessage[] = [];
const client: HarnessClient = { send(message) { messages.push(message); } };
const events = (type: string) => messages.flatMap((m) => m.kind === 'event' && m.envelope.event.type === type ? [m.envelope.event] : []);
let commandId = 0;
let harness: DocumentHarness;
let docId = '';
const configure = () => harness.configure({ profile, concurrency: 1, layoutEnabled: true });
async function command(command: EngineCommand) {
  const result = await harness.dispatch({ protocolVersion: PROTOCOL_VERSION, requestId: `live-${commandId++}`, command }, client);
  assert(result.ok, result.error?.message); return result.value;
}
async function snapshot(): Promise<DocumentSnapshot> {
  const result = await command({ type: 'getSnapshot', docId }); assert.equal(result?.type, 'snapshot');
  return (result as { type: 'snapshot'; snapshot: DocumentSnapshot }).snapshot;
}
async function waitFor(fn: () => Promise<unknown> | unknown, timeoutMs = 180_000) {
  const start = performance.now();
  while (!await fn()) { assert(performance.now() - start < timeoutMs, 'Check timed out'); await new Promise((r) => setTimeout(r, 50)); }
}
const fixtureData = new Uint8Array([37, 80, 68, 70, 99, 0, 1]);
harness = new DocumentHarness({ projectsDir: resolve(output, 'projects'), loader: fixtureLoader, driverFactory: async () => measured });
configure();
try {
  await check('document harness sentence commits and both layout plans', async () => {
    const opened = await command({ type: 'openDocument', name: 'acceptance.pdf', data: fixtureData });
    assert.equal(opened?.type, 'opened'); docId = (opened as any).doc.docId;
    await command({ type: 'subscribe', docId, afterSeq: 0 });
    await waitFor(async () => (await snapshot()).analyzed);
    for (const entry of glossary) await command({ type: 'saveGlossaryEntry', docId, entry });
    const blocks = (await snapshot()).pageBlocks.flatMap((p) => p ?? []).filter((b) => isTranslatable(b.kind));
    await command({ type: 'requestTranslation', docId, nodeIds: blocks.map((b) => b.id), priority: 'visible' });
    await waitFor(async () => { const state = await snapshot(); return blocks.every((b) => state.translations[b.id]?.state === 'committed'); }, 360_000);
    const state = await snapshot();
    const body = blocks.find((b) => b.kind === 'paragraph')!;
    const target = segmentsText(state.translations[body.id]!.segments);
    for (const text of ['[1-3]', '移位窗口注意力', '深度神经网络', '2.5%']) assert(target.includes(text), `Missing ${text}`);
    await command({ type: 'requestTargetLayout', docId, pageIndex: 0, mode: 'faithful' });
    await command({ type: 'requestTargetLayout', docId, pageIndex: 0, mode: 'reading' });
    await waitFor(async () => (await snapshot()).targetLayouts.length === 2, 200_000);
    return { blocks: blocks.length, committedSentences: events('segmentCommitted').length, target,
      usage: (await snapshot()).usage, plans: (await snapshot()).targetLayouts, errors: events('error') };
  });
  if (docId) await check('retranslation annotation reanchor and restart recovery', async () => {
    const before = await snapshot();
    const body = before.pageBlocks.flatMap((p) => p ?? []).find((b) => b.kind === 'paragraph')!;
    const translation = before.translations[body.id]!; assert.equal(translation.state, 'committed');
    const target = segmentsText(translation.segments);
    await command({ type: 'saveAnnotation', docId, annotation: { id: 'live-note', kind: 'note', color: 'yellow', side: 'target',
      nodeId: body.id, span: [0, 6], quote: target.slice(0, 6), note: 'Verify persistence and reanchoring',
      revisionId: translation.revisionId, createdAt: new Date().toISOString() } });
    await command({ type: 'retranslate', docId, nodeId: body.id });
    const during = await snapshot();
    assert.equal(segmentsText(during.translations[body.id]!.segments), target, 'Old active translation must stay visible');
    await waitFor(async () => { const state = await snapshot(); return state.translations[body.id]?.state === 'committed' && state.translations[body.id]?.revisionId !== translation.revisionId; });
    const after = await snapshot(); assert(after.annotations[0]!.reanchored); assert(after.annotations[0]!.sourceSpan);
    await harness.close();
    harness = new DocumentHarness({ projectsDir: resolve(output, 'projects'), loader: fixtureLoader, driverFactory: async () => measured }); configure();
    const requestCount = report.requests.length;
    await command({ type: 'openDocument', name: 'renamed.pdf', data: fixtureData });
    const restored = await snapshot();
    assert.deepEqual(restored.annotations, after.annotations); assert.deepEqual(restored.glossary, after.glossary);
    assert.deepEqual(restored.translations, after.translations); assert.equal(report.requests.length, requestCount);
    return { annotation: restored.annotations[0], glossary: restored.glossary, noModelRequestOnRestart: true };
  });
} finally { await harness.close(); }

await check('native paper sampled translation', async () => {
  const data = new Uint8Array(readFileSync(resolve(root, 'samples/resnet.pdf')));
  harness = new DocumentHarness({ projectsDir: resolve(output, 'paper-projects'), driverFactory: async () => measured }); configure();
  try {
    const opened = await command({ type: 'openDocument', name: 'resnet.pdf', data }); docId = (opened as any).doc.docId;
    await command({ type: 'subscribe', docId, afterSeq: 0 });
    await waitFor(async () => (await snapshot()).analyzed, 60_000);
    const state = await snapshot();
    const blocks = state.pageBlocks[0]!.filter((b) => isTranslatable(b.kind) && b.kind === 'paragraph' && b.sourceText.length > 200).slice(0, 2);
    assert.equal(blocks.length, 2);
    await command({ type: 'requestTranslation', docId, nodeIds: blocks.map((b) => b.id), priority: 'visible' });
    await waitFor(async () => { const state = await snapshot(); return blocks.every((b) => state.translations[b.id]?.state === 'committed'); }, 240_000);
    const after = await snapshot();
    return { pageCount: after.doc.pageCount, pageQuality: after.pageQualities,
      samples: blocks.map((b) => ({ source: b.sourceText, target: segmentsText(after.translations[b.id]!.segments),
        sentences: after.translations[b.id]!.segments.length })), usage: after.usage };
  } finally { await harness.close(); }
});

await check('multimodal source structure validation', async () => {
  const source = await pdfLoader.load(new Uint8Array(readFileSync(resolve(root, 'samples/resnet.pdf'))), 'resnet.pdf');
  try {
    const { createAnalysisState } = await import('../packages/engine/src/pdf/source');
    const blocks = await source.analyzePage(0, createAnalysisState());
    const image = await source.previewPage!(0); let text = '';
    const result = await measured.call({ system: SOURCE_SYSTEM,
      user: JSON.stringify({ task: 'sourceLayout', blocks: blocks.map((b) => ({ nodeId: b.id, kind: b.kind, bbox: b.bbox, source: b.sourceText, captionOf: b.captionOf })) }),
      images: [image], maxOutputTokens: 8192, signal: AbortSignal.timeout(100_000), onText: (delta) => { text += delta; } });
    assert.equal(result.stopReason, 'stop', result.error?.message);
    const repaired = validateSourceRepair(text, blocks);
    for (const before of blocks) { const after = repaired.find((b) => b.id === before.id)!;
      assert.equal(after.sourceText, before.sourceText); assert.deepEqual(after.bbox, before.bbox); }
    return { imageBytes: Buffer.from(image.data, 'base64').length, blocks: blocks.length,
      changes: repaired.filter((b) => { const before = blocks.find((s) => s.id === b.id)!; return b.kind !== before.kind || b.order !== before.order || b.captionOf !== before.captionOf; }).map((b) => ({ nodeId: b.id, kind: b.kind, order: b.order, captionOf: b.captionOf })) };
  } finally { await source.close(); }
});

await check('abort an in-flight real request', async () => {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 1200);
  const start = performance.now();
  try { const result = await measured.call({ system: SYSTEM_PROMPT, user: 'Translate into Chinese: Deep networks are easier to train with residual connections.',
    maxOutputTokens: 4096, signal: controller.signal, onText() {} });
    assert.equal(result.stopReason, 'aborted'); return { elapsedMs: Math.round(performance.now() - start), usage: result,
      limitation: 'Abort does not establish provider-side cancellation or billed cost.' };
  } finally { clearTimeout(timer); }
});

await check('provider enforces the output token cap', async () => {
  const result = await measured.call({ system: 'Follow the user request.',
    user: 'Write out every integer from 1 through 1000, in order, without abbreviating or summarizing.',
    maxOutputTokens: 64, signal: AbortSignal.timeout(30_000), onText() {} });
  assert.equal(result.stopReason, 'length'); assert(result.outputTokens > 0 && result.outputTokens <= 64);
  return { stopReason: result.stopReason, outputTokens: result.outputTokens, requestedCap: 64 };
});

await check('real authentication failure is non-retryable', async () => {
  const previous = driver;
  driver = await PiModelDriver.create({ ...profile, apiKey: 'babelpaper-deliberately-invalid-key' }, { timeoutMs: 20_000 });
  try {
    const result = await measured.call({ system: 'Translate into Chinese.', user: 'Hello.', maxOutputTokens: 64,
      signal: AbortSignal.timeout(25_000), onText() {} });
    assert.equal(result.stopReason, 'error'); assert.equal(result.error?.code, 'auth'); assert.equal(result.error?.retryable, false);
    return { error: result.error, noAutomaticRetry: true };
  } finally { driver = previous; }
});

Object.assign(report, { finishedAt: new Date().toISOString(), passed: report.checks.every((c) => c.passed),
  totals: report.requests.reduce((sum, r) => ({ inputTokens: sum.inputTokens + (r.inputTokens ?? 0),
    outputTokens: sum.outputTokens + (r.outputTokens ?? 0), requests: sum.requests + 1 }), { inputTokens: 0, outputTokens: 0, requests: 0 }),
  usageNote: 'Driver totals include fallback estimates for requests aborted before provider usage arrives.' });
save();
log(JSON.stringify({ report: resolve(output, 'report.json'), checks: report.checks.map(({ name, passed }) => ({ name, passed })),
  totals: (report as any).totals }));
process.exitCode = report.checks.every((c) => c.passed) ? 0 : 1;
