/**
 * Optional downloader for open-source public PDF RAG benchmark datasets into
 * `benchmarks/rag-eval/data/` (gitignored).
 *
 * Examples:
 *   node benchmarks/rag-eval/fetch-public.mjs --dataset financebench --docs 6
 *   node benchmarks/rag-eval/fetch-public.mjs --dataset mmlongbench
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const dataRoot = join(root, 'benchmarks/rag-eval/data');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const val = argv[i + 1];
    if (val && !val.startsWith('--')) {
      out[key] = val;
      i++;
    } else {
      out[key] = '1';
    }
  }
  return out;
}

async function downloadFile(url, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'BabelPaper-RAG-Eval/1.0' },
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
    const buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(dest, buf);
    return buf;
  } catch (fetchErr) {
    // Fallback to system curl (which automatically honors OS/git proxy on Windows/macOS).
    try {
      execFileSync('curl', ['-fsSL', '--retry', '2', '-A', 'BabelPaper-RAG-Eval/1.0', '-o', dest, url], {
        stdio: 'pipe',
        timeout: 60_000,
      });
      return readFileSync(dest);
    } catch {
      throw fetchErr;
    }
  }
}

async function fetchFinanceBench(maxDocs) {
  const fbDir = join(dataRoot, 'financebench');
  const pdfsDir = join(fbDir, 'pdfs');
  mkdirSync(pdfsDir, { recursive: true });

  const jsonlUrl =
    'https://raw.githubusercontent.com/patronus-ai/financebench/main/data/financebench_open_source.jsonl';
  const jsonlPath = join(fbDir, 'financebench_open_source.jsonl');
  console.log(`[fetch-public] Downloading FinanceBench questions -> ${jsonlPath}`);
  const rawBuf = await downloadFile(jsonlUrl, jsonlPath);
  const rows = rawBuf
    .toString('utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  const uniqueDocs = [...new Set(rows.map((r) => r.doc_name).filter(Boolean))].slice(0, maxDocs);
  console.log(`[fetch-public] Found ${rows.length} questions; downloading first ${uniqueDocs.length} real corporate PDFs...`);

  let okCount = 0;
  for (const docName of uniqueDocs) {
    const fileName = docName.toLowerCase().endsWith('.pdf') ? docName : `${docName}.pdf`;
    const dest = join(pdfsDir, fileName);
    if (existsSync(dest)) {
      console.log(`  [cached] ${fileName}`);
      okCount++;
      continue;
    }
    const pdfUrl = `https://raw.githubusercontent.com/patronus-ai/financebench/main/pdfs/${encodeURIComponent(fileName)}`;
    try {
      const buf = await downloadFile(pdfUrl, dest);
      console.log(`  [ok] ${fileName} (${(buf.byteLength / 1024 / 1024).toFixed(2)} MB)`);
      okCount++;
    } catch (err) {
      console.warn(`  [skip] ${fileName}: ${err.message}`);
    }
  }
  console.log(`\nDone! Downloaded ${okCount} FinanceBench PDFs. Run:\n  pnpm eval:rag -- --suite financebench`);
}

async function fetchMMLongBenchMeta() {
  const dir = join(dataRoot, 'mmlongbench');
  mkdirSync(join(dir, 'documents'), { recursive: true });
  const samplesUrl = 'https://raw.githubusercontent.com/EdinburghNLP/MMLongBench/main/data/samples.json';
  const dest = join(dir, 'samples.json');
  console.log(`[fetch-public] Downloading MMLongBench-Doc samples.json -> ${dest}`);
  await downloadFile(samplesUrl, dest);
  console.log(
    `\nDownloaded MMLongBench-Doc metadata!\n` +
      `Next: download the PDF bundle from HuggingFace (yubo2333/MMLongBench-Doc) into:\n  ${join(dir, 'documents')}\n` +
      `Then run:\n  pnpm eval:rag -- --suite mmlongbench`,
  );
}

const args = parseArgs(process.argv.slice(2));
const dataset = (args.dataset ?? 'financebench').toLowerCase();
const maxDocs = Math.max(1, Math.min(84, Number(args.docs ?? 6)));

if (dataset === 'financebench') {
  await fetchFinanceBench(maxDocs);
} else if (dataset === 'mmlongbench') {
  await fetchMMLongBenchMeta();
} else {
  console.error('Supported --dataset values: financebench | mmlongbench');
  process.exitCode = 1;
}
