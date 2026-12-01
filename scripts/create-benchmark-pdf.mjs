// A deterministic born-digital fixture: two columns, captions and vector figures.
// Usage: node scripts/create-benchmark-pdf.mjs scratch/benchmark-20.pdf 20
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const target = resolve(process.argv[2] ?? 'scratch/benchmark-20.pdf');
const count = Number(process.argv[3] ?? 20);
if (!Number.isInteger(count) || count < 1 || count > 1000) throw new Error('page count must be 1–1000');
const objects = [];
const put = (text) => { objects.push(text); return objects.length; };
put('<< /Type /Catalog /Pages 2 0 R >>');
put('');
put('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
put('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
const pageIds = [];
const escaped = (s) => s.replace(/[\\()]/g, '\\$&');
for (let page = 0; page < count; page++) {
  const lines = [];
  const text = (x, y, font, size, value) => lines.push(`BT /${font} ${size} Tf ${x} ${y} Td (${escaped(value)}) Tj ET`);
  text(40, 766, 'F2', page === 0 ? 18 : 9, page === 0 ? 'Benchmark Academic Paper' : 'Structure-Preserving Bilingual Reading');
  text(40, 731, 'F2', 13, `${page + 1}. Experimental Analysis`);
  for (const x of [40, 320]) {
    for (let para = 0; para < 6; para++) {
      const y = 700 - para * 94;
      const content = [
        'Deep neural networks [1] improve recognition.',
        'Our method preserves document structure and',
        'keeps figures and citations in their context.',
        'The results support bilingual academic reading.',
        'Measurements are reported for each sentence.',
      ];
      content.forEach((line, i) => text(x, y - i * 12, 'F1', 10, line));
    }
  }
  lines.push('0.3 0.4 0.6 rg 100 75 120 40 re f 0 g');
  text(100, 60, 'F1', 9, `Figure ${page + 1}. A bounded vector figure.`);
  text(296, 28, 'F1', 9, String(page + 1));
  const stream = lines.join('\n');
  const pageId = put('');
  const contentId = put(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  objects[pageId - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
  pageIds.push(pageId);
}
objects[1] = `<< /Type /Pages /Count ${count} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`;
let pdf = '%PDF-1.7\n';
const offsets = [0];
objects.forEach((obj, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`; });
const xref = Buffer.byteLength(pdf);
pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
pdf += offsets.slice(1).map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('');
pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, pdf);
console.log(`${target}: ${count} pages, ${Buffer.byteLength(pdf)} bytes`);
