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
        timeout: 240_000,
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
  let cursor = 0;
  const concurrency = 6;
  const worker = async () => {
    while (cursor < uniqueDocs.length) {
      const docName = uniqueDocs[cursor++];
      const fileName = docName.toLowerCase().endsWith('.pdf') ? docName : `${docName}.pdf`;
      const dest = join(pdfsDir, fileName);
      if (existsSync(dest)) {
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
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, uniqueDocs.length) }, () => worker()));
  console.log(`\nDone! ${okCount}/${uniqueDocs.length} FinanceBench PDFs ready. Run:\n  pnpm eval:rag -- --suite financebench`);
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

async function fetchRealManuals() {
  const dir = join(dataRoot, 'real-manuals', 'pdfs');
  mkdirSync(dir, { recursive: true });
  const manuals = [
    {
      fileName: 'rp2350-datasheet.pdf',
      label: 'Raspberry Pi RP2350 Datasheet (~1,368p)',
      urls: [
        'https://raw.githubusercontent.com/sparkfun/SparkFun_Thing_Plus_RP2350/main/docs/assets/component_documentation/rp2350-datasheet.pdf',
        'https://datasheets.raspberrypi.com/rp2350/rp2350-datasheet.pdf',
      ],
    },
    {
      fileName: 'riscv-spec.pdf',
      label: 'RISC-V Official ISA Manual (~1,000p)',
      urls: [
        'https://github.com/riscv/riscv-isa-manual/releases/download/riscv-isa-release-4c5188d-2026-12-04/riscv-spec.pdf',
      ],
    },
    {
      fileName: 'stm32h7-rm0433.pdf',
      label: 'STM32H7 Reference Manual RM0433 (~3,300p)',
      urls: [
        'https://www.st.com/resource/en/reference_manual/rm0433-stm32h742-stm32h743753-and-stm32h750-value-line-advanced-armbased-32bit-mcus-stmicroelectronics.pdf',
      ],
    },
  ];

  console.log(`[fetch-public] Downloading ${manuals.length} real ultra-long English hardware manuals -> ${dir}`);
  let okCount = 0;
  await Promise.all(
    manuals.map(async (m) => {
      const dest = join(dir, m.fileName);
      if (existsSync(dest)) {
        const sizeMb = (readFileSync(dest).byteLength / 1024 / 1024).toFixed(2);
        console.log(`  [cached] ${m.fileName} (${sizeMb} MB) — ${m.label}`);
        okCount++;
        return;
      }
      let lastErr;
      for (const url of m.urls) {
        try {
          console.log(`  [downloading] ${m.fileName} from ${url} ...`);
          const buf = await downloadFile(url, dest);
          console.log(`  [ok] ${m.fileName} (${(buf.byteLength / 1024 / 1024).toFixed(2)} MB) — ${m.label}`);
          okCount++;
          return;
        } catch (err) {
          lastErr = err;
        }
      }
      console.warn(`  [skip] ${m.fileName}: ${lastErr?.message ?? 'download failed'}`);
    }),
  );
  console.log(`\nDone! ${okCount}/${manuals.length} real ultra-long manuals ready. Run:\n  pnpm eval:rag -- --suite real-manuals`);
}

const args = parseArgs(process.argv.slice(2));
const dataset = (args.dataset ?? 'financebench').toLowerCase();
const maxDocs = Math.max(1, Math.min(84, Number(args.docs ?? 6)));

if (dataset === 'financebench') {
  await fetchFinanceBench(maxDocs);
} else if (dataset === 'mmlongbench') {
  await fetchMMLongBenchMeta();
} else if (dataset === 'real-manuals') {
  await fetchRealManuals();
} else {
  console.error('Supported --dataset values: financebench | mmlongbench | real-manuals');
  process.exitCode = 1;
}
