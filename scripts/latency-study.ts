/** Six opt-in calls compare complete paragraphs with a two-sentence prefix.
 * Credentials arrive on stdin; complete paragraph context is kept in both arms. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { strict as assert } from 'node:assert';
import { PiModelDriver, type ModelProfile } from '../packages/engine/src/index';
import { planBlock, chunkSentences } from '../packages/engine/src/translation/plan';
import { buildUserPrompt, SYSTEM_PROMPT } from '../packages/engine/src/translation/prompt';
import { SegmentStreamDecoder } from '../packages/engine/src/translation/decoder';
import { checkSentence } from '../packages/engine/src/translation/validate';
import type { Block } from '@babelpaper/core';
import { resnetBlocks } from './paper-fixture';
const root = process.argv[2]!;
const profile = JSON.parse(await new Promise<string>((r) => {
  let data = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (s) => { data += s; }); process.stdin.on('end', () => r(data));
})) as ModelProfile;
assert(profile.apiKey && profile.model && profile.baseUrl);
const output = resolve(root, 'scratch', `latency-study-${Date.now()}`); mkdirSync(output, { recursive: true });
const paragraphs = (await resnetBlocks(root)).filter((b) => b.kind === 'paragraph' && b.sourceText.length > 600).slice(0, 3);
assert.equal(paragraphs.length, 3, 'Latency study requires three long native paragraphs');
const report: any = { model: profile.model, requestLimit: 6, samples: [], scope: 'Small paired study; not a p95 population estimate or human quality acceptance.' };
const save = () => writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2).replaceAll(profile.apiKey, '[REDACTED]'));
console.log(`Latency study: ${output}`);
const driver = await PiModelDriver.create(profile, { timeoutMs: 90_000 });
for (let i = 0; i < paragraphs.length; i++) {
  const item = paragraphs[i]!;
  const block: Block = item;
  const plan = planBlock(block, () => null);
  for (const arm of i % 2 ? ['prefix', 'full'] : ['full', 'prefix']) {
    assert(report.samples.length < report.requestLimit);
    const sentences = arm === 'prefix' ? plan.sentences.slice(0, 2) : chunkSentences(plan.sentences, 2400)[0]!;
    const sample: any = { paragraph: i, arm, sentences: sentences.length, source: item.sourceText, records: [], errors: [], startedAt: Date.now() };
    report.samples.push(sample); save();
    const decoder = new SegmentStreamDecoder();
    const accept = (decoded: ReturnType<SegmentStreamDecoder['push']>) => {
      sample.errors.push(...decoded.errors);
      for (const record of decoded.records) {
        const sentence = sentences.find((s) => s.id === record.sentenceId);
        if (!sentence) { sample.errors.push('unexpected sentence'); continue; }
        const checked = checkSentence(plan, sentence, plan.sentences.indexOf(sentence), record.target);
        if (!checked.ok) { sample.errors.push(checked.problem); continue; }
        sample.firstSentenceMs ??= Date.now() - sample.startedAt;
        sample.records.push(record);
      }
    };
    const result = await driver.call({ system: SYSTEM_PROMPT,
      user: buildUserPrompt({ title: 'Deep Residual Learning for Image Recognition', kind: 'paragraph',
        paragraph: arm === 'prefix' ? item.sourceText : undefined }, sentences),
      maxOutputTokens: 6000, signal: new AbortController().signal,
      onText(delta) { sample.firstTextMs ??= Date.now() - sample.startedAt; accept(decoder.push(delta)); } });
    accept(decoder.end());
    Object.assign(sample, result, { elapsedMs: Date.now() - sample.startedAt, complete: sample.records.length === sentences.length && !sample.errors.length });
    save(); console.log(`${i} ${arm}: first sentence ${sample.firstSentenceMs ?? 'missing'} ms; complete=${sample.complete}`);
  }
}
report.passed = report.samples.every((s: any) => s.complete && s.stopReason === 'stop'); save();
if (!report.passed) process.exitCode = 1;
