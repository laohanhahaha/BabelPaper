/**
 * Deterministic 3-Tier Real-PDF Benchmark Corpus Generator.
 *
 * Produces real PDF 1.7 documents WITH valid native `/Outlines` bookmark trees
 * so `pdfjs-dist` (`pdfLoader`) exercises full real PDF parsing, bookmark
 * extraction, FTS5 indexing, and technical symbol indexing across three scales:
 *
 * 1. Short      (15 pages)    : Academic Vision Paper (`heliosnet-15p.pdf`)
 * 2. Medium     (120 pages)   : Distributed Database Internals (`auroradb-120p.pdf`)
 * 3. Ultra-Long (1,500 pages) : Embedded MCU Reference Manual (`bp32h9-1500p.pdf`)
 *
 * Every document includes realistic same-name distractors across chapters,
 * buried needle facts, multi-hop cross-chapter dependencies, cross-lingual
 * Chinese->English evaluation items, and explicit unanswerable traps.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { EvalDataset, EvalDocumentSpec, EvalQuestion } from './schema';

interface PdfPageSpec {
  header: string;
  title: string;
  paragraphs: string[];
}

interface PdfBookmarkSpec {
  title: string;
  pageIndex: number; // 0-based
}

function pdfEsc(str: string): string {
  // Keep strict ASCII printable range for Type1 Helvetica PDF streams
  return str
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapLine(text: string, maxChars = 84): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      cur = w;
    } else if (cur.length + 1 + w.length <= maxChars) {
      cur += ` ${w}`;
    } else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

/**
 * Emits a standards-compliant PDF 1.7 binary with native `/Outlines` bookmarks
 * readable by `pdfjs-dist`'s `pdf.getOutline()`.
 */
export function buildRealPdfWithOutlines(
  docTitle: string,
  pages: readonly PdfPageSpec[],
  bookmarks: readonly PdfBookmarkSpec[],
): Buffer {
  const objects: string[] = [];
  const put = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = put(''); // 1
  const pagesId = put(''); // 2
  const fontRegularId = put('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'); // 3
  const fontBoldId = put('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'); // 4
  const infoId = put(`<< /Title (${pdfEsc(docTitle)}) /Producer (BabelPaper Eval Generator) >>`); // 5

  const pageObjIds: number[] = [];

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]!;
    const ops: string[] = [];
    const draw = (x: number, y: number, font: 'F1' | 'F2', size: number, text: string) => {
      ops.push(`BT /${font} ${size} Tf ${x} ${y} Td (${pdfEsc(text)}) Tj ET`);
    };

    draw(48, 760, 'F1', 8.5, `${p.header}   |   Page ${i + 1} of ${pages.length}`);
    draw(48, 734, 'F2', 13, p.title);

    let y = 708;
    for (const para of p.paragraphs) {
      for (const line of wrapLine(para, 86)) {
        if (y < 52) break;
        draw(48, y, 'F1', 9.5, line);
        y -= 13;
      }
      y -= 6;
      if (y < 52) break;
    }
    draw(292, 28, 'F1', 9, String(i + 1));

    const stream = ops.join('\n');
    const pageObjId = put('');
    const contentObjId = put(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    objects[pageObjId - 1] =
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> ` +
      `/Contents ${contentObjId} 0 R >>`;
    pageObjIds.push(pageObjId);
  }

  objects[pagesId - 1] = `<< /Type /Pages /Count ${pages.length} /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] >>`;

  // Native PDF /Outlines linked list
  let outlinesRef = '';
  const validBookmarks = bookmarks.filter((b) => b.pageIndex >= 0 && b.pageIndex < pageObjIds.length);
  if (validBookmarks.length > 0) {
    const outlinesRootId = put('');
    const itemIds: number[] = validBookmarks.map(() => put(''));
    for (let i = 0; i < validBookmarks.length; i++) {
      const bm = validBookmarks[i]!;
      const itemId = itemIds[i]!;
      const prevPart = i > 0 ? `/Prev ${itemIds[i - 1]} 0 R ` : '';
      const nextPart = i + 1 < itemIds.length ? `/Next ${itemIds[i + 1]} 0 R ` : '';
      const destPageObj = pageObjIds[bm.pageIndex]!;
      objects[itemId - 1] =
        `<< /Title (${pdfEsc(bm.title)}) /Parent ${outlinesRootId} 0 R ${prevPart}${nextPart}` +
        `/Dest [${destPageObj} 0 R /Fit] >>`;
    }
    objects[outlinesRootId - 1] =
      `<< /Type /Outlines /First ${itemIds[0]} 0 R /Last ${itemIds[itemIds.length - 1]} 0 R /Count ${itemIds.length} >>`;
    outlinesRef = ` /Outlines ${outlinesRootId} 0 R`;
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R${outlinesRef} >>`;

  // Assemble PDF binary using byte-accurate Buffer offsets
  const chunks: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')];
  let byteLen = chunks[0]!.byteLength;
  const offsets: number[] = [0];

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteLen);
    const objBuf = Buffer.from(`${i + 1} 0 obj\n${objects[i]!}\nendobj\n`, 'latin1');
    chunks.push(objBuf);
    byteLen += objBuf.byteLength;
  }

  const xrefOffset = byteLen;
  const xrefLines = [
    `xref`,
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n `),
    'trailer',
    `<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>`,
    'startxref',
    String(xrefOffset),
    '%%EOF\n',
  ];
  chunks.push(Buffer.from(xrefLines.join('\n'), 'latin1'));
  return Buffer.concat(chunks);
}

// ----------------------------------------- Tier 1: Short (15p Academic Paper)

function buildShortPaper(): { pdf: Buffer; doc: EvalDocumentSpec; questions: EvalQuestion[] } {
  const docId = 'synth-short-heliosnet-15p';
  const title = 'HeliosNet: Dual-Frequency Spectral Attention for Long-Range Vision';
  const bookmarks: PdfBookmarkSpec[] = [
    { title: '1 Introduction', pageIndex: 0 },
    { title: '2 Related Work', pageIndex: 2 },
    { title: '3 Method: Dual-Frequency Spectral Attention', pageIndex: 4 },
    { title: '4 Experimental Setup and Main Results', pageIndex: 8 },
    { title: '5 Ablation Study', pageIndex: 11 },
    { title: '6 Limitations and Conclusion', pageIndex: 13 },
  ];

  const sectionAt = (p: number) => {
    let cur = bookmarks[0]!.title;
    for (const b of bookmarks) if (b.pageIndex <= p) cur = b.title;
    return cur;
  };

  const pages: PdfPageSpec[] = Array.from({ length: 15 }, (_, p) => ({
    header: 'HeliosNet (ICLR 2026 Preprint)',
    title: sectionAt(p),
    paragraphs: [
      `This page (${p + 1}) belongs to section ${sectionAt(p)} of HeliosNet, analyzing frequency-domain feature modulation for dense visual prediction tasks.`,
      `Standard vision transformers incur quadratic complexity with respect to spatial resolution, whereas hybrid spectral mixers balance global receptive fields and local inductive biases.`,
      `All intermediate feature maps maintain layer normalization stability across multi-scale encoder stages during training and evaluation.`,
    ],
  }));

  // Plant precise ground-truth facts
  pages[0]!.paragraphs.push(
    'Abstract: HeliosNet introduces Dual-Frequency Spectral Attention (DFSA) to resolve the quadratic attention bottleneck on 4K inputs, reducing FLOPs by 41.6% compared to Swin-L while gaining +1.4 mIoU on ADE20K.',
  );
  pages[4]!.paragraphs.push(
    'Figure 1 illustrates the HeliosNet backbone topology with four hierarchical stages and a residual shortcut connection that preserves high-frequency edge detail and avoids the degradation problem.',
  );
  pages[5]!.paragraphs.push(
    'Equation (3) defines the spectral scaling factor gamma_s = 1 / sqrt(d_f) with learnable Butterworth cutoff radius r_c = 0.28 in normalized Fourier coordinates. Table 1 summarizes the stage channel widths [64, 128, 320, 512].',
  );
  pages[6]!.paragraphs.push(
    'To preserve spatial geometry under FFT mixing, we inject 2D Sinusoidal Positional Encoding prior to each DFSA block and clamp phase drift within [-pi/4, +pi/4].',
  );
  pages[8]!.paragraphs.push(
    'Implementation details: Models are trained for 300 epochs on 8x H100 GPUs using AdamW with peak learning rate 1.2e-3, weight decay 0.05, cosine decay schedule, and batch size 1024.',
  );
  pages[9]!.paragraphs.push(
    'Table 2 reports ImageNet-1K top-1 classification accuracy: HeliosNet-B achieves 85.7% top-1 with 48.2M parameters and 9.4 GFLOPs, outperforming ConvNeXt-B (83.8%) and Swin-B (83.5%).',
  );
  pages[10]!.paragraphs.push(
    'Figure 3 compares latency versus accuracy on RTX 4090 at 1024x1024 resolution: HeliosNet-B runs at 11.8 ms per frame (84.7 FPS) with FP16 TensorRT acceleration.',
  );
  pages[11]!.paragraphs.push(
    'Table 3 presents the Ablation Study on ADE20K: removing the low-frequency radial gate drops mIoU from 54.2 to 51.9 (-2.3), while removing the residual shortcut connection causes a 3.1 mIoU drop.',
  );
  pages[13]!.paragraphs.push(
    'Limitations: Complex-valued FFT kernels exhibit higher memory bandwidth pressure on legacy mobile NPUs lacking native radix-4 butterfly instructions, leaving INT4 quantization for future work.',
  );

  const questions: EvalQuestion[] = [
    {
      id: 'short-01',
      docId,
      tier: 'short',
      category: 'exact_symbol',
      question: 'What top-1 ImageNet-1K accuracy and parameter count are reported for HeliosNet-B in Table 2?',
      goldPages: [10],
      goldAnswer: '85.7% top-1, 48.2M parameters',
    },
    {
      id: 'short-02',
      docId,
      tier: 'short',
      category: 'exact_symbol',
      question: 'What frame latency does Figure 3 report for HeliosNet-B at 1024x1024 on RTX 4090?',
      goldPages: [11],
      goldAnswer: '11.8 ms (84.7 FPS)',
    },
    {
      id: 'short-03',
      docId,
      tier: 'short',
      category: 'exact_symbol',
      question: 'What are the four stage channel widths listed in Table 1?',
      goldPages: [6],
      goldAnswer: '[64, 128, 320, 512]',
    },
    {
      id: 'short-04',
      docId,
      tier: 'short',
      category: 'conceptual',
      question: 'What optimizer, peak learning rate, and GPU hardware were used during training?',
      goldPages: [9],
      goldAnswer: 'AdamW, 1.2e-3, 8x H100 GPUs, 300 epochs',
    },
    {
      id: 'short-05',
      docId,
      tier: 'short',
      category: 'conceptual',
      question: 'Why does HeliosNet have deployment limitations on legacy mobile NPUs?',
      goldPages: [14],
      goldAnswer: 'Complex-valued FFT kernels lack native radix-4 butterfly instructions and have higher memory bandwidth pressure.',
    },
    {
      id: 'short-06',
      docId,
      tier: 'short',
      category: 'cross_lingual',
      question: 'HeliosNet 如何在 FFT 混合前注入位置编码来保持空间几何信息？',
      goldPages: [7],
      goldAnswer: '2D Sinusoidal Positional Encoding prior to each DFSA block',
    },
    {
      id: 'short-07',
      docId,
      tier: 'short',
      category: 'cross_lingual',
      question: '消融实验中去掉残差连接会导致 ADE20K 指标下降多少？',
      goldPages: [12],
      goldAnswer: '3.1 mIoU drop',
    },
    {
      id: 'short-08',
      docId,
      tier: 'short',
      category: 'multi_hop',
      question: 'Compare the Butterworth cutoff radius in Equation (3) with the mIoU drop in Table 3 when removing the low-frequency radial gate.',
      goldPages: [6, 12],
      goldAnswer: 'r_c = 0.28 (p.6) and -2.3 mIoU drop from 54.2 to 51.9 (p.12)',
    },
    {
      id: 'short-09',
      docId,
      tier: 'short',
      category: 'multi_hop',
      question: 'What FLOPs reduction does DFSA claim in the Abstract, and what exact GFLOPs does HeliosNet-B use in Table 2?',
      goldPages: [1, 10],
      goldAnswer: '41.6% reduction (p.1), 9.4 GFLOPs (p.10)',
    },
    {
      id: 'short-10',
      docId,
      tier: 'short',
      category: 'unanswerable',
      question: 'What zero-shot accuracy does Table 9 report for HeliosNet-XL on the CIFAR-1000 benchmark?',
      goldPages: [],
      unanswerable: true,
    },
    {
      id: 'short-11',
      docId,
      tier: 'short',
      category: 'unanswerable',
      question: 'What is the value of register HELIOS_IRQ_CR9 in the training kernel?',
      goldPages: [],
      unanswerable: true,
    },
  ];

  return {
    pdf: buildRealPdfWithOutlines(title, pages, bookmarks),
    doc: {
      docId,
      title,
      pdfPath: 'synthetic/heliosnet-15p.pdf',
      tier: 'short',
      domain: 'academic',
      expectedPages: 15,
    },
    questions,
  };
}

// ------------------------------------ Tier 2: Medium (120p Systems Manual)

function buildMediumSystemsManual(): { pdf: Buffer; doc: EvalDocumentSpec; questions: EvalQuestion[] } {
  const docId = 'synth-medium-auroradb-120p';
  const title = 'AuroraDB 16 Distributed Storage and Query Internals Manual';
  const chapters = [
    { name: 'Chapter 1 Architecture Overview', key: 'ARCH' },
    { name: 'Chapter 2 Storage Engine and Page Layout', key: 'STORAGE' },
    { name: 'Chapter 3 Write-Ahead Logging (WAL) and Crash Recovery', key: 'WAL' },
    { name: 'Chapter 4 MVCC and Transaction Isolation', key: 'MVCC' },
    { name: 'Chapter 5 B-Tree and GIN Indexing', key: 'INDEX' },
    { name: 'Chapter 6 Cost-Based Query Planner', key: 'PLANNER' },
    { name: 'Chapter 7 Connection Pooling and Memory Buffers', key: 'POOL' },
    { name: 'Chapter 8 Raft Consensus and Streaming Replication', key: 'RAFT' },
    { name: 'Chapter 9 Autovacuum and LSM Compaction', key: 'VACUUM' },
    { name: 'Chapter 10 Security, RBAC, and TLS 1.3', key: 'TLS' },
    { name: 'Chapter 11 Runtime Configuration Reference', key: 'CONFIG' },
    { name: 'Chapter 12 Diagnostics and Error Codes', key: 'ERR' },
  ];

  const bookmarks: PdfBookmarkSpec[] = chapters.map((ch, idx) => ({
    title: ch.name,
    pageIndex: idx * 10,
  }));

  const pages: PdfPageSpec[] = [];
  for (let c = 0; c < chapters.length; c++) {
    const ch = chapters[c]!;
    for (let offset = 0; offset < 10; offset++) {
      const pageNum = c * 10 + offset + 1;
      pages.push({
        header: 'AuroraDB 16 Internals Manual',
        title: `${ch.name} - Section ${c + 1}.${offset + 1}`,
        paragraphs: [
          `Module ${ch.key} operational guideline (page ${pageNum}): AuroraDB coordinates worker threads using bounded queues, default timeout parameters, buffer pool watermarks, and structured telemetry counters.`,
          `Each subsystem exposes a local timeout setting (timeout_ms) and retry budget configured through aurora.conf; consult the exact subsystem section to avoid mixing parameters across modules.`,
          `Internal checksums verify 8 KiB slotted pages on every disk read and replication sync event.`,
        ],
      });
    }
  }

  // Buried ground-truth needles + cross-chapter same-name timeout/buffer traps
  pages[14]!.paragraphs.push(
    'STORAGE Slotted Page Format: Every heap page is 8192 bytes with a 24-byte PageHeaderData struct containing pd_lsn (8 bytes), pd_checksum (2 bytes), and pd_lower/pd_upper offsets. Table 12 details tuple header alignment.',
  );
  pages[23]!.paragraphs.push(
    'WAL Crash Recovery: Write-Ahead Logging enforces redo-before-data durability. Parameter WAL_SYNC_METHOD defaults to fdatasync, checkpoint_completion_target is 0.9, and local WAL timeout_ms is 4500 ms.',
  );
  pages[27]!.paragraphs.push(
    'WAL Segment Recycling: Each WAL segment file is fixed at 16 MiB (0x01000000 bytes). Setting wal_compression = zstd reduces archival IO bandwidth by 58% under OLTP write bursts.',
  );
  pages[34]!.paragraphs.push(
    'MVCC Serializable Snapshot Isolation (SSI): AuroraDB tracks SIREAD predicate locks in a hash table capped by max_pred_locks_per_transaction = 64. MVCC local deadlock_timeout is 1000 ms (timeout_ms = 1000).',
  );
  pages[46]!.paragraphs.push(
    'GIN Inverted Index Pending List: Fast-update insertions buffer keys up to gin_pending_list_limit = 4096 KiB before merging into the main posting tree.',
  );
  pages[62]!.paragraphs.push(
    'Connection Pooling and Memory Buffers: Parameter shared_buffers should be set to 25% of host RAM (default 128 MiB), max_connections defaults to 200, and POOL idle_in_transaction_session_timeout is 30000 ms (timeout_ms = 30000).',
  );
  pages[75]!.paragraphs.push(
    'Raft Quorum Election: Raft heartbeat_interval_ms is 150 ms and election timeout_ms is randomized in [600, 1200] ms. Split-brain fencing requires strict majority floor(N/2) + 1 votes.',
  );
  pages[83]!.paragraphs.push(
    'Autovacuum Freeze Threshold: To prevent 32-bit transaction ID (XID) wraparound, autovacuum_freeze_max_age defaults to 200000000 transactions and triggers aggressive anti-wraparound scans.',
  );
  pages[96]!.paragraphs.push(
    'TLS 1.3 Cipher Enforcement: AuroraDB requires TLS_AES_256_GCM_SHA384 or TLS_CHACHA20_POLY1305_SHA256 for client mTLS connections; TLS 1.1 and earlier are unconditionally rejected.',
  );
  pages[114]!.paragraphs.push(
    'Error Code ERR_40P01 indicates a distributed serialization failure (deadlock detected); clients must roll back and retry with exponential backoff starting at 25 ms. Error code ERR_53300 means too_many_connections.',
  );

  const questions: EvalQuestion[] = [
    {
      id: 'med-01',
      docId,
      tier: 'medium',
      category: 'exact_symbol',
      question: 'What does error code ERR_40P01 indicate and what initial retry backoff is recommended?',
      goldPages: [115],
      goldAnswer: 'Distributed serialization failure (deadlock detected), 25 ms exponential backoff',
    },
    {
      id: 'med-02',
      docId,
      tier: 'medium',
      category: 'exact_symbol',
      question: 'What is the default value of WAL_SYNC_METHOD in AuroraDB?',
      goldPages: [24],
      goldAnswer: 'fdatasync',
    },
    {
      id: 'med-03',
      docId,
      tier: 'medium',
      category: 'exact_symbol',
      question: 'Which page contains Table 12 and the 24-byte PageHeaderData struct layout?',
      goldPages: [15],
      goldAnswer: 'Page 15 (8192 bytes, pd_lsn, pd_checksum)',
    },
    {
      id: 'med-04',
      docId,
      tier: 'medium',
      category: 'exact_symbol',
      question: 'What is the fixed byte size (0x01000000) of a WAL segment file?',
      goldPages: [28],
      goldAnswer: '16 MiB (0x01000000 bytes)',
    },
    {
      id: 'med-05',
      docId,
      tier: 'medium',
      category: 'cross_chapter',
      question: 'In the Raft Consensus chapter, what is the randomized election timeout_ms range?',
      goldPages: [76],
      goldAnswer: '[600, 1200] ms',
    },
    {
      id: 'med-06',
      docId,
      tier: 'medium',
      category: 'cross_chapter',
      question: 'In the Connection Pooling chapter, what is the idle_in_transaction_session_timeout value (timeout_ms)?',
      goldPages: [63],
      goldAnswer: '30000 ms',
    },
    {
      id: 'med-07',
      docId,
      tier: 'medium',
      category: 'cross_chapter',
      question: 'In the WAL Crash Recovery chapter, what is the local WAL timeout_ms setting?',
      goldPages: [24],
      goldAnswer: '4500 ms',
    },
    {
      id: 'med-08',
      docId,
      tier: 'medium',
      category: 'conceptual',
      question: 'How does Autovacuum prevent 32-bit transaction ID wraparound and what is the default threshold?',
      goldPages: [84],
      goldAnswer: 'autovacuum_freeze_max_age = 200000000 triggers aggressive anti-wraparound scans',
    },
    {
      id: 'med-09',
      docId,
      tier: 'medium',
      category: 'conceptual',
      question: 'Which TLS 1.3 cipher suites are permitted for client mTLS authentication?',
      goldPages: [97],
      goldAnswer: 'TLS_AES_256_GCM_SHA384 or TLS_CHACHA20_POLY1305_SHA256',
    },
    {
      id: 'med-10',
      docId,
      tier: 'medium',
      category: 'conceptual',
      question: 'What is the default size of gin_pending_list_limit before keys merge into the main posting tree?',
      goldPages: [47],
      goldAnswer: '4096 KiB',
    },
    {
      id: 'med-11',
      docId,
      tier: 'medium',
      category: 'cross_lingual',
      question: 'AuroraDB 的预写日志默认同步方式和检查点目标参数是什么？',
      goldPages: [24],
      goldAnswer: 'WAL_SYNC_METHOD = fdatasync, checkpoint_completion_target = 0.9',
    },
    {
      id: 'med-12',
      docId,
      tier: 'medium',
      category: 'cross_lingual',
      question: '连接池章节推荐的共享缓冲区比例和默认最大连接数是多少？',
      goldPages: [63],
      goldAnswer: 'shared_buffers = 25% RAM (default 128 MiB), max_connections = 200',
    },
    {
      id: 'med-13',
      docId,
      tier: 'medium',
      category: 'cross_lingual',
      question: '多版本并发控制下锁超时默认是多少毫秒？',
      goldPages: [35],
      goldAnswer: 'deadlock_timeout = 1000 ms',
    },
    {
      id: 'med-14',
      docId,
      tier: 'medium',
      category: 'multi_hop',
      question: 'What is the default max_connections limit in Connection Pooling, and which error code is raised when that limit is exceeded?',
      goldPages: [63, 115],
      goldAnswer: 'max_connections = 200 (p.63), ERR_53300 too_many_connections (p.115)',
    },
    {
      id: 'med-15',
      docId,
      tier: 'medium',
      category: 'multi_hop',
      question: 'Connect MVCC deadlock_timeout with the error code and client backoff strategy for ERR_40P01.',
      goldPages: [35, 115],
      goldAnswer: 'deadlock_timeout = 1000 ms (p.35); ERR_40P01 retry starting at 25 ms (p.115)',
    },
    {
      id: 'med-16',
      docId,
      tier: 'medium',
      category: 'unanswerable',
      question: 'What is the meaning of AuroraDB error code ERR_99Z99 for quantum index rebalancing?',
      goldPages: [],
      unanswerable: true,
    },
    {
      id: 'med-17',
      docId,
      tier: 'medium',
      category: 'unanswerable',
      question: 'What is the default value of parameter GPU_SHADER_CACHE_CR9 in aurora.conf?',
      goldPages: [],
      unanswerable: true,
    },
  ];

  return {
    pdf: buildRealPdfWithOutlines(title, pages, bookmarks),
    doc: {
      docId,
      title,
      pdfPath: 'synthetic/auroradb-120p.pdf',
      tier: 'medium',
      domain: 'systems',
      expectedPages: 120,
    },
    questions,
  };
}

// ------------------------------- Tier 3: Ultra-Long (1,500p MCU Datasheet)

function buildUltraLongMcuManual(): { pdf: Buffer; doc: EvalDocumentSpec; questions: EvalQuestion[] } {
  const docId = 'synth-ultralong-bp32h9-1500p';
  const title = 'BP32H9xx 32-bit High-Performance Microcontroller Reference Manual (RM0999)';

  const peripherals = [
    { id: 'MEM', title: '1 Memory and Bus Architecture', base: '0x00000000', resetCr1: '0x00000001' },
    { id: 'FLASH', title: '2 Embedded Flash Memory Interface (FLASH)', base: '0x40023C00', resetCr1: '0x80000000' },
    { id: 'PWR', title: '3 Power Controller (PWR)', base: '0x40007000', resetCr1: '0x00004000' },
    { id: 'RCC', title: '4 Reset and Clock Control (RCC)', base: '0x40023800', resetCr1: '0x00000083' },
    { id: 'GPIO', title: '5 General-Purpose I/Os (GPIO)', base: '0x40020000', resetCr1: '0xA8000000' },
    { id: 'SYSCFG', title: '6 System Configuration Controller (SYSCFG)', base: '0x40013800', resetCr1: '0x00000000' },
    { id: 'DMA1', title: '7 Direct Memory Access Controller 1 (DMA1)', base: '0x40026000', resetCr1: '0x00000000' },
    { id: 'DMA2', title: '8 Direct Memory Access Controller 2 (DMA2)', base: '0x40026400', resetCr1: '0x00000000' },
    { id: 'NVIC', title: '9 Nested Vectored Interrupt Controller (NVIC)', base: '0xE000E100', resetCr1: '0x00000000' },
    { id: 'ADC1', title: '10 Analog-to-Digital Converter 1 (ADC1)', base: '0x40012000', resetCr1: '0x00000000' },
    { id: 'ADC2', title: '11 Analog-to-Digital Converter 2 (ADC2)', base: '0x40012100', resetCr1: '0x00000004' },
    { id: 'DAC', title: '12 Digital-to-Analog Converter (DAC)', base: '0x40007400', resetCr1: '0x00000000' },
    { id: 'TIM1', title: '13 Advanced-Control Timer 1 (TIM1)', base: '0x40010000', resetCr1: '0x00000000' },
    { id: 'TIM2', title: '14 General-Purpose Timer 2 (TIM2)', base: '0x40000000', resetCr1: '0x00000000' },
    { id: 'TIM3', title: '15 General-Purpose Timer 3 (TIM3)', base: '0x40000400', resetCr1: '0x00000000' },
    { id: 'IWDG', title: '16 Independent Watchdog (IWDG)', base: '0x40003000', resetCr1: '0x00000FFF' },
    { id: 'RTC', title: '17 Real-Time Clock (RTC)', base: '0x40002800', resetCr1: '0x00000007' },
    { id: 'I2C1', title: '18 Inter-Integrated Circuit 1 (I2C1)', base: '0x40005400', resetCr1: '0x00000000' },
    { id: 'I2C2', title: '19 Inter-Integrated Circuit 2 (I2C2)', base: '0x40005800', resetCr1: '0x00000000' },
    { id: 'I2C3', title: '20 Inter-Integrated Circuit 3 (I2C3)', base: '0x40005C00', resetCr1: '0x00000018' },
    { id: 'USART1', title: '21 Universal Synchronous Receiver Transmitter 1 (USART1)', base: '0x40011000', resetCr1: '0x00000000' },
    { id: 'USART2', title: '22 Universal Synchronous Receiver Transmitter 2 (USART2)', base: '0x40004400', resetCr1: '0x00000000' },
    { id: 'SPI1', title: '23 Serial Peripheral Interface 1 (SPI1)', base: '0x40013000', resetCr1: '0x00000000' },
    { id: 'SPI2', title: '24 Serial Peripheral Interface 2 (SPI2)', base: '0x40003800', resetCr1: '0x00000002' },
    { id: 'SPI3', title: '25 Serial Peripheral Interface 3 (SPI3)', base: '0x40003C00', resetCr1: '0x00000000' },
    { id: 'CAN1', title: '26 Controller Area Network 1 (CAN1)', base: '0x40006400', resetCr1: '0x00010002' },
    { id: 'SDIO', title: '27 Secure Digital Input/Output Interface (SDIO)', base: '0x40012C00', resetCr1: '0x00000000' },
    { id: 'ETH', title: '28 Ethernet MAC Controller (ETH)', base: '0x40028000', resetCr1: '0x00008000' },
    { id: 'USB_OTG', title: '29 USB On-The-Go High-Speed Controller (USB_OTG)', base: '0x40040000', resetCr1: '0x00000000' },
    { id: 'DBG', title: '30 Debug Support and Trace Macrocell (DBG)', base: '0xE0042000', resetCr1: '0x00000000' },
  ];

  // 30 chapters * 50 pages = 1,500 pages!
  const PAGES_PER_CH = 50;
  const bookmarks: PdfBookmarkSpec[] = peripherals.map((p, idx) => ({
    title: p.title,
    pageIndex: idx * PAGES_PER_CH,
  }));

  const pages: PdfPageSpec[] = [];
  for (let c = 0; c < peripherals.length; c++) {
    const periph = peripherals[c]!;
    for (let off = 0; off < PAGES_PER_CH; off++) {
      const pageNum = c * PAGES_PER_CH + off + 1;
      const isRegSummary = off === 18;
      const paragraphs = [
        `Chapter ${periph.title} (page ${pageNum}): Peripheral ${periph.id} operates on the BP32H9 bus matrix with base address ${periph.base}.`,
        `Generic peripheral control registers CR1 (offset 0x00), CR2 (offset 0x04), SR (offset 0x08), and DR (offset 0x0C) govern mode selection, interrupt flags, and DMA requests.`,
        `Software must enable the peripheral bus clock before modifying CR1 or SR bitfields; reserved bits must be kept at reset value.`,
      ];
      if (isRegSummary) {
        paragraphs.push(
          `Register ${periph.id}_CR1 (Address offset: 0x00, Base: ${periph.base}, Reset value: ${periph.resetCr1}): Control Register 1 for peripheral ${periph.id}. Bit 0 enables the module; Bits [31:16] are Reserved.`,
        );
      }
      pages.push({
        header: 'RM0999 BP32H9xx Reference Manual',
        title: `${periph.title} - Section ${c + 1}.${off + 1}`,
        paragraphs,
      });
    }
  }

  // Plant high-precision domain needles across the 1,500-page manual!
  // Page 119 (PWR chapter: pages 101..150, index 118)
  pages[118]!.paragraphs.push(
    'PWR Low-Power STOP2 Mode (PWR_CR1 offset 0x00, PWR_CSR2 offset 0x14): Typical wakeup latency from STOP2 mode to 480 MHz HCLK using HSI64 oscillator is 14.5 us (max 21.0 us at 125 C). Table 28 lists STOP2 current consumption (42 uA).',
  );
  // Page 167 (RCC chapter: pages 151..200, index 166)
  pages[166]!.paragraphs.push(
    'RCC_APB1ENR1 (Address offset: 0x58, Base: 0x40023800, Reset value: 0x00000000): Bit 14 SPI2EN enables the APB1 peripheral clock (max f_PCLK1 = 120 MHz) for SPI2. Bit 23 I2C3EN enables I2C3 clock.',
  );
  // Page 178 (RCC chapter: index 177)
  pages[177]!.paragraphs.push(
    'PLL1 Clock Tree VCO Constraints: Input reference frequency f_REF1 must lie within 2 MHz to 16 MHz, and wide-range VCO output frequency f_VCO1 must stay between 192 MHz and 836 MHz (Figure 18 Clock Tree).',
  );
  // Page 382 (DMA2 chapter: pages 351..400, index 381)
  pages[381]!.paragraphs.push(
    'DMA2_S5CR (Address offset: 0x88, Base: 0x40026400, Reset value: 0x00000000): Stream 5 Configuration Register. Bits [24:23] MBURST select memory burst transfer (00: single, 01: INCR4, 10: INCR8, 11: INCR16). Direct mode must be disabled (DMDIS=1 in DMA2_S5FCR) when MBURST != 00.',
  );
  // Page 977 (I2C3 chapter: pages 951..1000, index 976)
  pages[976]!.paragraphs.push(
    'I2C3 Digital Noise Filter in CR1: In I2C3_CR1 (Reset value: 0x00000018), Bits [11:8] DNF[3:0] configure a digital noise filter suppressing spikes up to DNF * t_I2CCLK; Fast-mode Plus (1 MHz) requires SYSCFG_PMCR bit 18 set.',
  );
  // Page 1179 (SPI2 chapter: pages 1151..1200, index 1178)
  pages[1178]!.paragraphs.push(
    'SPI2 Baud Rate Prescaler in CR1: In SPI2_CR1 (Base: 0x40003800, Reset value: 0x00000002), Bits [5:3] BR[2:0] select the serial clock baud rate prescaler from f_PCLK1/2 (000) to f_PCLK1/256 (111). Table 142 specifies max SPI2 SCK frequency as 60 MHz in master mode.',
  );
  // Page 1277 (CAN1 chapter: pages 1251..1300, index 1276)
  pages[1276]!.paragraphs.push(
    'CAN1_BTR (Address offset: 0x1C, Base: 0x40006400, Reset value: 0x01230000): Bit Timing Register. Bits [9:0] BRP[9:0] define time quantum t_q = (BRP + 1) * t_PCLK. Bit 30 LBKM enables silent loopback self-test mode.',
  );
  // Page 1388 (ETH chapter: pages 1351..1400, index 1387)
  pages[1387]!.paragraphs.push(
    'ETH_DMABMR (Address offset: 0x1000, Base: 0x40028000, Reset value: 0x00020101): Ethernet DMA Bus Mode Register. Setting Bit 0 SR triggers a full MAC+DMA software reset; software must poll SR until hardware clears it to 0 before accessing descriptors.',
  );
  // Page 1474 (DBG chapter: pages 1451..1500, index 1473)
  pages[1473]!.paragraphs.push(
    'DBGMCU_IDCODE (Address offset: 0x00, Base: 0xE0042000): Bits [11:0] DEV_ID return 0x483 for BP32H9xx silicon; Bits [31:16] REV_ID return 0x1003 for revision Z silicon. Figure 88 depicts the SWD/JTAG debug port.',
  );

  const questions: EvalQuestion[] = [
    {
      id: 'ultra-01',
      docId,
      tier: 'ultra-long',
      category: 'exact_symbol',
      question: 'What is the address offset, base address, and MBURST bitfield encoding of DMA2_S5CR?',
      goldPages: [382],
      goldAnswer: 'Offset 0x88, Base 0x40026400, Bits [24:23] MBURST (00 single, 01 INCR4, 10 INCR8, 11 INCR16)',
    },
    {
      id: 'ultra-02',
      docId,
      tier: 'ultra-long',
      category: 'exact_symbol',
      question: 'What reset value and Bit 0 reset behavior are specified for ETH_DMABMR?',
      goldPages: [1388],
      goldAnswer: 'Reset 0x00020101; Bit 0 SR triggers MAC+DMA reset and clears to 0 on completion',
    },
    {
      id: 'ultra-03',
      docId,
      tier: 'ultra-long',
      category: 'exact_symbol',
      question: 'What DEV_ID and REV_ID values does DBGMCU_IDCODE return for revision Z silicon?',
      goldPages: [1474],
      goldAnswer: 'DEV_ID = 0x483, REV_ID = 0x1003',
    },
    {
      id: 'ultra-04',
      docId,
      tier: 'ultra-long',
      category: 'exact_symbol',
      question: 'What maximum SPI2 master SCK frequency is specified in Table 142?',
      goldPages: [1179],
      goldAnswer: '60 MHz',
    },
    {
      id: 'ultra-05',
      docId,
      tier: 'ultra-long',
      category: 'exact_symbol',
      question: 'What is the reset value and loopback test bit of register CAN1_BTR?',
      goldPages: [1277],
      goldAnswer: 'Reset 0x01230000, Bit 30 LBKM',
    },
    {
      id: 'ultra-06',
      docId,
      tier: 'ultra-long',
      category: 'exact_symbol',
      question: 'Which bit in RCC_APB1ENR1 enables the peripheral clock for SPI2?',
      goldPages: [167],
      goldAnswer: 'Bit 14 SPI2EN',
    },
    {
      id: 'ultra-07',
      docId,
      tier: 'ultra-long',
      category: 'cross_chapter',
      question: 'In the SPI2 chapter, what does bitfield BR[2:0] in CR1 control and what is SPI2 CR1 reset value?',
      goldPages: [1179, 1169],
      goldAnswer: 'Baud rate prescaler f_PCLK1/2..f_PCLK1/256, reset value 0x00000002',
    },
    {
      id: 'ultra-08',
      docId,
      tier: 'ultra-long',
      category: 'cross_chapter',
      question: 'In the I2C3 chapter, what does bitfield DNF[3:0] in CR1 configure and what is its reset value?',
      goldPages: [977],
      goldAnswer: 'Digital noise filter up to DNF * t_I2CCLK, reset value 0x00000018',
    },
    {
      id: 'ultra-09',
      docId,
      tier: 'ultra-long',
      category: 'cross_chapter',
      question: 'In the CAN1 chapter, what is the base address and reset value of CR1?',
      goldPages: [1269],
      goldAnswer: 'Base 0x40006400, Reset 0x00010002',
    },
    {
      id: 'ultra-10',
      docId,
      tier: 'ultra-long',
      category: 'cross_chapter',
      question: 'In the ETH chapter, what is the base address and reset value of CR1?',
      goldPages: [1369],
      goldAnswer: 'Base 0x40028000, Reset 0x00008000',
    },
    {
      id: 'ultra-11',
      docId,
      tier: 'ultra-long',
      category: 'conceptual',
      question: 'What is the typical and maximum wakeup latency from low-power STOP2 mode using HSI64?',
      goldPages: [119],
      goldAnswer: '14.5 us typical, 21.0 us max at 125 C',
    },
    {
      id: 'ultra-12',
      docId,
      tier: 'ultra-long',
      category: 'conceptual',
      question: 'What are the valid PLL1 reference input and wide-range VCO frequency bounds in Figure 18?',
      goldPages: [178],
      goldAnswer: 'f_REF1: 2–16 MHz, f_VCO1: 192–836 MHz',
    },
    {
      id: 'ultra-13',
      docId,
      tier: 'ultra-long',
      category: 'cross_lingual',
      question: 'BP32H9 在低功耗停机模式 STOP2 下的唤醒延迟是多少？',
      goldPages: [119],
      goldAnswer: '14.5 us typical, 21.0 us max',
    },
    {
      id: 'ultra-14',
      docId,
      tier: 'ultra-long',
      category: 'cross_lingual',
      question: 'SPI2 波特率分频系数 BR[2:0] 在哪个寄存器里，主模式最高时钟频率是多少？',
      goldPages: [1179],
      goldAnswer: 'SPI2_CR1 Bits [5:3], max 60 MHz',
    },
    {
      id: 'ultra-15',
      docId,
      tier: 'ultra-long',
      category: 'cross_lingual',
      question: '时钟树中 PLL1 的 VCO 输出频率范围限制是多少？',
      goldPages: [178],
      goldAnswer: '192 MHz to 836 MHz',
    },
    {
      id: 'ultra-16',
      docId,
      tier: 'ultra-long',
      category: 'multi_hop',
      question: 'Combine RCC_APB1ENR1 max f_PCLK1 with SPI2_CR1 BR[2:0] minimum prescaler to verify Table 142 max SPI2 SCK frequency.',
      goldPages: [167, 1179],
      goldAnswer: 'f_PCLK1 max = 120 MHz (p.167), min prescaler /2 -> 60 MHz matches Table 142 (p.1179)',
    },
    {
      id: 'ultra-17',
      docId,
      tier: 'ultra-long',
      category: 'multi_hop',
      question: 'Which RCC_APB1ENR1 bit enables I2C3, and which SYSCFG_PMCR bit is needed for I2C3 Fast-mode Plus?',
      goldPages: [167, 977],
      goldAnswer: 'Bit 23 I2C3EN (p.167), SYSCFG_PMCR bit 18 (p.977)',
    },
    {
      id: 'ultra-18',
      docId,
      tier: 'ultra-long',
      category: 'unanswerable',
      question: 'What is the reset value and base address of register SPI7_CR1 (0x40099900)?',
      goldPages: [],
      unanswerable: true,
    },
    {
      id: 'ultra-19',
      docId,
      tier: 'ultra-long',
      category: 'unanswerable',
      question: 'What bitfield in USB4_PHYCR configures PCIe Gen5 lane equalization?',
      goldPages: [],
      unanswerable: true,
    },
    {
      id: 'ultra-20',
      docId,
      tier: 'ultra-long',
      category: 'unanswerable',
      question: 'What value does Table 999 report for cryogenic 4K superconducting SRAM retention?',
      goldPages: [],
      unanswerable: true,
    },
  ];

  return {
    pdf: buildRealPdfWithOutlines(title, pages, bookmarks),
    doc: {
      docId,
      title,
      pdfPath: 'synthetic/bp32h9-1500p.pdf',
      tier: 'ultra-long',
      domain: 'hardware',
      expectedPages: 1500,
    },
    questions,
  };
}

/** Generates all 3 real-PDF stress documents + unified `dataset.json` into `outDir`. */
export function ensureSyntheticThreeTierSuite(outDir: string): { datasetPath: string; dataset: EvalDataset } {
  const absOut = resolve(outDir);
  const pdfDir = join(absOut, 'synthetic');
  mkdirSync(pdfDir, { recursive: true });

  const short = buildShortPaper();
  const medium = buildMediumSystemsManual();
  const ultra = buildUltraLongMcuManual();

  writeFileSync(join(absOut, short.doc.pdfPath), short.pdf);
  writeFileSync(join(absOut, medium.doc.pdfPath), medium.pdf);
  writeFileSync(join(absOut, ultra.doc.pdfPath), ultra.pdf);

  const dataset: EvalDataset = {
    name: 'BabelPaper 3-Tier PDF Retrieval Suite (15p / 120p / 1,500p)',
    source: 'synthetic-3tier',
    description:
      'Real PDF 1.7 documents with native /Outlines bookmarks spanning Short (15p academic paper), Medium (120p database manual), and Ultra-Long (1,500p MCU datasheet with 30 same-name CR1/SR peripheral chapters).',
    documents: [short.doc, medium.doc, ultra.doc],
    questions: [...short.questions, ...medium.questions, ...ultra.questions],
  };

  const datasetPath = join(absOut, 'synthetic-3tier.json');
  mkdirSync(dirname(datasetPath), { recursive: true });
  writeFileSync(datasetPath, JSON.stringify(dataset, null, 2), 'utf8');
  return { datasetPath, dataset };
}
