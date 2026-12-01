import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { isTranslatable, segmentsText, type DocumentSnapshot } from '@babelpaper/core';

export interface ModalityFixture {
  id: string; family: string; paper: string; snapshot: DocumentSnapshot; sourcePath: string;
  focusIds: string[]; task: string; expectedStatus: 'defect' | 'clear'; provenance: string;
  anchors: string[];
}
const ids = {
  images: ['1b4e899a-8c36-4f34-a5fb-1a0b76abb7d6', 'ffe34392-773d-423a-947c-8edd0a3b2292'],
  question: ['95856468-2f3d-48ed-9f9a-57b8469525a5', '0551402b-49ef-4fc9-81c8-ef2b10e220ca'],
  abstract: ['413d395d-4394-4538-9b3d-2c1183274144'], heading: ['c2e854d1-c115-4ea4-a2b3-240ef287bb42'],
  negation: ['404be22c-5b9b-42f3-b495-3b6969997925'], number: ['87931233-64d5-4836-bd7a-6150bba9357a'],
};
export function visibleTarget(snapshot: DocumentSnapshot, id: string): string {
  const block = snapshot.pageBlocks.flatMap(page => page ?? []).find(block => block.id === id)!;
  return isTranslatable(block.kind) ? segmentsText(snapshot.translations[id]?.segments ?? []) : block.sourceText;
}
function replace(snapshot: DocumentSnapshot, id: string, before: string, after: string) {
  let count = 0;
  for (const segment of snapshot.translations[id]!.segments) for (const inline of segment.inlines) {
    if (inline.type === 'text' && inline.text.includes(before)) { inline.text = inline.text.replace(before, after); count++; }
  }
  assert.equal(count, 1, `Expected one controlled change: ${before}`);
}
export function expandedFixtures(root: string): ModalityFixture[] {
  const corpus = resolve(root, 'scratch/corpus-live-2026-10-12-1791748664778');
  const load = (path: string) => JSON.parse(readFileSync(resolve(root, path), 'utf8')) as DocumentSnapshot;
  const rlfn = load('scratch/review-compare-2026-10-16-r2/continuation/baseline-snapshot.json');
  const naf = load('scratch/review-compare-2026-10-16-r2/ordinary/baseline-snapshot.json');
  const sfhn = load('scratch/review-compare-2026-10-16-r2/layout/baseline-snapshot.json');
  const hd = load('scratch/corpus-live-2026-10-12-1791748664778/paper-09-539931a3/snapshot.json');
  const repairedNaf = load('scratch/review-compare-2026-10-16-r2/ordinary/adaptive/candidate-snapshot.json');
  const cases: ModalityFixture[] = [];
  const add = (family: keyof typeof ids, paper: string, bad: DocumentSnapshot, good: DocumentSnapshot, task: string, provenance: string, anchors: string[]) => {
    for (const [i, snapshot] of [bad, good].entries()) {
      const id = `sample-${String(cases.length + 1).padStart(2, '0')}`;
      for (const nodeId of ids[family]) assert(snapshot.pageBlocks.flatMap(page => page ?? []).some(block => block.id === nodeId));
      cases.push({ id, family, paper, snapshot, focusIds: ids[family], task, expectedStatus: i === 0 ? 'defect' : 'clear', provenance,
        sourcePath: resolve(corpus, paper, 'snapshot.json'), anchors });
    }
  };
  const fixedImages = structuredClone(rlfn);
  replace(fixedImages, ids.images[0]!, '重建图像的质量。', '重建图像的');
  replace(fixedImages, ids.images[1]!, '图像。', '质量。');
  add('images', 'paper-02-a9abc846', rlfn, fixedImages,
    'Check only the junction: the first assigned block ends with a sentence continued by the start of the second. Is the reconstructed-images meaning translated exactly once? A split fragment alone is valid; ignore other block boundaries.',
    'Real repeated image fragment; corrected control changes only the two boundary targets.', ['图像', '质量']);
  const fixedQuestion = structuredClone(naf);
  replace(fixedQuestion, ids.question[0]!, 'SOTA？', 'SOTA');
  add('question', 'paper-12-3bf796aa', naf, fixedQuestion,
    'Check only whether the SOTA-performance question joins coherently across the two assigned blocks, including its punctuation. Do not audit the rest of the second block.',
    'Real premature question mark; corrected control removes that one mark.', ['SOTA', '性能']);
  add('abstract', 'paper-12-3bf796aa', naf, repairedNaf,
    'Check only whether the assigned abstract body has a complete Chinese translation. Technical names may remain English; an entirely English abstract body is not a completed Chinese translation.',
    'Real omitted abstract; control uses the independently checked real Step 5 repair from the preceding experiment.', ['Abstract', '摘要']);
  const fixedHeading = structuredClone(sfhn);
  const heading = fixedHeading.pageBlocks.flatMap(page => page ?? []).find(block => block.id === ids.heading[0])!;
  assert.equal(heading.kind, 'footnote'); heading.kind = 'heading'; heading.level = 1;
  add('heading', 'paper-14-c097d4a0', sfhn, fixedHeading,
    'Check only the visual/structural role of the assigned top-level section title III. PROPOSED METHOD. It should be a section heading with a clear heading hierarchy, not footnote-sized body text. Text input supplies the actual block kind; image input requires visual judgement. Ignore missing spaces after the Roman numeral.',
    'Real section title classified as footnote; control changes only its block kind and level.', ['III', '所提方法']);
  const badNegation = structuredClone(hd);
  replace(badNegation, ids.negation[0]!, '不适用于采集动态场景', '适用于采集动态场景');
  add('negation', 'paper-09-539931a3', badNegation, hd,
    'Check only whether the claim about single-sensor systems being suitable or unsuitable for capturing dynamic scenes preserves the source negation. Ignore the unfinished sentence at the end of the assigned block.',
    'Synthetic deletion of one negation in an otherwise unchanged real translation; unmodified translation is the control.', ['not suitable', '适用于']);
  const badNumber = structuredClone(hd);
  replace(badNumber, ids.number[0]!, '1.71', '7.11');
  add('number', 'paper-09-539931a3', badNumber, hd,
    'Check only the numerical average-PSNR advantage of HDNet over DGSMP, including its unit and comparison direction. Ignore counts of comparison methods and all other metrics.',
    'Synthetic transposition 1.71 -> 7.11 in a real target result; unmodified translation is the control.', ['1.71', '7.11', 'dB']);
  return cases;
}
