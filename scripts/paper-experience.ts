/** Opt-in real-model whole-paper acceptance. Credentials only arrive through stdin. */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { strict as assert } from 'node:assert';
import { DocumentHarness, PiModelDriver, type ModelProfile, type ModelDriver, type HarnessClient } from '../packages/engine/src/index';
import { PROTOCOL_VERSION, isTranslatable, segmentsText, type EngineCommand, type DocumentSnapshot } from '@babelpaper/core';

const root = process.argv[2]!;
const reuseIndex = process.argv.indexOf('--reuse-projects');
const reusedProjects = reuseIndex >= 0 ? resolve(process.argv[reuseIndex + 1]!) : null;
if (reusedProjects) assert(reusedProjects.toLowerCase().startsWith(resolve(root, 'scratch').toLowerCase() + '\\'), 'Only isolated scratch projects can be reused');
const profile = JSON.parse(await new Promise<string>((done) => {
  let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (s) => { input += s; }); process.stdin.on('end', () => done(input));
})) as ModelProfile;
assert(profile.apiKey && profile.model && profile.baseUrl, 'Complete profile required on stdin');
const output = resolve(root, 'scratch', `paper-experience-${Date.now()}`);
mkdirSync(output, { recursive: true });
const clean = (s: string) => s.replaceAll(profile.apiKey, '[REDACTED]');
const log = (s: string) => console.log(clean(s));
const report: any = { startedAt: new Date().toISOString(), model: profile.model, baseUrl: profile.baseUrl,
  requestLimit: reusedProjects ? 12 : 200, reusedProjects, concurrency: 3, requests: [], checks: [], scope: 'Whole ResNet paper API/engine acceptance; separate from desktop performance and human quality scoring.' };
const save = () => writeFileSync(resolve(output, 'report.json'), clean(JSON.stringify(report, null, 2)));
log(`Artifacts: ${output}`);
const driver = await PiModelDriver.create(profile, { timeoutMs: 90_000 });
const measured: ModelDriver = {
  provider: driver.provider, model: driver.model,
  async call(request) {
    assert(report.requests.length < report.requestLimit, 'Request cap reached');
    const sample: any = { index: report.requests.length + 1, kind: request.user.startsWith('{"task":"targetLayout"') ? 'layout' : 'translation',
      input: request.user, output: '', startedAt: Date.now() };
    report.requests.push(sample); save();
    try {
      const result = await driver.call({ ...request, onText(delta) {
        sample.firstTextMs ??= Date.now() - sample.startedAt; sample.output += delta; request.onText(delta);
      } });
      Object.assign(sample, result, { elapsedMs: Date.now() - sample.startedAt });
      log(`Request ${sample.index}: ${sample.kind} ${result.stopReason}, ${sample.elapsedMs} ms`);
      return result;
    } catch (error) { sample.error = clean(String(error)); throw error; }
    finally { save(); }
  },
};
let harness: DocumentHarness;
const events: any[] = [];
const client: HarnessClient = { send(message) { if (message.kind === 'event') events.push(message.envelope.event); } };
let commandId = 0; let docId = '';
async function command(command: EngineCommand) {
  const result = await harness.dispatch({ protocolVersion: PROTOCOL_VERSION, requestId: `paper-${commandId++}`, command }, client);
  assert(result.ok, result.error?.message); return result.value;
}
async function snapshot(): Promise<DocumentSnapshot> {
  const result = await command({ type: 'getSnapshot', docId }); assert(result?.type === 'snapshot'); return result.snapshot;
}
async function until(check: () => Promise<boolean>, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (!await check()) { assert(Date.now() < deadline, 'Acceptance timed out'); await new Promise((r) => setTimeout(r, 250)); }
}
async function check(name: string, run: () => Promise<unknown>) {
  log(`Check: ${name}`); const start = Date.now();
  try { const details = await run(); report.checks.push({ name, passed: true, elapsedMs: Date.now() - start, details }); }
  catch (error) { report.checks.push({ name, passed: false, error: clean(String(error)) }); throw error; }
  finally { save(); }
}
const setup = () => {
  harness = new DocumentHarness({ projectsDir: reusedProjects ?? resolve(output, 'projects'), driverFactory: async () => measured });
  harness.configure({ profile, concurrency: 3, layoutEnabled: true });
};
const data = new Uint8Array(readFileSync(resolve(root, 'samples/resnet.pdf')));
setup();
try {
  const opened = await command({ type: 'openDocument', name: 'resnet.pdf', data }); assert(opened?.type === 'opened'); docId = opened.doc.docId;
  await command({ type: 'subscribe', docId, afterSeq: 0 });
  await until(async () => (await snapshot()).analyzed, 60_000);
  const original = await snapshot();
  const blocks = original.pageBlocks.flatMap((p) => p ?? []).filter((b) => isTranslatable(b.kind));
  report.pages = original.pages.length; report.blocks = blocks.length; save();
  log(`Parsed ${original.pages.length} pages; ${blocks.length} translatable blocks`);
  await command({ type: 'saveGlossaryEntry', docId, entry: { id: 'residual', source: 'residual learning', target: '残差学习' } });
  await check('pause drains real requests and holds work during viewport/settings changes', async () => {
    if (reusedProjects) {
      assert(blocks.every((b) => original.translations[b.id]?.state === 'committed'), 'A completed paper is required for reuse');
      await command({ type: 'cancel', docId });
      assert.equal(report.requests.length, 0);
      return { reusedCompletePaper: true, noTranslationRequests: true };
    }
    await command({ type: 'requestTranslation', docId, nodeIds: blocks.map((b) => b.id), priority: 'background' });
    await until(async () => report.requests.length >= 3);
    await command({ type: 'cancel', docId });
    await until(async () => !(await snapshot()).activity?.requests.length);
    const count = report.requests.length;
    await command({ type: 'reprioritize', docId, visible: [blocks.at(-1)!.id], nearby: [] });
    harness.configure({ profile, concurrency: 3, layoutEnabled: false });
    harness.configure({ profile, concurrency: 3, layoutEnabled: true });
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(report.requests.length, count); assert.equal((await snapshot()).activity?.paused, 'user');
    return { requestsDrained: count, queuePreserved: (await snapshot()).activity?.queued };
  });
  await check('whole-paper translation', async () => {
    await command({ type: 'resume', docId });
    let previous = -1;
    await until(async () => {
      const s = await snapshot(); const done = blocks.filter((b) => s.translations[b.id]?.state === 'committed').length;
      if (done !== previous) { previous = done; log(`Translated ${done}/${blocks.length}`); }
      assert(!s.activity?.paused, `Engine paused: ${s.activity?.paused}`);
      return !s.activity?.queued && !s.activity?.requests.length;
    }, 900_000);
    const state = await snapshot();
    report.translations = blocks.map((b) => ({ page: b.pageIndex + 1, kind: b.kind, source: b.sourceText,
      state: state.translations[b.id]?.state, target: segmentsText(state.translations[b.id]?.segments ?? []) }));
    const failed = report.translations.filter((b: any) => b.state !== 'committed');
    assert.equal(failed.length, 0, `${failed.length} blocks did not commit`);
    return { committed: blocks.length, sentences: Object.values(state.translations).reduce((n, t) => n + t.segments.length, 0), usage: state.usage };
  });
  await check('real first-page layout completes or falls back within its deadline in both modes', async () => {
    const outcomes = [];
    for (const mode of ['faithful', 'reading'] as const) {
      await command({ type: 'requestTargetLayout', docId, pageIndex: 0, mode });
      await until(async () => !(await snapshot()).activity?.layout, 60_000);
      const state = await snapshot(); const plan = state.targetLayouts.find((p) => p.pageIndex === 0 && p.mode === mode);
      assert(plan || state.activity?.layoutFallback?.mode === mode, 'Layout needs a validated plan or explicit fallback');
      assert(blocks.every((b) => state.translations[b.id]?.state === 'committed'), 'Layout must preserve readable text');
      outcomes.push({ mode, outcome: plan ? 'model-plan' : 'local-fallback', plan });
    }
    return outcomes;
  });
  await check('retranslation keeps readable text and reanchors a note', async () => {
    const before = await snapshot(); const body = blocks.find((b) => b.kind === 'paragraph' && b.sourceText.length > 200)!;
    const old = before.translations[body.id]!; const text = segmentsText(old.segments);
    await command({ type: 'saveAnnotation', docId, annotation: { id: 'paper-note', kind: 'note', color: 'yellow', side: 'target',
      nodeId: body.id, span: [0, 6], quote: text.slice(0, 6), note: '重译后仍保留的阅读批注', revisionId: old.revisionId, createdAt: new Date().toISOString() } });
    await command({ type: 'retranslate', docId, nodeId: body.id });
    assert.equal(segmentsText((await snapshot()).translations[body.id]!.segments), text);
    await until(async () => { const t = (await snapshot()).translations[body.id]!; return t.state === 'committed' && t.revisionId !== old.revisionId; });
    assert((await snapshot()).annotations[0]?.reanchored);
    return { oldTextKeptWhileWaiting: true, annotation: (await snapshot()).annotations[0] };
  });
  await check('restart restores the paper, terminology, annotations and explicit pause without API calls', async () => {
    await command({ type: 'cancel', docId }); const before = await snapshot(); const count = report.requests.length;
    await harness.close(); setup();
    await command({ type: 'openDocument', name: 'resnet-renamed.pdf', data });
    const after = await snapshot();
    assert.deepEqual(after.translations, before.translations); assert.deepEqual(after.annotations, before.annotations);
    assert.deepEqual(after.glossary, before.glossary); assert.equal(after.activity?.paused, 'user'); assert.equal(report.requests.length, count);
    return { noAdditionalRequests: true, restoredBlocks: Object.keys(after.translations).length };
  });
} catch (error) { log(`Acceptance stopped: ${clean(String(error))}`); process.exitCode = 1; }
finally {
  await harness!.close();
  report.finishedAt = new Date().toISOString(); report.passed = report.checks.length === 5 && report.checks.every((c: any) => c.passed);
  report.errors = events.filter((e) => e.type === 'error');
  report.totals = report.requests.reduce((s: any, r: any) => ({ requests: s.requests + 1, inputTokens: s.inputTokens + (r.inputTokens ?? 0), outputTokens: s.outputTokens + (r.outputTokens ?? 0) }), { requests: 0, inputTokens: 0, outputTokens: 0 });
  save(); log(JSON.stringify({ report: resolve(output, 'report.json'), passed: report.passed, totals: report.totals }));
}
