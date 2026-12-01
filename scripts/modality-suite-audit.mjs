/** Offline evidence/label audit for the expanded diagnostic suite. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const directory = resolve(process.argv[2] ?? 'scratch/modality-suite-2026-10-16');
const read = path => JSON.parse(readFileSync(resolve(directory, path), 'utf8'));
const criteria = read('criteria.json');
const normalize = text => text.replace(/\s+/g, '');
const sourceNormalize = text => normalize(text).replace(/(?<=\p{Ll})-(?=\p{Ll})/gu, '');
// Only punctuation equivalences; never fold numeric glyphs or mathematical exponents.
const typography = text => normalize(text).replace(/[？！，：；（）“”‘’]/g, character => ({ '？':'?', '！':'!', '，':',', '：':':', '；':';', '（':'(', '）':')', '“':'"', '”':'"', '‘':"'", '’':"'" })[character]);
const cases = [];
for (const item of criteria.cases) for (const modality of ['text', 'full', 'crop']) {
  const path = `${item.id}-${modality}/report.json`; if (!existsSync(resolve(directory, path))) continue;
  const report = read(path); if (report.status === 'running') continue;
  const evidence = report.finding?.evidence ?? [];
  const checks = evidence.map(entry => {
    const block = item.text.find(block => block.nodeId === entry.nodeId);
    const sourceExact = !!block && !!entry.sourceQuote?.trim() && normalize(block.source).includes(normalize(entry.sourceQuote));
    return { nodeId: entry.nodeId, sourceExact,
      sourceLineHyphenMatch: sourceExact || !!block && !!entry.sourceQuote?.trim() && sourceNormalize(block.source).includes(sourceNormalize(entry.sourceQuote)),
      targetExact: !!block && !!entry.targetQuote?.trim() && normalize(block.target).includes(normalize(entry.targetQuote)),
      targetTypographyMatch: !!block && !!entry.targetQuote?.trim() && sourceNormalize(typography(block.target)).includes(sourceNormalize(typography(entry.targetQuote))),
      withinQuoteLimit: entry.sourceQuote?.length <= 140 && entry.targetQuote?.length <= 140 };
  });
  const quotesGrounded = checks.length > 0 && checks.every(check => check.sourceLineHyphenMatch && check.targetTypographyMatch);
  cases.push({ id: report.id, family: item.family, paper: item.paper, modality, status: report.status, expected: item.expectedStatus,
    actual: report.finding?.status ?? null, judgementCorrect: report.status === 'completed' && report.finding?.status === item.expectedStatus,
    quotesGrounded, exactQuotes: checks.length > 0 && checks.every(check => check.sourceExact && check.targetExact),
    quotesWithinLimit: checks.length > 0 && checks.every(check => check.withinQuoteLimit), checks,
    elapsedMs: report.elapsedMs, inputTokens: report.inputTokens ?? 0, outputTokens: report.outputTokens ?? 0, cacheReadTokens: report.cacheReadTokens ?? 0,
    wireEffort: report.wireOptions?.reasoning_effort });
}
const summarize = selected => {
  const complete = selected.filter(row => row.status === 'completed');
  const times = selected.map(row => row.elapsedMs).sort((a,b) => a-b);
  return { count: selected.length, completed: complete.length, correct: selected.filter(row => row.judgementCorrect).length,
    falsePositive: complete.filter(row => row.expected === 'clear' && row.actual === 'defect').length,
    falseNegative: complete.filter(row => row.expected === 'defect' && row.actual === 'clear').length,
    uncertain: complete.filter(row => row.actual === 'uncertain').length,
    quotesGrounded: selected.filter(row => row.quotesGrounded).length,
    exactQuotes: selected.filter(row => row.exactQuotes).length,
    quotesWithinLimit: selected.filter(row => row.quotesWithinLimit).length,
    correctAndGrounded: selected.filter(row => row.judgementCorrect && row.quotesGrounded).length,
    minSeconds: times.length ? Math.round(times[0]/100)/10 : null,
    maxSeconds: times.length ? Math.round(times.at(-1)/100)/10 : null,
    medianSeconds: times.length ? Math.round((times[Math.floor((times.length-1)/2)] + times[Math.ceil((times.length-1)/2)])/200)/10 : null,
    inputTokens: selected.reduce((n,row)=>n+row.inputTokens,0), outputTokens: selected.reduce((n,row)=>n+row.outputTokens,0) };
};
const audit = { cases, byModality: Object.fromEntries(['text','full','crop'].map(modality => [modality,summarize(cases.filter(row=>row.modality===modality))])),
  byFamily: Object.fromEntries([...new Set(criteria.cases.map(item=>item.family))].map(family => [family,
    Object.fromEntries(['text','full','crop'].map(modality=>[modality,summarize(cases.filter(row=>row.family===family && row.modality===modality))]))])),
  method: 'Known labels and quotation existence checked separately. exactQuotes ignores whitespace only; quotesGrounded also permits word line-hyphen removal and target punctuation-width/curly-quote equivalences, without folding numbers or mathematical glyphs. Nonempty quote existence and <=140-char instruction compliance are counted separately. Existence does not prove relevance or reasoning.',
  limitation: 'One defect/control pair per family; synthetic manipulations and an actual native-kind field in the text heading condition. Per-family comparisons and human checks are required. Not a general benchmark.' };
writeFileSync(resolve(directory, 'audit.json'), JSON.stringify(audit,null,2));
console.log(JSON.stringify({ audited: cases.length, byModality: audit.byModality, errors: cases.filter(row=>!row.judgementCorrect).map(row=>({id:row.id,family:row.family,expected:row.expected,actual:row.actual,status:row.status})) }));
