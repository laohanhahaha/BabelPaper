/** Paid real-engine regression for the three numeric audit flags. Key only on stdin. */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { strict as assert } from 'node:assert';
import { DocumentHarness, PiModelDriver, type ModelProfile, type ModelDriver, type HarnessClient } from '../packages/engine/src/index';
import { PROTOCOL_VERSION, segmentsText, type EngineCommand, type DocumentSnapshot } from '@babelpaper/core';
import { findProtected } from '../packages/engine/src/translation/protect';
const root = process.argv[2]!;
const profile = JSON.parse(await new Promise<string>((r) => {
  let data = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (s) => { data += s; }); process.stdin.on('end', () => r(data));
})) as ModelProfile;
assert(profile.apiKey && profile.model && profile.baseUrl);
const output = resolve(root, 'scratch', `numeric-regression-${Date.now()}`); mkdirSync(output, { recursive: true });
const cases = [{ index: 18, match: 'Our ensemble has 3.57%' },
  { index: 44, match: '3.6 billion FLOPs' }, { index: 81, match: '11.3 billion FLOPs' }];
const report: any = { model: profile.model, requestLimit: 12, requests: [], cases: [], scope: 'Real model plus harness/persistence numeric regression; not full-paper or human quality acceptance.' };
const clean = (s: string) => s.replaceAll(profile.apiKey, '[REDACTED]');
const save = () => writeFileSync(resolve(output, 'report.json'), clean(JSON.stringify(report, null, 2)));
console.log(`Numeric regression: ${output}`);
const actual = await PiModelDriver.create(profile, { timeoutMs: 90_000 });
let current: any;
const driver: ModelDriver = { provider: actual.provider, model: actual.model, async call(request) {
  assert(report.requests.length < report.requestLimit, 'Request cap');
  const sample: any = { startedAt: Date.now(), input: request.user }; current = sample;
  report.requests.push(sample); save();
  const result = await actual.call({ ...request, onText(delta) {
    sample.firstTextMs ??= Date.now() - sample.startedAt; request.onText(delta);
  } });
  Object.assign(sample, result, { elapsedMs: Date.now() - sample.startedAt }); save(); return result;
} };
const client: HarnessClient = { send(message) {
  if (message.kind === 'event' && message.envelope.event.type === 'segmentCommitted' && current) {
    current.firstSentenceMs ??= Date.now() - current.startedAt;
  }
} };
const harness = new DocumentHarness({ projectsDir: resolve(output, 'projects'), driverFactory: async () => driver });
harness.configure({ profile, concurrency: 1, layoutEnabled: false });
let sequence = 0;
const command = async (command: EngineCommand) => {
  const result = await harness.dispatch({ protocolVersion: PROTOCOL_VERSION, requestId: `numeric-${sequence++}`, command }, client);
  assert(result.ok, result.error?.message); return result.value;
};
try {
  const result = await command({ type: 'openDocument', name: 'resnet.pdf', data: new Uint8Array(readFileSync(resolve(root, 'samples/resnet.pdf'))) });
  assert(result?.type === 'opened'); const docId = result.doc.docId;
  await command({ type: 'subscribe', docId, afterSeq: 0 });
  const snapshot = async (): Promise<DocumentSnapshot> => {
    const result = await command({ type: 'getSnapshot', docId }); assert(result?.type === 'snapshot'); return result.snapshot;
  };
  const until = async (fn: () => Promise<boolean>) => {
    const end = Date.now() + 180000;
    while (!await fn()) { assert(Date.now() < end, 'Regression deadline'); await new Promise((r) => setTimeout(r, 100)); }
  };
  await until(async () => (await snapshot()).analyzed);
  const blocks = (await snapshot()).pageBlocks.flatMap((p) => p ?? []);
  for (const test of cases) {
    const block = blocks.find((b) => b.sourceText.includes(test.match)); assert(block, `Case ${test.index} not found`);
    await command({ type: 'requestTranslation', docId, nodeIds: [block.id], priority: 'background' });
    await until(async () => (await snapshot()).translations[block.id]?.state === 'committed');
    const translation = (await snapshot()).translations[block.id]!;
    const target = segmentsText(translation.segments);
    const values = findProtected(block.sourceText, () => null).filter((m) => m.inline.type === 'text').map((m) => m.inline.type === 'text' ? m.inline.text : '');
    assert(values.every((v) => target.includes(v)), 'Literal numeric value omitted');
    report.cases.push({ index: test.index, source: block.sourceText, target, values, passed: true }); save();
    console.log(`Case ${test.index}: numeric values preserved`);
  }
  report.passed = true;
} catch (error) { report.passed = false; report.error = clean(String(error)); process.exitCode = 1; }
finally { await harness.close(); save(); }
