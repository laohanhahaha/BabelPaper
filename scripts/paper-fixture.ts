/** Real paper fixtures are parsed locally; no ignored historical report is required. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pdfLoader, createAnalysisState } from '../packages/engine/src/pdf/source';

export async function resnetBlocks(root: string) {
  const pdf = await pdfLoader.load(new Uint8Array(readFileSync(resolve(root, 'samples/resnet.pdf'))), 'resnet.pdf');
  const state = createAnalysisState();
  const blocks = [];
  try { for (const page of pdf.pages) blocks.push(...await pdf.analyzePage(page.index, state)); }
  finally { await pdf.close(); }
  return blocks;
}
