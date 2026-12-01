/** Offline quote checks against the frozen snapshots; never calls a provider. */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const directory = resolve(process.argv[2] ?? 'scratch/modality-compare-2026-10-16');
const read = name => JSON.parse(readFileSync(resolve(directory, name), 'utf8'));
const criteria = read('criteria.json');
const normalize = text => text.replace(/\s+/g, '');
const target = (snapshot, id) => snapshot.translations[id].segments.flatMap(segment => segment.inlines.map(inline => inline.text ?? inline.display ?? '')).join('');
const cases = [];
for (const item of criteria.cases) {
  const snapshot = read(`${item.id}/snapshot.json`);
  const blocks = snapshot.pageBlocks.flatMap(page => page ?? []);
  const source = normalize(criteria.focusIds.map(id => blocks.find(block => block.id === id).sourceText).join(' ').replace(/(\p{L})-\s+(\p{L})/gu, '$1$2'));
  for (const modality of ['text', 'full', 'crop']) {
    const result = read(`${item.id}-${modality}/report.json`);
    const finding = result.finding;
    const quotes = finding ? {
      beforeTailMatches: !!finding.beforeTail.trim() && normalize(target(snapshot, criteria.focusIds[0])).endsWith(normalize(finding.beforeTail)),
      afterHeadMatches: !!finding.afterHead.trim() && normalize(target(snapshot, criteria.focusIds[1])).startsWith(normalize(finding.afterHead)),
      sourceJoinMatches: !!finding.sourceJoin.trim() && source.includes(normalize(finding.sourceJoin.replace(/^[.…\s]+|[.…\s]+$/g, ''))),
    } : null;
    cases.push({ id: result.id, judgementCorrect: result.judgementMatches === true, quotes,
      allQuotesMatch: !!quotes && Object.values(quotes).every(Boolean), wireEffort: result.wireOptions?.reasoning_effort,
      elapsedMs: result.elapsedMs, inputTokens: result.inputTokens, outputTokens: result.outputTokens, cacheReadTokens: result.cacheReadTokens });
  }
}
const audit = { completed: true, cloudCalls: 0, cases,
  correctJudgements: cases.filter(item => item.judgementCorrect).length,
  exactEvidenceCases: cases.filter(item => item.allQuotesMatch).length,
  method: 'Chinese quotes must match a suffix/prefix of the actual target blocks after whitespace normalization. Joined source phrase must be present after source line-hyphen joining and outer ellipsis removal.',
  interpretation: 'Exact quote checks are separate from semantic judgement and document quality. A mismatch may be paraphrase, OCR error or fabrication; human inspection is still required.',
  humanObservations: [
    'Full-page positive case sourceJoin incorrectly repeats the suffix: practical tical applications.',
    'Full-page corrected case quotes include text not present at the boundary, and omit the actual page-2 beginning 最重要的因素。',
    'Cropped corrected case reads the correct semantic junction but rewrites the requested verbatim quote: 而是 instead of 尤其是, and 常常 instead of 通常.',
    'Text-only cases identify both the defect and corrected control with matching quotes.',
  ] };
writeFileSync(resolve(directory, 'audit.json'), JSON.stringify(audit, null, 2));
console.log(JSON.stringify({ correctJudgements: audit.correctJudgements, exactEvidenceCases: audit.exactEvidenceCases, cases }));
