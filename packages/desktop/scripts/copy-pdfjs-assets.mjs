// Copies pdf.js runtime assets (CMaps, standard fonts, wasm decoders, ICC
// profiles) into the renderer's public directory so they ship with the app.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const pdfjsRoot = dirname(require.resolve('pdfjs-dist/package.json'));
const target = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'renderer', 'public', 'pdfjs');

mkdirSync(target, { recursive: true });
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  const from = join(pdfjsRoot, dir);
  if (existsSync(from)) cpSync(from, join(target, dir), { recursive: true });
}
console.log(`pdf.js assets copied to ${target}`);
