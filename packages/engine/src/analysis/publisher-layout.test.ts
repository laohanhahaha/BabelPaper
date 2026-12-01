import { describe, expect, it } from 'vitest';
import { analyzePage, createAnalysisState, type TextRun } from './analyze';
const run = (str: string, x0: number, x1: number, baseline: number, size = 10, font = 'body'): TextRun => ({ str, x0, x1, baseline, size, font });
describe('publisher front matter', () => {
  it('keeps an inline abstract and keywords out of the author region before the first section', () => {
    const runs = [run('A scientific paper title', 50, 500, 60, 18, 'title'), run('Alice Author and Bob Author', 50, 350, 95, 10),
      run('Abstract. We describe a simple method for image restoration.', 50, 550, 135),
      run('The method improves results and uses a standard architecture.', 50, 550, 148),
      run('Keywords: image restoration, networks', 50, 350, 178), run('1 Introduction', 50, 200, 220, 13, 'bold'),
      ...Array.from({ length: 8 }, (_, i) => run('This paragraph discusses the experimental setup and results.', 50, 550, 245 + i * 13))];
    const blocks = analyzePage({ index: 0, width: 600, height: 800, runs, graphics: [] }, createAnalysisState());
    expect(blocks.find(block => block.sourceText.startsWith('Abstract.'))!.kind).toBe('paragraph');
    expect(blocks.find(block => block.sourceText.startsWith('Keywords:'))!.kind).toBe('paragraph');
    expect(blocks.find(block => block.sourceText.startsWith('Alice Author'))!.kind).toBe('authors');
  });
  it('keeps wrapped title lines translatable instead of excluding the continuation as authors', () => {
    const runs = [run('A deliberately wrapped scientific title', 50, 500, 100, 16, 'title'),
      run('continued on a shorter second line', 50, 350, 118, 16, 'title'), run('Alice Author and Bob Author', 50, 400, 150, 11),
      run('Abstract', 50, 120, 185, 11, 'bold'), ...Array.from({ length: 8 }, (_, i) => run('A long full-width abstract line describes this scientific method.', 50, 550, 205 + i * 13))];
    const blocks = analyzePage({ index: 0, width: 600, height: 800, runs, graphics: [] }, createAnalysisState());
    expect(blocks.filter(b => b.kind === 'title')).toHaveLength(1);
    expect(blocks.find(b => b.kind === 'title')!.sourceText).toContain('continued on a shorter second line');
    expect(blocks.find(b => b.sourceText.includes('Alice Author'))!.kind).toBe('authors');
  });
  it('reads lower columns separately underneath a full-width abstract', () => {
    const runs = [...Array.from({ length: 10 }, (_, i) => run('This abstract fills the entire width of the publisher first page.', 50, 550, 100 + i * 13)),
      ...Array.from({ length: 12 }, (_, i) => run(`Body continuation number ${i} explains the method.`, 315, 550, 320 + i * 13)),
      ...Array.from({ length: 10 }, (_, i) => run(`Author contact ${i}`, 50, 170, 325 + i * 15, 8))];
    const blocks = analyzePage({ index: 0, width: 600, height: 800, runs, graphics: [] }, createAnalysisState());
    const body = blocks.filter(b => b.sourceText.includes('Body continuation'));
    expect(body).toHaveLength(1); expect(body[0]!.lines).toHaveLength(12);
    expect(body[0]!.sourceText).not.toContain('Author contact');
  });
});
