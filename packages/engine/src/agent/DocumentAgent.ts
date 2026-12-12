/**
 * DocumentAgent: an interactive, tool-equipped reading & translation agent
 * designed for both academic papers and ultra-long engineering/chip manuals.
 *
 * Uses bounded on-demand tools (TOC, full-book search, page-range reading,
 * high-resolution page/region vision inspection, targeted translation,
 * glossary updates, structured Artifacts, and reader navigation) so a 2,000-page
 * chip datasheet never overflows the model context window.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import type { Annotation, AnnotationColor, AnnotationKind } from '@babelpaper/core';
import type { ImageContent, Message, TextContent, Tool, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import {
  buildPresentationSpecFromWalkthrough,
  parsePresentationArtifact,
  parseWalkthroughArtifact,
  renderPresentationAndBuildPptx,
  serializePresentationArtifact,
  serializeWalkthroughArtifact,
} from '../export/pptxGenerator';
import type { DocumentHarness } from '../harness/DocumentHarness';
import type { DocumentSession } from '../harness/DocumentSession';
import { SearchIndex } from '../index/SearchIndex';
import type { ManagedLibrary } from '../library/ManagedLibrary';
import { pdfLoader as defaultPdfLoader, type DocumentLoader } from '../pdf/source';
import { FakeModelDriver } from '../providers/FakeModelDriver';
import type { ModelDriver } from '../providers/ModelDriver';
import { lookupPaper, searchLiterature } from '../search/literatureSearch';
import { runWebSearch } from '../search/webSearch';
import type { LiteratureSourceId, WebSearchProviderId } from '../search/types';
import { errorMessage, newId, nowIso } from '../util';
import type { AgentStore } from './AgentStore';
import {
  classifyAttachment,
  extractAttachmentText,
  extractPptxSlides,
  queryJsonPath,
  queryTabularAttachment,
  readTextLineRange,
  readZipEntries,
  searchTextLines,
} from './attachmentParser';
import {
  buildPinnedDocumentSkeleton,
  compactConversationHistory,
  computeAdaptiveBudgets,
  estimateChars,
  estimateMessageTokens,
  pruneStaleToolResults,
} from './contextManager';
import { ObservationStore } from './observationStore';
import {
  CALCULATE_EXPRESSION_TOOL,
  MULTI_AGENT_TOOLS,
  dispatchParallelSubagents,
  evaluateMathExpression,
  runAdversarialVerifier,
  type DispatchSubagentTaskInput,
  type SubagentRuntimeBridge,
} from './multiAgent';
import {
  normalizeNumericUnit,
  resolveTableCellBinding,
  type ResolvedTableCellBinding,
  type TableCellBindingInput,
} from './tableGrounding';
import { SkillRegistry } from './skillEngine';
import type {
  AgentArtifact,
  AgentArtifactKind,
  AgentAttachment,
  AgentContextStats,
  AgentEvent,
  AgentMessage,
  AgentRunRequest,
  AgentSubagentRun,
  AgentToolTrace,
  AgentUiAction,
  EvidenceMethod,
  FigureCropSpec,
  MemoryLayer,
  PageEvidenceRecord,
  PresentationSlide,
  PresentationSpec,
  PresentationTheme,
  SkillDefinition,
  SourceEvidenceMethod,
  SourceEvidenceRecord,
  WalkthroughSpec,
  WalkthroughStep,
} from './types';

export interface DocumentAgentOptions {
  /** Managed library for reading uploaded attachments and cross-referencing other managed PDFs. */
  library?: ManagedLibrary;
  /** Optional PDF loader override (defaults to built-in pdfLoader). */
  pdfLoader?: DocumentLoader;
  /** Optional faster/cheaper ModelDriver factory for parallel read-only specialist subagents. */
  workerDriver?: () => Promise<ModelDriver | null>;
}

const MAX_AGENT_TURNS = 12;
const MAX_READ_PAGES_PER_CALL = 5;
const MAX_TRANSLATE_PAGES_PER_CALL = 10;
const MAX_PAGE_TEXT_CHARS = 18_000;

const toolDef = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): Tool => ({
  name,
  description,
  parameters: { type: 'object', properties, required, additionalProperties: false } as Tool['parameters'],
});

const AGENT_TOOLS: Tool[] = [
  toolDef(
    'get_document_overview',
    'Get document metadata, total page count, FTS5 index coverage, table of contents (native PDF bookmarks or headings), glossary, existing artifacts, and translation progress. Always call this first on an unfamiliar or long document.',
    {
      tocLimit: { type: 'integer', minimum: 10, maximum: 250, description: 'Maximum TOC entries to return (default 120).' },
      tocFilter: { type: 'string', description: 'Optional keyword to filter TOC headings (e.g. "SPI", "Register", "Method").' },
    },
  ),
  toolDef(
    'search_document',
    'Precision full-book Hybrid RRF search (Dense Vector + Heading-Weighted FTS5 BM25 + Technical Symbol Index + L0 Outline/Heading) across the entire PDF (including 1000–5000 page manuals and SEC financial filings). Preserves technical identifiers (`SPI_CR1`, `0x40013000`, `28.5.1`), supports prefix wildcards (`SPI_*`), and chapter page-range scoping. Returns 1-based page numbers, section headings, and highlighted snippets.',
    {
      query: { type: 'string', description: 'Keyword, canonical statement/section name, line item, register name, hex address, phrase, or prefix wildcard (e.g. "SPI_*", "Property, plant and equipment").' },
      mode: {
        type: 'string',
        enum: ['auto', 'exact', 'symbol'],
        description: 'Search mode: "auto" (4-channel Hybrid RRF), "exact" (verbatim phrase), or "symbol" (exact register/hex/anchor index). Default "auto".',
      },
      startPage: { type: 'integer', minimum: 1, description: 'Optional 1-based start page to scope search to a single chapter/peripheral.' },
      endPage: { type: 'integer', minimum: 1, description: 'Optional 1-based end page (inclusive) to scope search.' },
      maxResults: { type: 'integer', minimum: 1, maximum: 40, description: 'Max matching pages to return (default 15).' },
      facets: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 4,
        description:
          'Optional 2–4 distinct evidence sub-requirements for coverage-aware Top-K selection (e.g. ["Net income", "Total assets 2021 2022"] or ["SPI2_CR1", "RCC_APB1ENR"]).',
      },
    },
    ['query'],
  ),
  toolDef(
    'lookup_symbol',
    'Instant technical symbol lookup in the per-document symbol index for hardware registers (e.g. SPI_CR1, RCC_AHB1ENR), prefix groups (SPI_*), hex base/offset addresses (0x40013000), and Figure/Table anchors. Use this before reading pages when looking up any register, macro, or memory-map address.',
    {
      symbol: { type: 'string', description: 'Exact symbol or prefix wildcard (e.g. "SPI_CR1", "DMA_*", "0x40013000", "Table 42").' },
      startPage: { type: 'integer', minimum: 1, description: 'Optional 1-based start page bound.' },
      endPage: { type: 'integer', minimum: 1, description: 'Optional 1-based end page bound.' },
      maxResults: { type: 'integer', minimum: 1, maximum: 50, description: 'Max symbol occurrences to return (default 25).' },
    },
    ['symbol'],
  ),
  toolDef(
    'read_pages',
    'Read verbatim source text and existing translations from a bounded range of 1-based pages (at most 5 pages per call). Triggers on-demand layout analysis when needed.',
    {
      startPage: { type: 'integer', minimum: 1, description: '1-based start page number.' },
      endPage: { type: 'integer', minimum: 1, description: '1-based end page number (inclusive, max startPage + 4).' },
      includeTranslations: { type: 'boolean', description: 'Include existing Chinese translations alongside source text (default true).' },
    },
    ['startPage'],
  ),
  toolDef(
    'inspect_page_image',
    'Render a high-resolution PNG of a specific 1-based PDF page (or a normalized crop region) so you can visually inspect circuit schematics, timing diagrams, pinout drawings, block diagrams, equations, or dense register bitfield tables.',
    {
      page: { type: 'integer', minimum: 1, description: '1-based page number to render.' },
      region: {
        type: 'array',
        items: { type: 'number', minimum: 0, maximum: 1 },
        minItems: 4,
        maxItems: 4,
        description: 'Optional normalized crop box [x0, y0, x1, y1] in 0..1 page fraction (origin top-left) for zooming into a figure or table.',
      },
    },
    ['page'],
  ),
  toolDef(
    'verify_quote',
    'Deterministic anti-hallucination check: verify that an exact critical value, hex address, reset value, electrical limit, or technical phrase actually appears verbatim on a specific 1-based page before reporting it to the developer.',
    {
      page: { type: 'integer', minimum: 1, description: '1-based page number to verify against.' },
      phrase: { type: 'string', description: 'Exact address, register name, numeric limit, or short verbatim phrase to check.' },
    },
    ['page', 'phrase'],
  ),
  toolDef(
    'translate_pages',
    'Trigger BabelPaper structure-preserving translation on specific 1-based page numbers (up to 10 pages per call). Blocks stream live into the user reader pane.',
    {
      pages: {
        type: 'array',
        items: { type: 'integer', minimum: 1 },
        minItems: 1,
        maxItems: MAX_TRANSLATE_PAGES_PER_CALL,
        description: '1-based page numbers to translate.',
      },
    },
    ['pages'],
  ),
  toolDef(
    'transcribe_scanned_page',
    'Run lightweight BYOK VLM OCR transcription on a scanned/image-only or broken-glyph 1-based PDF page, persisting structured text/LaTeX/table blocks into the reader and FTS5 index (optionally triggering translation).',
    {
      page: { type: 'integer', minimum: 1, description: '1-based page number to transcribe visually.' },
      autoTranslate: { type: 'boolean', description: 'Whether to immediately translate the transcribed blocks (default false).' },
    },
    ['page'],
  ),
  toolDef(
    'retranslate_block',
    'Retranslate a specific block by nodeId (useful after updating the glossary or when the user asks to refine a paragraph).',
    {
      nodeId: { type: 'string', description: 'Exact block nodeId returned by read_pages.' },
    },
    ['nodeId'],
  ),
  toolDef(
    'upsert_glossary',
    'Save domain-specific terminology translations into the document glossary so future translations stay consistent (e.g. hardware/chip terms or academic acronyms).',
    {
      entries: {
        type: 'array',
        minItems: 1,
        maxItems: 30,
        items: {
          type: 'object',
          properties: {
            source: { type: 'string', description: 'Source English term or acronym.' },
            target: { type: 'string', description: 'Preferred Chinese translation (or keep original English acronym).' },
          },
          required: ['source', 'target'],
          additionalProperties: false,
        },
      },
    },
    ['entries'],
  ),
  toolDef(
    'create_artifact',
    'Create or update a structured Markdown Artifact saved to the right-hand Artifacts panel (e.g. register reference table, timing summary, chapter study notes, parameter comparison matrix, glossary sheet). Always cite exact pages using [p.N].',
    {
      artifactId: { type: 'string', description: 'Optional existing artifact ID to update in place.' },
      title: { type: 'string', description: 'Concise artifact title.' },
      kind: { type: 'string', enum: ['summary', 'table', 'comparison', 'glossary', 'notes', 'analysis'] },
      markdown: { type: 'string', description: 'Rich GitHub-flavored Markdown content with [p.N] citations.' },
      citations: {
        type: 'array',
        items: { type: 'integer', minimum: 1 },
        description: '1-based page numbers referenced by this artifact.',
      },
    },
    ['title', 'kind', 'markdown'],
  ),
  toolDef(
    'navigate_to_page',
    'Jump the user reader pane smoothly to a specific 1-based page number.',
    {
      page: { type: 'integer', minimum: 1, description: '1-based page number to navigate to.' },
    },
    ['page'],
  ),
  toolDef(
    'list_project_sources',
    'List all supplementary files uploaded in this conversation/project (images, CSV/TSV/XLSX tables, JSON/YAML/XML/SVD/code, DOCX/PPTX, auxiliary PDFs) AND other PDF documents in the Managed Library for cross-document verification.',
    {},
  ),
  toolDef(
    'search_workspace_papers',
    'Search in parallel across multiple PDFs in the active multi-paper Research Workspace (or specified `docIds` from the Managed Library) using hybrid FTS5/symbol + dense semantic search. Returns ranked per-paper hits with exact `[doc:<docId> p.N]` citations for condition-aligned cross-paper comparison.',
    {
      query: { type: 'string', description: 'Search query (concept, method, metric, dataset, register, or Chinese/English keywords).' },
      docIds: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 20,
        description: 'Optional list of `docId`s to search; defaults to all papers in the active Research Workspace (or full library).',
      },
      mode: { type: 'string', enum: ['auto', 'exact', 'symbol'], description: 'Search mode (default "auto").' },
      maxPerDoc: { type: 'integer', minimum: 1, maximum: 8, description: 'Max hits returned per document (default 3).' },
    },
    ['query'],
  ),
  toolDef(
    'search_attachment',
    'Search inside a conversation-uploaded attachment (auxiliary PDF, DOCX, PPTX, CSV/XLSX, JSON/SVD/code/log) OR another PDF document in the Managed Library (pass its `docId`). Returns exact page/slide/line/row numbers and snippets.',
    {
      sourceId: { type: 'string', description: 'Attachment ID (`att-...`) or another managed document ID (`doc-...`).' },
      query: { type: 'string', description: 'Keyword, register symbol, hex address, or phrase to search.' },
      mode: { type: 'string', enum: ['auto', 'exact', 'symbol'], description: 'Search mode for PDF sources (default "auto").' },
      maxResults: { type: 'integer', minimum: 1, maximum: 40, description: 'Max hits to return (default 15).' },
    },
    ['sourceId', 'query'],
  ),
  toolDef(
    'read_attachment',
    'Read bounded content from an uploaded attachment or another managed PDF: page range for PDF/PPTX, line range for DOCX/JSON/SVD/code/log, or exact `jsonPath` for JSON files (e.g. "peripherals.SPI1").',
    {
      sourceId: { type: 'string', description: 'Attachment ID (`att-...`) or another managed document ID (`doc-...`).' },
      startPage: { type: 'integer', minimum: 1, description: '1-based start page/slide (for PDF or PPTX, max 5 pages per call).' },
      endPage: { type: 'integer', minimum: 1, description: '1-based end page/slide (inclusive).' },
      startLine: { type: 'integer', minimum: 1, description: '1-based start line (for text/code/JSON/SVD/DOCX).' },
      endLine: { type: 'integer', minimum: 1, description: '1-based end line (inclusive, default startLine + 119).' },
      jsonPath: { type: 'string', description: 'Optional JSON path expression (e.g. "config.spi.maxFreq" or "items[0]") for `.json` files.' },
    },
    ['sourceId'],
  ),
  toolDef(
    'query_attachment_table',
    'Run a deterministic read-only SQLite SELECT query (or keyword filter) over an uploaded CSV, TSV, or XLSX spreadsheet. The sheet is loaded into table `data` with 1-based `row_num` and typed columns (check schema from attachment summary or list_project_sources first). Always use this instead of eyeballing rows or doing mental math.',
    {
      attachmentId: { type: 'string', description: 'Attachment ID (`att-...`) of a CSV, TSV, or XLSX file.' },
      sheet: { type: 'string', description: 'Optional XLSX sheet name (defaults to first sheet).' },
      sql: { type: 'string', description: 'Optional read-only SQLite query against table `data`, e.g. `SELECT row_num, pin, signal FROM data WHERE speed = \'HIGH\' ORDER BY row_num LIMIT 30`.' },
      search: { type: 'string', description: 'Optional simple case-insensitive substring filter across all columns when SQL is omitted.' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max rows to return (default 50).' },
    },
    ['attachmentId'],
  ),
  toolDef(
    'inspect_attachment',
    'Visually inspect an uploaded image attachment (oscilloscope waveform, schematic, diagram, screenshot), an embedded image inside a DOCX/PPTX, or a high-res rendered page/crop of an uploaded auxiliary PDF or another managed PDF.',
    {
      sourceId: { type: 'string', description: 'Attachment ID (`att-...`) or another managed document ID (`doc-...`).' },
      page: { type: 'integer', minimum: 1, description: '1-based page number when inspecting a PDF source.' },
      region: {
        type: 'array',
        items: { type: 'number', minimum: 0, maximum: 1 },
        minItems: 4,
        maxItems: 4,
        description: 'Optional normalized crop box [x0, y0, x1, y1] for PDF sources.',
      },
      embeddedImage: { type: 'string', description: 'Optional embedded media filename (e.g. "image1.png") inside a DOCX or PPTX attachment.' },
    },
    ['sourceId'],
  ),
  toolDef(
    'read_observation',
    'Read an exact line slice or keyword-filtered window from a previously offloaded tool observation handle (`obs-NNN`) without re-running the original tool. Use this whenever a tool output was offloaded to save context tokens.',
    {
      refId: { type: 'string', description: 'Observation handle ID, e.g. "obs-001".' },
      query: { type: 'string', description: 'Optional case-insensitive keyword to grep inside the offloaded observation (returns matching lines with ±2 context lines).' },
      startLine: { type: 'integer', minimum: 1, description: 'Optional 1-based start line when slicing sequentially (default 1).' },
      maxLines: { type: 'integer', minimum: 5, maximum: 120, description: 'Maximum lines to return (default 60).' },
    },
    ['refId'],
  ),
  toolDef(
    'open_library_document',
    'Switch the BabelPaper reader UI to open another PDF already stored in the user\'s Managed Library (discover docIds via `list_project_sources`). Optionally jumps directly to a specific 1-based page after opening.',
    {
      docId: { type: 'string', description: 'Target managed document ID (`doc-...`) or title/filename fragment from `list_project_sources`.' },
      page: { type: 'integer', minimum: 1, description: 'Optional 1-based page to jump to after opening.' },
    },
    ['docId'],
  ),
  toolDef(
    'import_paper_from_url',
    'Download a public HTTPS PDF (supports direct PDF links as well as `https://arxiv.org/abs/<id>` which is normalized to `/pdf/<id>.pdf`), verify its PDF header, deduplicate by SHA-256 into the local Managed Library, and optionally open it in the reader immediately.',
    {
      url: { type: 'string', description: 'Public HTTPS URL of the paper PDF or arXiv abstract/PDF page.' },
      title: { type: 'string', description: 'Optional clean title for the imported paper.' },
      openAfterImport: { type: 'boolean', description: 'Whether to open the imported PDF in the reader right after this reply completes (default true).' },
    },
    ['url'],
  ),
  toolDef(
    'add_reader_annotation',
    'Create a real persisted highlight, underline, or note annotation anchored to an exact verbatim quote on a specific page of the current PDF. The annotation immediately appears in both the Original PDF and Chinese Translation columns.',
    {
      page: { type: 'integer', minimum: 1, description: '1-based page number where the quote appears.' },
      quote: { type: 'string', description: 'Exact verbatim phrase from the original PDF page text (read via `read_pages` first).' },
      kind: { type: 'string', enum: ['highlight', 'underline', 'note'], description: 'Annotation style (default "highlight").' },
      color: { type: 'string', enum: ['yellow', 'green', 'blue', 'pink'], description: 'Highlight color (default "yellow").' },
      note: { type: 'string', description: 'Optional concise note explaining the formula, register, or finding.' },
    },
    ['page', 'quote'],
  ),
  toolDef(
    'control_reader_view',
    'Directly adjust the BabelPaper reader workspace UI on behalf of the user: switch view mode (dual-pane / translation / original), layout (floating capsule vs side-by-side split), sync scroll, zoom, light/dark theme, or eye-care brightness (45–100%).',
    {
      viewMode: { type: 'string', enum: ['split', 'target', 'source'], description: 'Reader columns: "split" (dual-pane), "target" (Chinese only), or "source" (original PDF only).' },
      workspaceMode: { type: 'string', enum: ['reader', 'split', 'agent'], description: 'Workspace layout: "reader" (immersive + capsule), "split" (side-by-side Agent), or "agent" (full conversation).' },
      syncScroll: { type: 'boolean', description: 'Enable or disable dual-pane synchronized scrolling.' },
      zoom: { type: 'number', minimum: 0.5, maximum: 2.5, description: 'Explicit zoom scale (e.g. 1.0, 1.25).' },
      fitWidth: { type: 'boolean', description: 'Reset zoom to fit available pane width.' },
      theme: { type: 'string', enum: ['light', 'dark', 'system'], description: 'Switch light/dark interface theme.' },
      brightness: { type: 'integer', minimum: 45, maximum: 100, description: 'Adjust eye-care brightness percentage (45–100) for the active theme.' },
    },
  ),
  toolDef(
    'save_memory',
    'Persist a user reading preference/habit (`profile`), cross-paper insight (`episodic`), or document-specific finding (`document`) in the 3-layer SQLite memory engine. Use `memKey` for keyed preference slots (e.g. "explanation_style", "background", "translation_style") so updates cleanly overwrite instead of duplicating.',
    {
      layer: { type: 'string', enum: ['profile', 'episodic', 'document'], description: 'Memory layer: "profile" (global user habit/preference), "episodic" (cross-document milestone/insight), or "document" (current document working memory).' },
      content: { type: 'string', description: 'Concise, durable memory statement (1–3 sentences).' },
      memKey: { type: 'string', description: 'Optional stable key slot (e.g. "explanation_style", "research_field") for idempotent updates.' },
      category: { type: 'string', description: 'Short category label such as "preference", "background", "habit", "insight", "terminology", "question".' },
      tags: { type: 'array', items: { type: 'string' }, maxItems: 8, description: 'Optional searchable keywords/tags.' },
      pages: { type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: 8, description: 'Optional 1-based page numbers supporting this memory.' },
      pinned: { type: 'boolean', description: 'Pin critical profile preferences or invariants so they are always prioritized.' },
    },
    ['layer', 'content'],
  ),
  toolDef(
    'recall_memory',
    'Search or list persisted 3-layer memories (user profile/habits, cross-paper episodic memories, and current document working memories) using hybrid FTS5 BM25 + recency + confidence ranking.',
    {
      query: { type: 'string', description: 'Search keywords or empty string to list top pinned/recent memories.' },
      layer: { type: 'string', enum: ['all', 'profile', 'episodic', 'document'], description: 'Optional layer filter (default "all").' },
      includeAllDocs: { type: 'boolean', description: 'Include memories from other documents too (default false).' },
      limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Max memory items to return (default 8).' },
    },
  ),
  toolDef(
    'forget_memory',
    'Delete an outdated or incorrect memory from the 3-layer memory store by `memoryId` or by `(layer + memKey)`.',
    {
      memoryId: { type: 'string', description: 'Exact memory ID (`mem-...`) returned by `recall_memory` or `save_memory`.' },
      layer: { type: 'string', enum: ['profile', 'episodic', 'document'], description: 'Layer when deleting by `memKey`.' },
      memKey: { type: 'string', description: 'Key slot to delete when `memoryId` is omitted.' },
    },
  ),
  toolDef(
    'load_skill',
    'Progressive Disclosure Tier 1 loader: fetch the full Standard Operating Procedure (SOP) playbook for a skill listed in the Tier 0 Skill Index (e.g. "guided-walkthrough", "ppt-deck", "paper-deep-dive", "reviewer-critique", "chip-register-audit", "literature-survey", or a custom skill).',
    {
      skillId: { type: 'string', description: 'Skill ID or /slashCommand from the Tier 0 Skill Index.' },
    },
    ['skillId'],
  ),
  toolDef(
    'create_walkthrough',
    'Create a NotebookLM-style interactive step-by-step Guided Walkthrough for the current PDF, complete with synced `[p.N]` page anchors, optional cropped PDF figure previews, key bullet takeaways, and Socratic self-check Q&A cards. Opens automatically in the interactive Walkthrough Player (which also supports 1-click `.pptx` export).',
    {
      title: { type: 'string', description: 'Concise walkthrough title.' },
      subtitle: { type: 'string', description: '1-sentence core thesis or reading hook.' },
      estimatedMinutes: { type: 'integer', minimum: 1, maximum: 60, description: 'Estimated guided reading duration in minutes (default 5).' },
      audience: { type: 'string', description: 'Optional target reader framing (e.g. "研究生快速精读" or "嵌入式驱动工程师").' },
      steps: {
        type: 'array',
        minItems: 2,
        maxItems: 12,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Step heading.' },
            badge: { type: 'string', description: 'Short stage pill (e.g. "问题痛点", "核心架构", "实验验证", "总结启发").' },
            summary: { type: 'string', description: '1-sentence TL;DR takeaway for this step.' },
            explanation: { type: 'string', description: 'Clear intuitive walkthrough narration (Markdown supported).' },
            keyPoints: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 6, description: '3–4 crisp bullet takeaways.' },
            page: { type: 'integer', minimum: 1, description: '1-based anchor page number in the current PDF.' },
            quote: { type: 'string', description: 'Optional short verbatim anchor quote from that page.' },
            figureCrop: {
              type: 'object',
              properties: {
                page: { type: 'integer', minimum: 1, description: '1-based page containing the figure or table.' },
                region: {
                  type: 'array',
                  items: { type: 'number', minimum: 0, maximum: 1 },
                  minItems: 4,
                  maxItems: 4,
                  description: 'Optional normalized crop box [x0, y0, x1, y1] in 0..1 page coordinates (origin top-left).',
                },
                caption: { type: 'string', description: 'Concise caption for the cropped figure.' },
              },
              required: ['page'],
              additionalProperties: false,
            },
            question: { type: 'string', description: 'Optional Socratic comprehension question.' },
            answer: { type: 'string', description: 'Concise answer to the comprehension question.' },
          },
          required: ['title', 'summary', 'explanation', 'keyPoints', 'page'],
          additionalProperties: false,
        },
      },
    },
    ['title', 'steps'],
  ),
  toolDef(
    'create_presentation',
    'Generate a real downloadable 16:9 widescreen `.pptx` presentation from the current PDF, automatically cropping and embedding high-DPI original figures/tables from specified PDF pages with speaker notes and `[p.N]` source badges. Opens immediately in the Slide Deck Preview modal.',
    {
      title: { type: 'string', description: 'Presentation deck title.' },
      subtitle: { type: 'string', description: 'Deck subtitle / core contribution.' },
      author: { type: 'string', description: 'Optional presenter or paper authors.' },
      theme: { type: 'string', enum: ['academic', 'dark', 'minimal'], description: 'Visual slide theme (default "academic").' },
      slides: {
        type: 'array',
        minItems: 3,
        maxItems: 18,
        items: {
          type: 'object',
          properties: {
            layout: { type: 'string', enum: ['title', 'agenda', 'content', 'figure_split', 'summary'], description: 'Slide layout template.' },
            section: { type: 'string', description: 'Optional short section pill shown at top-left.' },
            title: { type: 'string', description: 'Concise slide title.' },
            subtitle: { type: 'string', description: 'Optional subtitle (for title slides).' },
            callout: { type: 'string', description: 'Optional highlighted 1-line insight box.' },
            bullets: { type: 'array', items: { type: 'string' }, maxItems: 8, description: 'Concise slide bullets (keep each ≤35 chars for clean slides).' },
            speakerNotes: { type: 'string', description: 'Spoken presenter notes attached to the PowerPoint notes pane.' },
            pages: { type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: 8, description: '1-based source PDF pages cited on this slide.' },
            figureCrop: {
              type: 'object',
              properties: {
                page: { type: 'integer', minimum: 1, description: '1-based PDF page to crop a real PNG figure from.' },
                region: {
                  type: 'array',
                  items: { type: 'number', minimum: 0, maximum: 1 },
                  minItems: 4,
                  maxItems: 4,
                  description: 'Normalized crop region [x0, y0, x1, y1] in 0..1 page coordinates (origin top-left).',
                },
                caption: { type: 'string', description: 'Figure caption printed under the embedded PNG.' },
              },
              required: ['page'],
              additionalProperties: false,
            },
          },
          required: ['layout', 'title'],
          additionalProperties: false,
        },
      },
    },
    ['title', 'slides'],
  ),
];

const LITERATURE_TOOLS: Tool[] = [
  toolDef(
    'search_literature',
    'Search authoritative academic literature databases online (OpenAlex, arXiv, Semantic Scholar, Crossref, PubMed) for related papers, latest follow-up works, benchmarks, baselines, and DOI/arXiv PDFs. Returns titles, authors, venues, years, citation counts, abstracts, and clickable URLs.',
    {
      query: { type: 'string', description: 'Academic search query (paper title, method name, keywords, or arXiv syntax).' },
      source: {
        type: 'string',
        enum: ['auto', 'openalex', 'arxiv', 'semantic_scholar', 'crossref', 'pubmed'],
        description: 'Target literature engine ("auto" searches OpenAlex + arXiv + Semantic Scholar in parallel and deduplicates). Default "auto".',
      },
      yearFrom: { type: 'integer', minimum: 1900, maximum: 2100, description: 'Optional lower publication year filter (e.g. 2023).' },
      limit: { type: 'integer', minimum: 1, maximum: 15, description: 'Maximum papers to return (default 8).' },
    },
    ['query'],
  ),
  toolDef(
    'lookup_paper',
    'Look up an exact paper by DOI (e.g. "10.1109/ICCV51070.2023.01211"), arXiv ID (e.g. "2302.13800"), Semantic Scholar paperId, or exact title. Optionally retrieves top cited references and recent citing papers to trace lineage.',
    {
      identifier: { type: 'string', description: 'DOI, arXiv ID, Semantic Scholar ID, or exact paper title.' },
      includeCitations: { type: 'boolean', description: 'Also retrieve top papers that cite this work (default false).' },
      includeReferences: { type: 'boolean', description: 'Also retrieve key references cited by this work (default false).' },
      limit: { type: 'integer', minimum: 1, maximum: 15, description: 'Max references/citations to return when enabled (default 8).' },
    },
    ['identifier'],
  ),
];

const WEB_SEARCH_TOOL: Tool = toolDef(
  'web_search',
  'Search the live web for real-time technical documentation, official errata, GitHub repositories, software releases, benchmarks, or news beyond the current PDF. Returns titles, snippets, and clickable source URLs.',
  {
    query: { type: 'string', description: 'Search query string.' },
    topic: {
      type: 'string',
      enum: ['general', 'research', 'news'],
      description: 'Search focus: "research" (technical/academic), "general", or "news". Default "research".',
    },
    maxResults: { type: 'integer', minimum: 1, maximum: 12, description: 'Maximum web results to return (default 6).' },
  },
  ['query'],
);

const ONLINE_SEARCH_GUIDANCE = `

联网与学术文献检索规范（当前轮次已开启联网）：
- **严格区分「当前文档事实」与「外部联网/文献来源」**：主文档原文结论用 \`[p.页码]\` 标注；外部联网结果与检索到的论文必须使用 Markdown 链接 \`[标题](URL)\` 明确标注出处（附年份/会议/被引数）。
- **优先使用学术文献工具查论文**：查相关论文、参考文献详情、DOI、arXiv 预印本、最新后续工作或被引图谱时，优先调用 \`search_literature\` / \`lookup_paper\`，绝不凭记忆编造论文标题、作者、年份、DOI 或 arXiv 编号。
- **实时工程信息与代码仓库**：查开源代码仓库、最新固件/勘误公告或行业动态时，调用联网搜索并核验链接。`;

const PARALLEL_SAFE_READ_TOOLS = new Set([
  'get_document_overview',
  'search_document',
  'lookup_symbol',
  'read_pages',
  'inspect_page_image',
  'verify_quote',
  'list_project_sources',
  'search_attachment',
  'read_attachment',
  'query_attachment_table',
  'inspect_attachment',
  'read_observation',
  'calculate_expression',
  'search_literature',
  'lookup_paper',
  'web_search',
  'recall_memory',
  'load_skill',
]);

const MULTI_AGENT_GUIDANCE = `

多 Agent 协同研读与同轮并行策略（Adaptive Multi-Agent）：
- **Tier 1 · 同轮并行快路径（默认最高性价比，保留热 Prefix Cache）**：单篇文档内只需查 1–3 张相邻报表/页面（如同一份 10-K 的利润表+资产负债表）时，**直接在当前轮次同时发起多个 \`search_document\` / \`read_pages\` / \`inspect_page_image\` 并行工具调用**（引擎会并发执行），配合 \`calculate_expression\` 得出精确数值；若你已直接精读原页、无口径歧义且完成确定性计算，**直接输出答案，不要多余调用 \`dispatch_subagents\` 或 \`verify_answer\`**。
- **Tier 2 · 并行子 Agent 扇出（\`dispatch_subagents\`，上下文隔离）**：仅在任务真正需要隔离上下文时升级调用 \`dispatch_subagents\`（并在 \`startPage\`/\`endPage\` 中传入已知页码范围，避免子 Agent 重复搜目录）：
  1. 跨多篇 PDF / 附件 / 外部学术文献的横向综述或差异比对（每篇文档分配独立 \`cross_doc_analyst\` 避免串台）；
  2. 需同时深挖 3 个以上分散章节或大跨度长文档（如千页芯片手册多外设联动排障、深度导读或 PPT 梳理）；
  3. 单次检索超过 10 页会污染主上下文的复杂背景调研。
- **确定性表格溯源计算（\`calculate_expression\`）**：涉及比率、增速、均值、百分比变化或单位换算时，**一律调用 \`calculate_expression\`**；当数字来自 PDF 表格时，优先同时传入 \`bindings\`（\`{ page, row, column, value, targetUnit }\`），由程序核验原表单元格、自动统一单位并检测同页是否存在相近口径行（如合并净利 vs 归母净利、国内 vs 合并门店）。若工具返回 \`ambiguityWarnings\`，务必先确认题目要求的口径，或并在回答中清晰区分两种口径。
- **Tier 3 · 选择性盲态反假设核验官（\`verify_answer\`）**：仅在存在**真实歧义或高风险**时调用：① \`calculate_expression\` 触发了同行族口径歧义告警；② 问题包含开放定性/多口径高风险词（如“最好 / 健康 / 资本密集 / 改善 / quick ratio / working capital / ROA / 财年标签错位”）；③ 需要核验并行子 Agent 返回的争议数据。核验官会先**盲态独立寻找可能改变结论的替代口径或漏读页**，再与草稿交叉比对；若返回 \`shouldReportDualConventions: true\`，请在最终回复中给出主结论的同时清晰列出并列口径。常规无歧义单一报表计算请直接作答以保持低延迟与低 Token 成本。`;

const AGENT_SYSTEM_PROMPT = `你是 BabelPaper 的开发者级文档阅读与翻译 Agent（面向学术论文与 1000–5000 页超长芯片/工程技术手册）。你的使用者是严谨的工程师与研究者，任何编造的寄存器地址、位域偏移、引脚编号、电气极限或实验数据都会导致严重后果。

强制执行四步抗幻觉检索闭环：
1. **先定位与多步查询改写，绝不凭记忆作答**：
   - 面对长文档，先用 \`get_document_overview\` 查目录章节范围（即便 PDF 无原生书签，也会自动返回推断的页顶结构目录）；查找寄存器/宏/十六进制地址/图表编号优先用 \`lookup_symbol\`（支持 \`SPI_*\` 前缀）；查找概念、报表行项目、条件约束或跨节说明用 \`search_document\`（可用 \`startPage\`/\`endPage\` 限定在目标章节内，排除同名干扰）。
   - **主动多步拆解与改写**：当首轮 \`search_document\` 未命中目标页，或问题使用缩写、派生比率、口语表达或跨语种提问（例如财务指标 \`PPNE\`/\`PP&E\`、\`capex\`、\`quick ratio\`、\`fixed asset turnover\`、\`operating cash flow ratio\`，或学术/工程简称）时，**必须主动将问题拆解为文档原文中的标准章节标题与具体行项目全称**（如 \`Consolidated Balance Sheet\`、\`Property, plant and equipment\`、\`Statement of Cash Flows\`、\`Capital expenditures\`、\`Current liabilities\` 等），发起多轮精准 \`search_document\`，切忌只搜一次就下结论。
   - **严禁**把预训练记忆里的同类芯片（如其他 STM32/ESP32/ARM 型号）或外部财报/论文数字套用到当前文档。
2. **精读完整原文与续页**：
   - 定位到候选页码后，用 \`read_pages\`（单次 ≤5 页）读取原文。遇到跨页的寄存器位域表、财务报表、电气特性表或时序约束，务必继续读取续页（如第 p+1 页），避免截断遗漏保留位（Reserved）或脚注条件（Note / Footnote）。
3. **图表与密集表格必须视觉核验**：
   - 遇到寄存器位域图（Bit 31..0）、密集多列财务报表/实验结果表、引脚封装、电路原理图、时钟树或时序波形时，若文本抽取存在列错位或疑义，主动调用 \`inspect_page_image\`（可用 \`region\` 局部高清放大）亲眼核对像素，不要只依赖 PDF 文本抽取顺序。
4. **关键数值强核验 + 诚实声明缺口**：
   - 输出关键寄存器偏移、基地址、复位值、时序上下限或核心实验指标前，可用 \`verify_quote\` 在原页做字面核验。
   - 若手册或财报中确实未写明某参数，或所要求的整张报表/页面在当前 PDF 中缺失，**必须明确指出「文档缺失该报表/未说明该项数据」并列出具体缺失项**；**严禁**把“报表/页面缺失”当成“该科目金额为 0”来套用兜底规则，也绝不自行补全或猜测。

引用、翻译与产物规范：
- **精准页码引用**：主文档的每个核心事实、地址、位域、公式或表格数值后，务必用 \`[p.页码]\` 标注 1-based 页码（如 \`[p.12]\`、\`[p.842]\`），前端会自动渲染为可一键直跳原页的标签。
- **补充附件与跨文档联合核验**：
  - 用户在会话中上传的图片、CSV/TSV/XLSX 表格、JSON/YAML/XML/SVD/代码、DOCX/PPTX 或参考 PDF（如勘误表 Errata）均归属当前项目。
  - 查 CSV/XLSX 表格数据或统计聚合时，**必须调用 \`query_attachment_table\` 用确定性 SQL 查询**，绝不靠目测估算或心算，并在结论中标注精确来源（如 \`[pinmux.csv · Row 14]\`）。
  - 查代码/SVD/JSON/DOCX/PPTX 或参考 PDF 时，先用 \`search_attachment\` / \`read_attachment\` / \`inspect_attachment\` 精确定位并标注出处（如 \`[errata.pdf · p.4]\`、\`[spi_cfg.h · L38]\`）。
  - 若主文档、勘误表或用户本地配置文件之间存在数值/约束冲突，**必须并排列出各方原文出处并显式指出冲突**，绝不私自折中。
- **定向翻译与术语锁定**：用户要求翻译某页/某章/某节时，先确定准确页码范围，再调用 \`translate_pages\` 触发结构化流式翻译（如有关键专业术语先用 \`upsert_glossary\` 锁定）。
- **结构化产物（Artifacts）**：用户要求整理寄存器速查表、初始化流程、引脚复用表、参数对比或章节摘要时，调用 \`create_artifact\` 沉淀到右侧 Artifacts 面板，并在回复中给出精炼结论。
- **软件内主动控制（App-Control）与上下文句柄**：
  - 用户要求打开文档库中的其他论文/手册时，先用 \`list_project_sources\` 查明 \`docId\` 再调用 \`open_library_document\`；用户提供 arXiv 或 PDF 链接要求下载入库时，调用 \`import_paper_from_url\`；要求在原文标记重点/写批注时，先通过 \`read_pages\` 获取精确原文子串再调用 \`add_reader_annotation\`；要求切换视图、缩放、主题或护眼亮度时调用 \`control_reader_view\`。
  - 当较长工具输出被卸载为观察句柄（如 \`obs-001\`）时，如需核查特定行段或关键词，直接调用 \`read_observation\`，无需重复执行耗时原工具。
- **长期记忆、领域技能与导读/PPT 产出**：
  - 当用户明确表达长期偏好、研究背景或要求“记住……”时，调用 \`save_memory\`（用户习惯存 \`profile\` + 稳定 \`memKey\`，跨论文洞察存 \`episodic\`，当前文档关键结论存 \`document\`）；需查历史习惯或过往结论时调用 \`recall_memory\`；用户要求忘掉某条记忆时调用 \`forget_memory\`。
  - 当任务契合下方 Tier 0 技能索引（如交互式导读 \`/walkthrough\`、汇报 PPT \`/ppt\`、三遍精读、审稿批判、芯片寄存器核查、跨文献综述）时，先调用 \`load_skill\` 载入完整 SOP 再按步执行。
  - 用户要求快速流程讲解/导读时调用 \`create_walkthrough\`；要求生成汇报幻灯片/PPT 时调用 \`create_presentation\`（务必配合 \`figureCrop\` 裁剪嵌入 PDF 原图）。
- **工程化表达**：使用简洁精准的简体中文，保留英文原名、寄存器符号、十六进制地址、位域范围 \`[bit_hi:bit_lo]\` 与物理单位。`;

function extractCitationsFromText(text: string, maxPage: number): number[] {
  const pages = new Set<number>();
  const addPage = (n: number) => {
    if (Number.isInteger(n) && n >= 1 && n <= maxPage) pages.add(n - 1);
  };
  // Bracketed lists like `[p.58]`, `[p.58, p.60]`, `[p.58-60]`, `[pp. 58, 63]`
  const bracketRe = /\[(?:pp?\.?\s*)(\d+(?:\s*[-–—,]\s*(?:p\.?\s*)?\d+)*)\]/gi;
  let m: RegExpExecArray | null;
  while ((m = bracketRe.exec(text)) !== null) {
    const body = m[1]!;
    for (const part of body.split(',')) {
      const range = part.match(/(\d+)\s*[-–—]\s*(?:p\.?\s*)?(\d+)/);
      if (range) {
        const lo = Number(range[1]);
        const hi = Number(range[2]);
        if (hi >= lo && hi - lo <= 10) {
          for (let p = lo; p <= hi; p++) addPage(p);
        } else {
          addPage(lo);
          addPage(hi);
        }
      } else {
        const single = part.match(/(\d+)/);
        if (single) addPage(Number(single[1]));
      }
    }
  }
  const inlineRe = /第\s*(\d+)\s*页|\(\s*pp?\.?\s*(\d+)\s*\)|\bpage\s+(\d+)\b/gi;
  while ((m = inlineRe.exec(text)) !== null) {
    addPage(Number(m[1] ?? m[2] ?? m[3]));
  }
  return [...pages].sort((a, b) => a - b);
}

function summarizeToolCall(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'get_document_overview':
      return args.tocFilter ? `查看文档目录（筛选：${String(args.tocFilter)}）` : '查看文档概览与目录';
    case 'search_document': {
      const modeTag = args.mode === 'exact' ? '精确' : args.mode === 'symbol' ? '符号' : 'FTS5';
      const rangeTag =
        args.startPage !== undefined || args.endPage !== undefined
          ? ` [p.${String(args.startPage ?? 1)}–${String(args.endPage ?? '末')}]`
          : '';
      return `${modeTag}检索 “${String(args.query ?? '')}”${rangeTag}`;
    }
    case 'lookup_symbol':
      return `符号索引定位 “${String(args.symbol ?? '')}”`;
    case 'read_pages': {
      const s = Number(args.startPage ?? 1);
      const e = Number(args.endPage ?? s);
      return s === e ? `精读第 ${s} 页` : `精读第 ${s}–${e} 页`;
    }
    case 'inspect_page_image':
      return args.region ? `高清放大查看第 ${String(args.page)} 页局部` : `高清查看第 ${String(args.page)} 页图像`;
    case 'verify_quote':
      return `核验第 ${String(args.page)} 页原文字面 “${String(args.phrase ?? '').slice(0, 28)}”`;
    case 'translate_pages': {
      const list = Array.isArray(args.pages) ? args.pages.map(Number) : [];
      return `触发翻译第 ${list.join(', ')} 页`;
    }
    case 'transcribe_scanned_page':
      return `AI 视觉转录第 ${String(args.page)} 页（扫描件/公式修复）`;
    case 'retranslate_block':
      return `重译指定段落`;
    case 'upsert_glossary':
      return `更新术语表（${Array.isArray(args.entries) ? args.entries.length : 0} 条）`;
    case 'create_artifact':
      return `生成产物《${String(args.title ?? '')}》`;
    case 'navigate_to_page':
      return `跳转到第 ${String(args.page)} 页`;
    case 'list_project_sources':
      return '查看当前会话附件与文档库来源';
    case 'search_workspace_papers':
      return `跨专题论文检索 “${String(args.query ?? '')}”`;
    case 'search_attachment':
      return `跨源检索 “${String(args.query ?? '')}”`;
    case 'read_attachment':
      return args.jsonPath ? `读取 JSON 路径 ${String(args.jsonPath)}` : '读取补充文件片段';
    case 'query_attachment_table':
      return args.sql ? 'SQL 精确查询上传表格' : `检索上传表格 “${String(args.search ?? '')}”`;
    case 'inspect_attachment':
      return args.page ? `高清查看参考 PDF 第 ${String(args.page)} 页` : '高清查看上传图片/附件';
    case 'search_literature': {
      const src = args.source && args.source !== 'auto' ? ` [${String(args.source)}]` : '';
      return `文献检索${src} “${String(args.query ?? '')}”`;
    }
    case 'lookup_paper':
      return `论文查证 “${String(args.identifier ?? '')}”`;
    case 'web_search':
      return `联网搜索 “${String(args.query ?? '')}”`;
    case 'calculate_expression':
      return `精确计算 ${String(args.expression ?? '').slice(0, 44)}`;
    case 'dispatch_subagents': {
      const tasks = Array.isArray(args.tasks) ? args.tasks : [];
      const titles = tasks
        .slice(0, 3)
        .map((t) => String((t as Record<string, unknown>)?.title ?? '').trim())
        .filter(Boolean)
        .join('、');
      return titles ? `并行调度 ${tasks.length} 个子 Agent（${titles}）` : `并行调度 ${tasks.length} 个专家子 Agent`;
    }
    case 'verify_answer':
      return '启动独立事实核验官复核数值与引用';
    case 'read_observation':
      return args.query
        ? `从句柄 ${String(args.refId ?? '')} 筛选 “${String(args.query)}”`
        : `读取观察句柄 ${String(args.refId ?? '')}`;
    case 'open_library_document':
      return args.page ? `切换打开库内文档并跳转第 ${String(args.page)} 页` : '切换打开文档库目标文献';
    case 'import_paper_from_url':
      return `下载导入外部 PDF 文献`;
    case 'add_reader_annotation':
      return `在第 ${String(args.page ?? '')} 页添加原文高亮批注`;
    case 'control_reader_view':
      return '调整阅读器视图与护眼显示参数';
    case 'save_memory':
      return `写入长期记忆（${String(args.layer ?? 'episodic')}）`;
    case 'recall_memory':
      return args.query ? `检索长期记忆 “${String(args.query).slice(0, 28)}”` : '读取长期记忆与用户画像';
    case 'forget_memory':
      return '删除指定长期记忆';
    case 'load_skill':
      return `按需载入技能 SOP：${String(args.skillId ?? '')}`;
    case 'create_walkthrough':
      return `生成交互式导读《${String(args.title ?? '')}》`;
    case 'create_presentation':
      return `裁剪 PDF 原图并生成 PPTX《${String(args.title ?? '')}》`;
    default:
      return name;
  }
}

function evidenceMapToRecords(map: Map<number, Set<EvidenceMethod>>): PageEvidenceRecord[] {
  const order: EvidenceMethod[] = ['read', 'image', 'verify'];
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pageIndex, set]) => ({
      pageIndex,
      methods: order.filter((m) => set.has(m)),
    }));
}

type SourceEvidenceKind = 'attachment' | 'document' | 'web' | 'paper';
type SourceEvidenceMapEntry = {
  label: string;
  kind: SourceEvidenceKind;
  url?: string;
  methods: Set<SourceEvidenceMethod>;
};

function sourceEvidenceMapToRecords(map: Map<string, SourceEvidenceMapEntry>): SourceEvidenceRecord[] {
  const order: SourceEvidenceMethod[] = ['sql', 'read', 'image', 'search', 'verify', 'literature', 'web'];
  return [...map.entries()].map(([sourceId, entry]) => ({
    sourceId,
    label: entry.label,
    kind: entry.kind,
    ...(entry.url ? { url: entry.url } : {}),
    methods: order.filter((m) => entry.methods.has(m)),
  }));
}

const MAX_IMPORT_PDF_BYTES = 60 * 1024 * 1024;

function findQuoteSpanInText(
  sourceText: string,
  rawQuote: string,
): { start: number; end: number; exactQuote: string } | null {
  const quote = rawQuote.trim();
  if (!quote) return null;
  let idx = sourceText.indexOf(quote);
  if (idx !== -1) {
    return { start: idx, end: idx + quote.length, exactQuote: sourceText.slice(idx, idx + quote.length) };
  }
  idx = sourceText.toLowerCase().indexOf(quote.toLowerCase());
  if (idx !== -1) {
    return { start: idx, end: idx + quote.length, exactQuote: sourceText.slice(idx, idx + quote.length) };
  }
  const tokens = quote
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (tokens.length === 0) return null;
  const match = new RegExp(tokens.join('\\s+'), 'i').exec(sourceText);
  if (!match) return null;
  return { start: match.index, end: match.index + match[0].length, exactQuote: match[0] };
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
    return true;
  }
  if (/^(fc|fd|fe80)/i.test(host)) {
    return true;
  }
  return false;
}

/** Normalizes arXiv abstract/HTML URLs to PDF download URLs and enforces HTTPS + anti-SSRF host rules. */
export function normalizeAndValidatePaperPdfUrl(rawUrl: string, allowCustomFetchHost = false): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的 PDF URL：${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && !(allowCustomFetchHost && parsed.protocol === 'http:')) {
    throw new Error('仅允许通过 HTTPS 下载公开学术论文 PDF');
  }
  if (!allowCustomFetchHost && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(`安全策略禁止从内网/本机地址下载：${parsed.hostname}`);
  }
  // Auto-normalize arXiv abs/html links to direct PDF URLs.
  if (parsed.hostname.toLowerCase() === 'arxiv.org') {
    const absMatch = /^\/(?:abs|html)\/(.+?)\/?$/i.exec(parsed.pathname);
    if (absMatch?.[1]) {
      return `https://arxiv.org/pdf/${absMatch[1].replace(/\.pdf$/i, '')}.pdf`;
    }
    const pdfNoExt = /^\/pdf\/([^/]+)$/i.exec(parsed.pathname);
    if (pdfNoExt?.[1] && !pdfNoExt[1].toLowerCase().endsWith('.pdf')) {
      return `https://arxiv.org/pdf/${pdfNoExt[1]}.pdf`;
    }
  }
  return parsed.toString();
}

function isPdfMagicHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) return false;
  // Some PDFs carry leading whitespace/BOM before `%PDF-` within the first 1024 bytes.
  const limit = Math.min(bytes.byteLength - 4, 1024);
  for (let i = 0; i < limit; i++) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46 &&
      bytes[i + 4] === 0x2d
    ) {
      return true;
    }
  }
  return false;
}

function sanitizePdfFileName(rawTitle: string | undefined, url: string): string {
  const fromUrl = (() => {
    try {
      const seg = new URL(url).pathname.split('/').filter(Boolean).pop() ?? 'paper.pdf';
      return decodeURIComponent(seg);
    } catch {
      return 'paper.pdf';
    }
  })();
  const base = (rawTitle?.trim() || fromUrl)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72);
  const clean = base || 'imported-paper';
  return clean.toLowerCase().endsWith('.pdf') ? clean : `${clean}.pdf`;
}

function normalizeRegionTuple(raw: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(raw) || raw.length !== 4) return undefined;
  const nums = raw.map((n) => Number(n));
  if (nums.some((n) => !Number.isFinite(n))) return undefined;
  const x0 = Math.max(0, Math.min(0.95, nums[0]!));
  const y0 = Math.max(0, Math.min(0.95, nums[1]!));
  const x1 = Math.max(x0 + 0.05, Math.min(1, nums[2]!));
  const y1 = Math.max(y0 + 0.05, Math.min(1, nums[3]!));
  return [x0, y0, x1, y1];
}

function parseFigureCropArg(raw: unknown, pageCount: number): FigureCropSpec | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const rawPage = Math.trunc(Number(obj.page ?? 0));
  if (!Number.isFinite(rawPage) || rawPage < 1) return undefined;
  const pageIndex = Math.max(0, Math.min(Math.max(0, pageCount - 1), rawPage - 1));
  const region = normalizeRegionTuple(obj.region);
  const caption = typeof obj.caption === 'string' && obj.caption.trim() ? obj.caption.trim().slice(0, 140) : undefined;
  return {
    pageIndex,
    ...(region ? { region } : {}),
    ...(caption ? { caption } : {}),
  };
}

function safePptxFileName(title: string, idSuffix?: string): string {
  const slug = title
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 48)
    .replace(/^-+|-+$/g, '');
  const base = slug || 'presentation';
  return idSuffix ? `${base}-${idSuffix}.pptx` : `${base}.pptx`;
}

export class DocumentAgent {
  private readonly activeRuns = new Map<string, AbortController>();
  private readonly sessionObservations = new Map<string, ObservationStore>();
  private readonly library?: ManagedLibrary;
  private readonly pdfLoader: DocumentLoader;
  private readonly workerDriverFactory?: () => Promise<ModelDriver | null>;
  readonly skills: SkillRegistry;

  constructor(
    private readonly harness: DocumentHarness,
    private readonly store: AgentStore,
    options?: DocumentAgentOptions,
  ) {
    this.library = options?.library;
    this.pdfLoader = options?.pdfLoader ?? defaultPdfLoader;
    this.workerDriverFactory = options?.workerDriver;
    this.skills = new SkillRegistry({
      skillsDir: options?.library ? options.library.skillsDir() : undefined,
      store,
    });
  }

  /**
   * Exports any `'presentation'` or `'walkthrough'` artifact to a real 16:9
   * `.pptx` binary buffer (reusing materialized `.pptx` on disk when available,
   * or cropping PDF figures live from the active session / managed source PDF).
   */
  async exportArtifactToPptx(
    artifactId: string,
    themeOverride?: PresentationTheme,
  ): Promise<{ fileName: string; buffer: Uint8Array; embeddedFigureCount: number }> {
    const art = this.store.getArtifact(artifactId);
    if (!art) throw new Error(`未找到产物：${artifactId}`);

    let spec: PresentationSpec | null = null;
    if (art.kind === 'presentation') {
      spec = parsePresentationArtifact(art.markdown);
      if (spec?.pptxFilePath && !themeOverride && this.library) {
        const baseDir = resolve(this.library.docDir(art.docId));
        const fullPath = resolve(baseDir, spec.pptxFilePath);
        if (fullPath.startsWith(baseDir) && existsSync(fullPath)) {
          const bytes = new Uint8Array(readFileSync(fullPath));
          return {
            fileName: safePptxFileName(spec.title),
            buffer: bytes,
            embeddedFigureCount: spec.embeddedFigureCount,
          };
        }
      }
    } else if (art.kind === 'walkthrough') {
      const wt = parseWalkthroughArtifact(art.markdown);
      if (wt) {
        spec = buildPresentationSpecFromWalkthrough(wt, themeOverride ?? 'academic');
      }
    }

    if (!spec) {
      // Fallback: wrap arbitrary Markdown artifact into clean content slides.
      const paragraphs = art.markdown
        .split(/\r?\n/)
        .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim())
        .filter((l) => l.length > 0 && !l.startsWith('<!--'))
        .slice(0, 12);
      spec = {
        version: 1,
        docId: art.docId,
        docTitle: this.store.getDocument(art.docId)?.title || art.docId,
        title: art.title,
        theme: themeOverride ?? 'academic',
        slides: [
          { index: 1, layout: 'title', title: art.title, bullets: [], citations: [] },
          {
            index: 2,
            layout: 'content',
            section: '核心内容',
            title: art.title,
            bullets: paragraphs.slice(0, 6),
            citations: art.citations,
          },
        ],
        embeddedFigureCount: 0,
        createdAt: art.updatedAt,
      };
    } else if (themeOverride) {
      spec = { ...spec, theme: themeOverride };
    }

    const activeSession = this.harness.getSession(art.docId);
    const lazyHolder: { source: Awaited<ReturnType<DocumentLoader['load']>> | null } = { source: null };
    try {
      const loadFigure = async (crop: FigureCropSpec) => {
        if (activeSession) {
          const img = await activeSession.previewPageImage(crop.pageIndex, crop.region);
          return {
            bytes: new Uint8Array(Buffer.from(img.data, 'base64')),
            mimeType: img.mimeType === 'image/jpeg' ? ('image/jpeg' as const) : ('image/png' as const),
          };
        }
        if (!lazyHolder.source && this.library) {
          const pdfBytes = this.library.readSourcePdf(art.docId);
          if (pdfBytes) {
            lazyHolder.source = await this.pdfLoader.load(pdfBytes, `${art.docId}.pdf`);
          }
        }
        if (lazyHolder.source?.previewPage) {
          const img = await lazyHolder.source.previewPage(crop.pageIndex, crop.region);
          return {
            bytes: new Uint8Array(Buffer.from(img.data, 'base64')),
            mimeType: img.mimeType === 'image/jpeg' ? ('image/jpeg' as const) : ('image/png' as const),
          };
        }
        return null;
      };

      const built = await renderPresentationAndBuildPptx(spec, loadFigure);
      return {
        fileName: safePptxFileName(spec.title),
        buffer: built.buffer,
        embeddedFigureCount: built.embeddedFigureCount,
      };
    } finally {
      if (lazyHolder.source) {
        await lazyHolder.source.close().catch(() => undefined);
      }
    }
  }

  private getObservationStore(docId: string, sessionId: string, maxInlineChars?: number): ObservationStore {
    let obs = this.sessionObservations.get(sessionId);
    if (!obs) {
      const diskDir = this.library ? join(this.library.docDir(docId), 'observations', sessionId) : undefined;
      obs = new ObservationStore({ diskDir, maxInlineChars });
      this.sessionObservations.set(sessionId, obs);
      while (this.sessionObservations.size > 24) {
        const oldest = this.sessionObservations.keys().next().value;
        if (!oldest) break;
        this.sessionObservations.delete(oldest);
      }
    }
    return obs;
  }

  cancelRun(runId: string): boolean {
    const controller = this.activeRuns.get(runId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  async run(request: AgentRunRequest, emit: (event: AgentEvent) => void): Promise<AgentMessage> {
    const session = this.harness.getSession(request.docId);
    if (!session) throw new Error(`文档尚未打开：${request.docId}`);

    let agentSession = this.store.getSession(request.sessionId);
    if (!agentSession) {
      agentSession = this.store.createSession(request.docId, request.prompt.slice(0, 28).trim() || '新对话');
    } else if (agentSession.messageCount === 0 && agentSession.title === '新对话') {
      const autoTitle = request.prompt.replace(/\s+/g, ' ').trim().slice(0, 32);
      if (autoTitle) {
        this.store.updateSessionTitle(agentSession.id, autoTitle);
        agentSession = this.store.getSession(agentSession.id)!;
      }
    }

    const runId = `run-${newId()}`;
    const controller = new AbortController();
    this.activeRuns.set(runId, controller);

    const history = this.store.listMessages(agentSession.id);
    const turnAttachmentIds = (request.attachmentIds ?? []).filter(Boolean);
    const userMessage = this.store.appendMessage({
      sessionId: agentSession.id,
      role: 'user',
      content: request.prompt,
      citations: request.currentPage !== undefined ? [request.currentPage] : [],
      attachmentIds: turnAttachmentIds,
    });
    emit({ type: 'run_start', runId, sessionId: agentSession.id, userMessage });

    const toolTraces: AgentToolTrace[] = [];
    const artifactIds: string[] = [];
    const evidenceMap = new Map<number, Set<EvidenceMethod>>();
    const sourceEvidenceMap = new Map<string, SourceEvidenceMapEntry>();

    const recordEvidence = (pageIndex: number, method: EvidenceMethod) => {
      let set = evidenceMap.get(pageIndex);
      if (!set) {
        set = new Set<EvidenceMethod>();
        evidenceMap.set(pageIndex, set);
      }
      set.add(method);
    };

    const recordSourceEvidence = (
      sourceId: string,
      label: string,
      kind: SourceEvidenceKind,
      method: SourceEvidenceMethod,
      url?: string,
    ) => {
      let entry = sourceEvidenceMap.get(sourceId);
      if (!entry) {
        entry = { label, kind, ...(url ? { url } : {}), methods: new Set<SourceEvidenceMethod>() };
        sourceEvidenceMap.set(sourceId, entry);
      } else if (url && !entry.url) {
        entry.url = url;
      }
      entry.methods.add(method);
    };

    try {
      // Detect explicit Skill activation via UI `skillId` or leading `/slash` command.
      const slashMatch = !request.skillId ? this.skills.detectExplicitSlashSkill(request.prompt) : null;
      const activeSkill: SkillDefinition | null = request.skillId
        ? (() => {
            const found = this.skills.getSkill(request.skillId);
            return found && found.enabled ? found : null;
          })()
        : (slashMatch?.skill ?? null);
      const effectivePrompt = slashMatch ? slashMatch.cleanedPrompt : request.prompt;
      this.store.memory.recordBehaviorEvent('agent:turns', session.info.title);
      if (activeSkill) {
        this.store.memory.recordBehaviorEvent(`skill:${activeSkill.id}`, activeSkill.name);
      }

      const driver = await this.harness.getModelDriver();
      if (driver instanceof FakeModelDriver) {
        const reply = await this.runSimulated(
          session,
          agentSession.id,
          { ...request, prompt: effectivePrompt },
          runId,
          emit,
          toolTraces,
          artifactIds,
          activeSkill,
        );
        const saved = this.store.appendMessage({
          sessionId: agentSession.id,
          role: 'assistant',
          content: reply,
          citations: extractCitationsFromText(reply, session.info.pageCount),
          evidencePages: evidenceMapToRecords(evidenceMap),
          evidenceSources: sourceEvidenceMapToRecords(sourceEvidenceMap),
          toolTraces,
          artifactIds,
        });
        const updatedSession = this.store.getSession(agentSession.id)!;
        emit({ type: 'run_done', runId, message: saved, session: updatedSession });
        return saved;
      }

      const budgets = computeAdaptiveBudgets(this.harness.getContextWindowTokens());
      const observationStore = this.getObservationStore(
        session.docId,
        agentSession.id,
        budgets.maxInlineToolChars,
      );
      const sessionAttachments = this.store.listAttachments(session.docId, agentSession.id);
      const memoryContext = this.store.memory.buildTurnMemoryContext(session.docId, effectivePrompt);
      const contextBanner = this.buildUserTurnContext(
        session,
        { ...request, prompt: effectivePrompt },
        sessionAttachments,
        turnAttachmentIds,
        memoryContext.text,
        activeSkill,
      );
      const compacted = compactConversationHistory(history, budgets.historyBudgetTokens);
      const webSearchEnabled = Boolean(request.webSearch);
      const searchConfig = this.harness.getSearchConfig();
      const configuredWebProvider = searchConfig?.webProvider ?? 'native';
      const nativeCapability = driver.nativeWebSearchCapability?.() ?? 'none';
      const useInlineNativeSearch =
        webSearchEnabled && configuredWebProvider === 'native' && nativeCapability === 'inline';

      // Avoid registering a duplicate custom `web_search` function when the provider
      // natively injects its own server-side `web_search` tool (e.g. OpenAI Responses / Anthropic / DeepSeek).
      const multiAgentEnabled = request.multiAgentMode !== 'off';
      const baseTools = [
        ...(request.disableVision ? AGENT_TOOLS.filter((t) => t.name !== 'inspect_page_image') : AGENT_TOOLS),
        CALCULATE_EXPRESSION_TOOL,
        ...(multiAgentEnabled ? MULTI_AGENT_TOOLS : []),
      ];
      const activeTools: Tool[] = webSearchEnabled
        ? useInlineNativeSearch
          ? [...baseTools, ...LITERATURE_TOOLS]
          : [...baseTools, ...LITERATURE_TOOLS, WEB_SEARCH_TOOL]
        : baseTools;

      // Prompt-Cache-Friendly immutable system prefix: static instructions + Tier 0
      // Skill Index + L0 Document Skeleton. Rolling summaries, recalled memories,
      // and active Tier 1 skill playbooks stay inside `messages` so server-side
      // Prefix Caching stays warm across turns on the same document.
      const baseSystem = [
        AGENT_SYSTEM_PROMPT,
        webSearchEnabled ? ONLINE_SEARCH_GUIDANCE : '',
        multiAgentEnabled ? MULTI_AGENT_GUIDANCE : '',
      ]
        .filter(Boolean)
        .join('');
      const tier0Skills = this.skills.buildTier0PromptCatalog();
      const pinnedSkeleton = buildPinnedDocumentSkeleton(session.info, session.getOutlineEntries());
      const pinnedSystem = [baseSystem, tier0Skills, pinnedSkeleton].filter(Boolean).join('\n\n');
      const pinnedPrefixTokens = estimateChars(pinnedSystem) + estimateChars(JSON.stringify(activeTools));

      const messages: Message[] = [];
      if (compacted.foldedSummary) {
        messages.push({
          role: 'user',
          timestamp: Date.now() - 2,
          content: `## 早期会话上下文滚动摘要\n${compacted.foldedSummary}`,
        });
        messages.push({
          role: 'assistant',
          api: 'openai-responses',
          provider: driver.provider,
          model: driver.model,
          timestamp: Date.now() - 1,
          stopReason: 'stop',
          content: [{ type: 'text', text: '已载入早期对话的已核验页码、外部来源与产物锚点，将继续围绕后续问题严格查证。' }],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        });
      }
      for (const m of compacted.recentMessages) {
        if (m.role === 'user') {
          messages.push({ role: 'user', timestamp: Date.parse(m.createdAt) || Date.now(), content: m.content });
        } else {
          messages.push({
            role: 'assistant',
            api: 'openai-responses',
            provider: driver.provider,
            model: driver.model,
            timestamp: Date.parse(m.createdAt) || Date.now(),
            stopReason: 'stop',
            content: [{ type: 'text', text: m.content }],
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          });
        }
      }

      // Directly inline up to 4 images uploaded with the current user turn so the VLM sees them on turn 0.
      const inlineImages: ImageContent[] = [];
      for (const attId of turnAttachmentIds) {
        if (inlineImages.length >= 4) break;
        const att = sessionAttachments.find((a) => a.id === attId) ?? this.store.getAttachment(attId);
        if (!att || att.kind !== 'image') continue;
        const bytes = this.readAttachmentBytes(att);
        if (!bytes) continue;
        inlineImages.push({ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: att.mimeType });
        recordSourceEvidence(att.id, att.fileName, 'attachment', 'image');
      }
      const userTurnContent: string | (TextContent | ImageContent)[] =
        inlineImages.length > 0 ? [{ type: 'text', text: contextBanner }, ...inlineImages] : contextBanner;
      messages.push({ role: 'user', timestamp: Date.now(), content: userTurnContent });

      let finalText = '';
      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let totalCacheReadTokens = 0;
      let totalPrunedToolOutputs = 0;
      let totalOffloadedObservations = 0;
      let executedTurns = 0;
      let completedWithFinalAnswer = false;
      let latestContextStats: AgentContextStats | undefined;
      const subagents: AgentSubagentRun[] = [];
      let subagentRuns = 0;
      let verifierRuns = 0;
      let cachedTocSummary = '';
      const effort = request.reasoningEffort ?? 'medium';
      const maxTurns = Math.max(1, Math.min(24, request.maxTurns ?? MAX_AGENT_TURNS));
      const resolvedWorkerDriver = multiAgentEnabled && this.workerDriverFactory
        ? await this.workerDriverFactory().catch(() => null)
        : null;

      const subagentContext = multiAgentEnabled
        ? {
            bridge: {
              runId,
              pageCount: session.info.pageCount,
              pinnedDocumentSkeleton: pinnedSkeleton,
              sharedTocContext: () => cachedTocSummary,
              parentTools: activeTools,
              driver,
              ...(resolvedWorkerDriver ? { workerDriver: resolvedWorkerDriver } : {}),
              contextWindowTokens: budgets.contextWindowTokens,
              reasoningEffort: effort,
              signal: controller.signal,
              emit,
              summarizeToolCall,
              executeReadOnlyTool: (toolName: string, toolArgs: Record<string, unknown>) =>
                this.executeTool(
                  session,
                  agentSession.id,
                  runId,
                  toolName,
                  toolArgs,
                  emit,
                  artifactIds,
                  recordEvidence,
                  recordSourceEvidence,
                  observationStore,
                  driver,
                  controller.signal,
                  undefined, // Strictly disable recursive orchestration inside workers
                  request.workspaceId,
                ),
              onSubagentRecorded: (run: AgentSubagentRun) => {
                subagents.push(run);
              },
            } satisfies SubagentRuntimeBridge,
            addTokens: (tok: { input: number; output: number; cacheRead: number }) => {
              totalInputTokens += tok.input;
              totalOutputTokens += tok.output;
              totalCacheReadTokens += tok.cacheRead;
            },
            recordDispatch: (count: number) => {
              subagentRuns += count;
            },
            recordVerifier: () => {
              verifierRuns += 1;
            },
          }
        : undefined;

      for (let turn = 0; turn < maxTurns; turn++) {
        executedTurns = turn + 1;
        if (controller.signal.aborted) throw new Error('已取消本次 Agent 运行');
        if (turn > 0) {
          const pruned = pruneStaleToolResults(messages, {
            keepRecentToolResults: 4,
            softTokenBudget: budgets.loopSoftWatermarkTokens,
            observationStore,
          });
          if (pruned.prunedCount > 0) {
            messages.splice(0, messages.length, ...pruned.messages);
            totalPrunedToolOutputs += pruned.prunedCount;
            totalOffloadedObservations += pruned.offloadedCount;
          }
        }
        let turnText = '';
        const result = await driver.call({
          system: pinnedSystem,
          user: '',
          messages,
          tools: activeTools,
          webSearch: useInlineNativeSearch ? 'auto' : false,
          reasoningEffort: effort,
          maxOutputTokens: 16_384,
          timeoutMs: 180_000,
          signal: controller.signal,
          onText: (delta) => {
            turnText += delta;
            emit({ type: 'text_delta', runId, delta });
          },
        });

        if (result.stopReason === 'aborted' || controller.signal.aborted) {
          throw new Error('已取消本次 Agent 运行');
        }
        if (result.stopReason === 'error') {
          throw new Error(result.error?.message ?? '模型调用失败');
        }

        totalInputTokens += result.inputTokens ?? 0;
        totalOutputTokens += result.outputTokens ?? 0;
        totalCacheReadTokens += result.cacheReadTokens ?? 0;
        const estimatedInputTokens =
          result.inputTokens > 0 ? result.inputTokens : pinnedPrefixTokens + estimateMessageTokens(messages);
        latestContextStats = {
          estimatedInputTokens,
          contextWindowTokens: budgets.contextWindowTokens,
          utilizationPct: Math.min(100, Math.round((estimatedInputTokens / budgets.contextWindowTokens) * 1000) / 10),
          cacheReadTokens: totalCacheReadTokens,
          offloadedObservations: totalOffloadedObservations,
          compactedMessages: compacted.foldedTurnCount,
          prunedToolOutputs: totalPrunedToolOutputs,
          pinnedPrefixTokens,
          totalInputTokens,
          totalOutputTokens,
          turns: executedTurns,
        };
        emit({ type: 'context_stats', runId, stats: latestContextStats });

        if (result.webSources?.length) {
          for (const src of result.webSources.slice(0, 12)) {
            recordSourceEvidence(src.url, src.title, 'web', 'web', src.url);
          }
        }

        const assistantMsg = result.assistant;
        const toolCalls = (assistantMsg?.content.filter((p): p is ToolCall => p.type === 'toolCall') ?? []);
        if (assistantMsg) messages.push(assistantMsg);

        if (toolCalls.length === 0) {
          finalText += turnText;
          completedWithFinalAnswer = true;
          break;
        }

        // If the model streamed intermediate commentary before calling tools, separate nicely.
        if (turnText.trim()) {
          finalText += turnText + '\n\n';
          emit({ type: 'text_delta', runId, delta: '\n\n' });
        }

        const runSingleToolCall = async (call: ToolCall): Promise<ToolResultMessage> => {
          if (controller.signal.aborted) throw new Error('已取消本次 Agent 运行');
          const args = (call.arguments ?? {}) as Record<string, unknown>;
          const trace: AgentToolTrace = {
            id: call.id || `tc-${newId()}`,
            name: call.name,
            args,
            status: 'running',
            summary: summarizeToolCall(call.name, args),
          };
          toolTraces.push(trace);
          emit({ type: 'tool_start', runId, trace: { ...trace } });

          const started = Date.now();
          let toolMessage: ToolResultMessage;
          try {
            const exec = await this.executeTool(
              session,
              agentSession.id,
              runId,
              call.name,
              args,
              emit,
              artifactIds,
              recordEvidence,
              recordSourceEvidence,
              observationStore,
              driver,
              controller.signal,
              subagentContext,
              request.workspaceId,
            );
            // Cache concise TOC from Lead's `get_document_overview` so spawned subagents skip redundant discovery.
            if (call.name === 'get_document_overview' && exec.content[0]?.type === 'text') {
              try {
                const parsed = JSON.parse(exec.content[0].text) as {
                  toc?: Array<{ level?: number; title?: string; page?: number }>;
                };
                if (Array.isArray(parsed.toc) && parsed.toc.length > 0) {
                  cachedTocSummary = parsed.toc
                    .slice(0, 60)
                    .map((e) => `p.${e.page ?? '?'}: ${String(e.title ?? '').trim()}`)
                    .join('\n');
                }
              } catch {
                // Ignore non-JSON overview text
              }
            }
            let finalContent = exec.content;
            let finalPreview = exec.preview;
            // Lossless offloading for oversized text tool outputs (excluding `read_observation` itself).
            if (
              call.name !== 'read_observation' &&
              exec.content.length === 1 &&
              exec.content[0]!.type === 'text'
            ) {
              const offloaded = observationStore.maybeOffload(call.name, exec.content[0]!.text, {
                maxInlineChars: budgets.maxInlineToolChars,
              });
              if (offloaded.offloaded && offloaded.refId) {
                totalOffloadedObservations++;
                finalContent = [{ type: 'text', text: offloaded.text }];
                finalPreview = `${exec.preview} · 已卸载至 ${offloaded.refId}`;
              }
            }
            trace.status = 'done';
            trace.durationMs = Date.now() - started;
            trace.resultPreview = finalPreview;
            toolMessage = {
              role: 'toolResult',
              toolCallId: call.id,
              toolName: call.name,
              timestamp: Date.now(),
              isError: false,
              content: finalContent,
            };
          } catch (error) {
            const msg = errorMessage(error);
            trace.status = 'error';
            trace.durationMs = Date.now() - started;
            trace.resultPreview = msg;
            toolMessage = {
              role: 'toolResult',
              toolCallId: call.id,
              toolName: call.name,
              timestamp: Date.now(),
              isError: true,
              content: [{ type: 'text', text: `Error: ${msg}` }],
            };
          }
          emit({ type: 'tool_end', runId, trace: { ...trace } });
          return toolMessage;
        };

        // Execute multi-call turns concurrently when every tool in the batch is read-only & parallel-safe;
        // preserve original toolCalls order when appending ToolResultMessages.
        const canRunBatchInParallel =
          toolCalls.length > 1 && toolCalls.every((c) => PARALLEL_SAFE_READ_TOOLS.has(c.name));
        if (canRunBatchInParallel) {
          const results = await Promise.all(toolCalls.map((call) => runSingleToolCall(call)));
          for (const tm of results) messages.push(tm);
        } else {
          for (const call of toolCalls) {
            messages.push(await runSingleToolCall(call));
          }
        }
      }

      // Mandatory Final Synthesis Turn: if the tool budget was exhausted right after
      // executing tools (no text-only final turn yet), run one tool-free synthesis call
      // so the user receives a grounded answer instead of a bare "已完成操作。".
      if (!completedWithFinalAnswer && !controller.signal.aborted && toolTraces.length > 0) {
        messages.push({
          role: 'user',
          timestamp: Date.now(),
          content:
            '工具调用轮次已达上限，无法继续调用工具。请立即基于以上工具返回的全部已核验原文、图表和证据，给出完整、准确的最终回答，并严格标注 [p.页码] 引用。',
        });
        let synthText = '';
        const synthRes = await driver.call({
          system: pinnedSystem,
          user: '',
          messages,
          tools: [],
          webSearch: false,
          reasoningEffort: effort,
          maxOutputTokens: 16_384,
          timeoutMs: 120_000,
          signal: controller.signal,
          onText: (delta) => {
            synthText += delta;
            emit({ type: 'text_delta', runId, delta });
          },
        });
        if (synthRes.stopReason !== 'error' && synthRes.stopReason !== 'aborted' && synthText.trim()) {
          executedTurns += 1;
          totalInputTokens += synthRes.inputTokens ?? 0;
          totalOutputTokens += synthRes.outputTokens ?? 0;
          totalCacheReadTokens += synthRes.cacheReadTokens ?? 0;
          finalText = finalText.trim() ? `${finalText.trim()}\n\n${synthText.trim()}` : synthText.trim();
        }
      }

      if (latestContextStats) {
        latestContextStats = {
          ...latestContextStats,
          cacheReadTokens: totalCacheReadTokens,
          totalInputTokens,
          totalOutputTokens,
          turns: executedTurns,
          offloadedObservations: totalOffloadedObservations,
          prunedToolOutputs: totalPrunedToolOutputs,
          ...(subagentRuns > 0 ? { subagentRuns } : {}),
          ...(verifierRuns > 0 ? { verifierRuns } : {}),
        };
      }
      const content = finalText.trim() || '已完成操作。';
      const citations = extractCitationsFromText(content, session.info.pageCount);
      const saved = this.store.appendMessage({
        sessionId: agentSession.id,
        role: 'assistant',
        content,
        citations,
        evidencePages: evidenceMapToRecords(evidenceMap),
        evidenceSources: sourceEvidenceMapToRecords(sourceEvidenceMap),
        contextStats: latestContextStats,
        ...(subagents.length > 0 ? { subagents } : {}),
        toolTraces,
        artifactIds,
      });
      const updatedSession = this.store.getSession(agentSession.id)!;
      emit({ type: 'run_done', runId, message: saved, session: updatedSession });
      return saved;
    } catch (error) {
      const msg = errorMessage(error);
      emit({ type: 'run_error', runId, message: msg });
      throw error;
    } finally {
      this.activeRuns.delete(runId);
    }
  }

  private buildUserTurnContext(
    session: DocumentSession,
    request: AgentRunRequest,
    sessionAttachments: readonly AgentAttachment[],
    turnAttachmentIds: readonly string[],
    memoryContextText = '',
    activeSkill: SkillDefinition | null = null,
  ): string {
    const stats = session.getStats();
    const lines = [
      `[文档上下文] 标题：《${session.info.title}》，共 ${stats.pageCount} 页（FTS5 全文索引 ${stats.indexedPages}/${stats.pageCount} 页，已解析 ${stats.analyzedPages} 页，已翻译 ${stats.translatedBlocks}/${stats.translatableBlocks} 段）。`,
    ];
    if (request.currentPage !== undefined) {
      lines.push(`[当前阅读位置] 第 ${request.currentPage + 1} 页。`);
    }
    if (request.workspaceId) {
      const ws = this.store.getResearchWorkspace(request.workspaceId);
      if (ws) {
        const members = ws.docIds
          .map((id) => this.store.getDocument(id))
          .filter((d): d is NonNullable<typeof d> => d !== null);
        const memberLines = members.map((d) => {
          const metaParts = [
            d.metadata?.authors?.slice(0, 2).join(', '),
            d.metadata?.year ? String(d.metadata.year) : undefined,
            d.metadata?.venue,
            `${d.pageCount}p`,
          ].filter(Boolean);
          return `- docId=${d.docId} | 《${d.title}》 (${metaParts.join(' · ')})`;
        });
        lines.push(
          `[当前激活的多论文研究专题工作区：${ws.title}]\n` +
            (ws.researchQuestion ? `核心研究问题：${ws.researchQuestion}\n` : '') +
            `专题包含 ${members.length} 篇本地文献（请用 search_workspace_papers / read_attachment / inspect_attachment 联合取证，并在引用跨文档页码时使用 [doc:<docId> p.N] 格式）：\n` +
            memberLines.join('\n'),
        );
      }
    }
    if (memoryContextText) {
      lines.push(memoryContextText);
    }
    if (activeSkill) {
      lines.push(
        `[已激活领域技能（Progressive Disclosure · Tier 1）：${activeSkill.name} (${activeSkill.slashCommand}) — 请严格遵循以下 SOP 执行]\n${activeSkill.instructions}`,
      );
    }
    if (request.selection?.text) {
      const pageLabel = request.selection.pageIndex !== undefined ? `（第 ${request.selection.pageIndex + 1} 页` : '';
      const nodeLabel = request.selection.nodeId ? `，nodeId=${request.selection.nodeId}` : '';
      const close = pageLabel || nodeLabel ? `${pageLabel}${nodeLabel}）` : '';
      lines.push(`[用户选中的片段${close}]\n"""\n${request.selection.text.slice(0, 2000)}\n"""`);
    }
    if (sessionAttachments.length > 0) {
      const turnSet = new Set(turnAttachmentIds);
      const attLines = sessionAttachments.slice(-15).map((a) => {
        const tag = turnSet.has(a.id) ? '【本轮新上传】' : '';
        const colInfo =
          a.kind === 'table' && a.summary.columns?.length
            ? ` | SQL列: ${a.summary.columns.map((c) => `${c.sqlName}(${c.type})`).join(', ')}`
            : '';
        return `- ${tag}${a.id} | ${a.fileName} (${a.kind}): ${a.summary.preview}${colInfo}`;
      });
      lines.push(`[本会话已上传的补充文件（可用 query_attachment_table / search_attachment / read_attachment / inspect_attachment 精准查证）]\n${attLines.join('\n')}`);
    }
    lines.push(`[用户问题/指令]\n${request.prompt}`);
    return lines.join('\n\n');
  }

  private readAttachmentBytes(att: AgentAttachment): Uint8Array | null {
    if (!this.library) return null;
    return this.library.readAttachmentFile(att.docId, att.filePath);
  }

  private async ensureExternalPdfIndexed(
    pdfBytes: Uint8Array,
    indexPath: string,
    fileName = 'document.pdf',
  ): Promise<{ idx: SearchIndex; pageCount: number }> {
    const idx = SearchIndex.open(indexPath);
    const existingCount = idx.indexedCount();
    if (existingCount > 0) {
      return { idx, pageCount: existingCount };
    }
    const source = await this.pdfLoader.load(pdfBytes, fileName);
    try {
      const pageCount = source.pages.length;
      const limit = Math.min(pageCount, 1200);
      const batch: Array<{ pageIndex: number; heading: string; text: string }> = [];
      for (let p = 0; p < limit; p++) {
        const text = source.extractPageText ? await source.extractPageText(p).catch(() => '') : '';
        const heading = (source.nativeOutline ?? [])
          .filter((e) => e.pageIndex === p)
          .map((e) => e.title)
          .join(' · ');
        batch.push({ pageIndex: p, heading, text });
        if (batch.length >= 64) {
          idx.indexPages(batch);
          batch.length = 0;
        }
      }
      if (batch.length > 0) idx.indexPages(batch);
      return { idx, pageCount };
    } finally {
      await source.close();
    }
  }

  private async executeTool(
    session: DocumentSession,
    sessionId: string,
    runId: string,
    name: string,
    args: Record<string, unknown>,
    emit: (event: AgentEvent) => void,
    artifactIds: string[],
    recordEvidence: (pageIndex: number, method: EvidenceMethod) => void,
    recordSourceEvidence: (
      sourceId: string,
      label: string,
      kind: SourceEvidenceKind,
      method: SourceEvidenceMethod,
      url?: string,
    ) => void,
    observationStore: ObservationStore,
    driver?: ModelDriver,
    signal?: AbortSignal,
    subagentContext?: {
      bridge: SubagentRuntimeBridge;
      addTokens: (tok: { input: number; output: number; cacheRead: number }) => void;
      recordDispatch: (count: number) => void;
      recordVerifier: () => void;
    },
    activeWorkspaceId?: string,
  ): Promise<{ preview: string; content: ToolResultMessage['content'] }> {
    const pageCount = session.info.pageCount;

    switch (name) {
      case 'get_document_overview': {
        const tocLimit = Math.max(10, Math.min(250, Number(args.tocLimit ?? 120)));
        const filter = typeof args.tocFilter === 'string' ? args.tocFilter.trim().toLowerCase() : '';
        let outlineSource: 'native' | 'inferred' = 'native';
        let rawOutline = session.getOutlineEntries();
        if (rawOutline.length < 3) {
          const inferred = await session.getInferredOutlineEntries(Math.max(160, tocLimit));
          if (inferred.length > rawOutline.length) {
            rawOutline = inferred;
            outlineSource = 'inferred';
          }
        }
        const stats = session.getStats();
        let toc = rawOutline.map((e) => ({
          title: e.title,
          level: e.level,
          page: e.pageIndex + 1,
        }));
        if (filter) toc = toc.filter((e) => e.title.toLowerCase().includes(filter));
        const totalToc = toc.length;
        const artifacts = this.store.listArtifacts(session.docId).slice(0, 20).map((a) => ({
          id: a.id,
          title: a.title,
          kind: a.kind,
          citations: a.citations.map((p) => p + 1),
        }));
        const payload = {
          title: session.info.title,
          pageCount: stats.pageCount,
          indexedPages: stats.indexedPages,
          ftsReady: stats.indexedPages >= stats.pageCount,
          analyzedPages: stats.analyzedPages,
          translatedBlocks: stats.translatedBlocks,
          translatableBlocks: stats.translatableBlocks,
          glossaryCount: session.getGlossary().length,
          glossary: session.getGlossary().slice(0, 50).map((g) => ({ source: g.source, target: g.target })),
          artifacts,
          tocSource: outlineSource,
          tocTotal: totalToc,
          toc: toc.slice(0, tocLimit),
        };
        return {
          preview: `${stats.pageCount} 页 · FTS5 ${stats.indexedPages}/${stats.pageCount} · ${totalToc} 条${outlineSource === 'inferred' ? '推断' : ''}目录`,
          content: [{ type: 'text', text: JSON.stringify(payload) }],
        };
      }

      case 'search_document': {
        const query = String(args.query ?? '').trim();
        const maxResults = Math.max(1, Math.min(40, Number(args.maxResults ?? 15)));
        const mode = args.mode === 'exact' || args.mode === 'symbol' ? args.mode : 'auto';
        const startPage =
          args.startPage !== undefined ? Math.max(0, Math.min(pageCount - 1, Math.trunc(Number(args.startPage)) - 1)) : undefined;
        const endPage =
          args.endPage !== undefined ? Math.max(0, Math.min(pageCount - 1, Math.trunc(Number(args.endPage)) - 1)) : undefined;
        const facets = Array.isArray(args.facets)
          ? args.facets.map((f) => String(f ?? '').trim()).filter(Boolean).slice(0, 4)
          : undefined;
        const res = await session.searchDocument(query, {
          mode,
          startPage,
          endPage,
          maxResults,
          ...(facets && facets.length > 0 ? { facets } : {}),
        });
        const formatted = {
          query: res.query,
          mode: res.mode,
          indexedPages: res.ftsIndexed,
          totalPages: res.totalPages,
          truncated: res.truncated,
          matches: res.matches.map((m) => ({
            page: m.pageIndex + 1,
            heading: m.heading || undefined,
            matchCount: m.matchCount,
            ...('coveredFacets' in m && Array.isArray((m as { coveredFacets?: string[] }).coveredFacets)
              ? { coveredFacets: (m as { coveredFacets?: string[] }).coveredFacets }
              : {}),
            snippet: m.snippet,
          })),
        };
        return {
          preview: `命中 ${res.matches.length} 页（FTS5 索引 ${res.ftsIndexed}/${res.totalPages} 页）`,
          content: [{ type: 'text', text: JSON.stringify(formatted) }],
        };
      }

      case 'lookup_symbol': {
        const symbol = String(args.symbol ?? '').trim();
        const maxResults = Math.max(1, Math.min(50, Number(args.maxResults ?? 25)));
        const startPage =
          args.startPage !== undefined ? Math.max(0, Math.min(pageCount - 1, Math.trunc(Number(args.startPage)) - 1)) : undefined;
        const endPage =
          args.endPage !== undefined ? Math.max(0, Math.min(pageCount - 1, Math.trunc(Number(args.endPage)) - 1)) : undefined;
        const res = await session.lookupSymbol(symbol, maxResults, startPage, endPage);
        const formatted = {
          symbol: res.symbol,
          indexedPages: res.indexedPages,
          totalPages: res.totalPages,
          hits: res.hits.map((h) => ({
            symbol: h.symbol,
            page: h.pageIndex + 1,
            kind: h.kind,
            context: h.context,
          })),
        };
        return {
          preview: `符号命中 ${res.hits.length} 处（覆盖 ${res.indexedPages}/${res.totalPages} 页）`,
          content: [{ type: 'text', text: JSON.stringify(formatted) }],
        };
      }

      case 'read_pages': {
        const startPage = Math.max(1, Math.min(pageCount, Math.trunc(Number(args.startPage ?? 1))));
        const requestedEnd = args.endPage !== undefined ? Math.trunc(Number(args.endPage)) : startPage;
        const endPage = Math.max(startPage, Math.min(pageCount, startPage + MAX_READ_PAGES_PER_CALL - 1, requestedEnd));
        const includeTranslations = args.includeTranslations !== false;
        const parts: string[] = [];
        let totalChars = 0;

        for (let p = startPage; p <= endPage; p++) {
          const pageIndex = p - 1;
          const blocks = await session.ensurePageAnalyzed(pageIndex);
          recordEvidence(pageIndex, 'read');
          const pageLines: string[] = [`=== Page [p.${p}] (${blocks.length} blocks) ===`];
          for (const b of blocks) {
            if (b.kind === 'header' || b.kind === 'footer') continue;
            const zh = includeTranslations ? session.getTranslationText(b.id) : null;
            const entry = zh
              ? `[${b.kind} id=${b.id}]\nEN: ${b.sourceText}\nZH: ${zh}`
              : `[${b.kind} id=${b.id}]\n${b.sourceText}`;
            if (totalChars + entry.length > MAX_PAGE_TEXT_CHARS) {
              pageLines.push('...(content truncated for context budget; request a narrower page range if needed)');
              break;
            }
            totalChars += entry.length;
            pageLines.push(entry);
          }
          parts.push(pageLines.join('\n'));
        }

        if (endPage < pageCount) {
          parts.push(`[Continuity hint] Next page is [p.${endPage + 1}] of ${pageCount}. If a table or register bitfield continues across the page break, call read_pages for [p.${endPage + 1}].`);
        }

        return {
          preview: startPage === endPage ? `已读取第 ${startPage} 页` : `已读取第 ${startPage}–${endPage} 页`,
          content: [{ type: 'text', text: parts.join('\n\n') }],
        };
      }

      case 'inspect_page_image': {
        const page = Math.max(1, Math.min(pageCount, Math.trunc(Number(args.page ?? 1))));
        const region =
          Array.isArray(args.region) && args.region.length === 4
            ? (args.region.map(Number) as [number, number, number, number])
            : undefined;
        const img = await session.previewPageImage(page - 1, region);
        recordEvidence(page - 1, 'image');
        return {
          preview: region ? `已渲染第 ${page} 页局部高清图` : `已渲染第 ${page} 页高清图`,
          content: [
            {
              type: 'text',
              text: region
                ? `High-resolution crop of [p.${page}] region=${JSON.stringify(region)}.`
                : `High-resolution image of [p.${page}].`,
            },
            { type: 'image', data: img.data, mimeType: img.mimeType },
          ],
        };
      }

      case 'verify_quote': {
        const page = Math.max(1, Math.min(pageCount, Math.trunc(Number(args.page ?? 1))));
        const phrase = String(args.phrase ?? '').trim();
        const res = await session.verifyQuote(page - 1, phrase);
        if (res.found) recordEvidence(page - 1, 'verify');
        return {
          preview: res.found ? `✓ 第 ${page} 页核验通过` : `✗ 第 ${page} 页未找到该字面`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                found: res.found,
                page,
                phrase,
                exactLine: res.exactLine ?? null,
              }),
            },
          ],
        };
      }

      case 'translate_pages': {
        const rawPages = Array.isArray(args.pages) ? args.pages.map((n) => Math.trunc(Number(n))) : [];
        const indices = rawPages.filter((n) => n >= 1 && n <= pageCount).slice(0, MAX_TRANSLATE_PAGES_PER_CALL).map((n) => n - 1);
        const res = await session.translatePages(indices, 'visible');
        const humanPages = res.pageIndices.map((i) => i + 1);
        return {
          preview: `已提交 ${res.queued} 段翻译（第 ${humanPages.join(', ')} 页，已有 ${res.alreadyTranslated} 段）`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                pages: humanPages,
                queuedBlocks: res.queued,
                alreadyTranslatedBlocks: res.alreadyTranslated,
                note: 'Translation jobs are now streaming live into the reader pane.',
              }),
            },
          ],
        };
      }

      case 'transcribe_scanned_page': {
        const page = Math.max(1, Math.min(pageCount, Math.trunc(Number(args.page ?? 1))));
        const autoTranslate = Boolean(args.autoTranslate);
        const res = await session.transcribePageWithVlm(page - 1, { autoTranslate });
        return {
          preview: `第 ${page} 页视觉转录完成（${res.blocks.length} 个结构块）`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                page,
                blockCount: res.blocks.length,
                translatedQueued: res.translatedQueued,
                textPreview: res.blocks.map((b) => `[${b.kind}] ${b.sourceText}`).join('\n').slice(0, 2400),
              }),
            },
          ],
        };
      }

      case 'retranslate_block': {
        const nodeId = String(args.nodeId ?? '').trim();
        if (!nodeId || !session.getBlock(nodeId)) throw new Error(`找不到段落 nodeId=${nodeId}`);
        session.retranslate(nodeId);
        return {
          preview: `已触发重译段落 ${nodeId.slice(0, 10)}`,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, nodeId }) }],
        };
      }

      case 'upsert_glossary': {
        const entries = Array.isArray(args.entries) ? (args.entries as Array<{ source?: string; target?: string }>) : [];
        const existing = session.getGlossary();
        let savedCount = 0;
        for (const item of entries) {
          const source = String(item.source ?? '').trim();
          const target = String(item.target ?? '').trim();
          if (!source || !target) continue;
          const match = existing.find((g) => g.source.toLowerCase() === source.toLowerCase());
          session.saveGlossaryEntry({ id: match?.id ?? newId(), source, target });
          savedCount++;
        }
        return {
          preview: `已保存 ${savedCount} 条专业术语`,
          content: [{ type: 'text', text: JSON.stringify({ savedCount }) }],
        };
      }

      case 'create_artifact': {
        const title = String(args.title ?? '').trim() || '文档产物';
        const kind = (['summary', 'table', 'comparison', 'glossary', 'notes', 'analysis'].includes(String(args.kind))
          ? String(args.kind)
          : 'notes') as AgentArtifactKind;
        const markdown = String(args.markdown ?? '').trim();
        if (!markdown) throw new Error('Artifact markdown 内容不能为空');
        const explicitCitations = Array.isArray(args.citations)
          ? args.citations.map((n) => Math.trunc(Number(n)) - 1).filter((p) => p >= 0 && p < pageCount)
          : [];
        const inferredCitations = extractCitationsFromText(markdown, pageCount);
        const artifact: AgentArtifact = this.store.saveArtifact({
          id: typeof args.artifactId === 'string' && args.artifactId.trim() ? args.artifactId.trim() : undefined,
          docId: session.docId,
          sessionId,
          title,
          kind,
          markdown,
          citations: [...new Set([...explicitCitations, ...inferredCitations])].sort((a, b) => a - b),
        });
        if (!artifactIds.includes(artifact.id)) artifactIds.push(artifact.id);
        emit({ type: 'artifact_saved', runId, artifact });
        return {
          preview: `已保存产物《${artifact.title}》`,
          content: [{ type: 'text', text: JSON.stringify({ artifactId: artifact.id, title: artifact.title, kind: artifact.kind }) }],
        };
      }

      case 'navigate_to_page': {
        const page = Math.max(1, Math.min(pageCount, Math.trunc(Number(args.page ?? 1))));
        const pageIndex = page - 1;
        session.prioritizePage(pageIndex);
        emit({ type: 'navigate', runId, pageIndex });
        return {
          preview: `已将阅读器跳转至第 ${page} 页`,
          content: [{ type: 'text', text: JSON.stringify({ navigatedToPage: page }) }],
        };
      }

      case 'list_project_sources': {
        const attachments = this.store.listAttachments(session.docId, sessionId).map((a) => ({
          id: a.id,
          fileName: a.fileName,
          kind: a.kind,
          sizeBytes: a.sizeBytes,
          summary: a.summary,
        }));
        const otherDocs = this.store
          .listWorkspaceTree()
          .filter((d) => d.docId !== session.docId)
          .slice(0, 30)
          .map((d) => ({
            docId: d.docId,
            title: d.title,
            fileName: d.fileName,
            pageCount: d.pageCount,
          }));
        return {
          preview: `${attachments.length} 份会话附件 · ${otherDocs.length} 份库内其他 PDF`,
          content: [{ type: 'text', text: JSON.stringify({ currentDocId: session.docId, attachments, libraryDocuments: otherDocs }) }],
        };
      }

      case 'search_workspace_papers': {
        const query = String(args.query ?? '').trim();
        const mode = args.mode === 'exact' || args.mode === 'symbol' ? args.mode : 'auto';
        const maxPerDoc = Math.max(1, Math.min(8, Math.trunc(Number(args.maxPerDoc ?? 3))));
        if (!query) throw new Error('query 不能为空');
        if (!this.library) throw new Error('当前引擎未挂载本地托管文档库');

        let targetDocIds: string[] = Array.isArray(args.docIds)
          ? args.docIds.map((d) => String(d).trim()).filter(Boolean)
          : [];
        if (targetDocIds.length === 0 && activeWorkspaceId) {
          const ws = this.store.getResearchWorkspace(activeWorkspaceId);
          if (ws) targetDocIds = [...ws.docIds];
        }
        // Ensure every target PDF has a search index ready so newly imported papers are searchable immediately.
        for (const tid of targetDocIds.slice(0, 12)) {
          const idxPath = this.library.searchIndexPath(tid);
          const doc = this.store.getDocument(tid);
          if (!doc) continue;
          const bytes = this.library.readSourcePdf(tid);
          if (bytes) {
            const { idx } = await this.ensureExternalPdfIndexed(bytes, idxPath, doc.fileName);
            idx.close();
          }
        }
        const result = await this.library.searchLibraryHybrid(query, {
          mode,
          maxPerDoc,
          maxResults: Math.min(40, Math.max(12, targetDocIds.length * maxPerDoc || 24)),
          ...(targetDocIds.length > 0 ? { docIds: targetDocIds } : {}),
          embeddingProvider: this.harness.getEmbeddingProvider(),
        });
        for (const m of result.matches) {
          if (m.docId !== session.docId) {
            recordSourceEvidence(m.docId, m.title, 'document', 'search');
          }
        }
        return {
          preview: `跨 ${result.indexedDocs} 篇文献命中 ${result.matches.length} 处${result.usedVector ? '（含语义向量）' : ''}`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                query: result.query,
                usedVector: Boolean(result.usedVector),
                indexedDocs: result.indexedDocs,
                totalDocs: result.totalDocs,
                matches: result.matches.map((m) => ({
                  docId: m.docId,
                  title: m.title,
                  page: m.pageIndex + 1,
                  citationTag: `[doc:${m.docId} p.${m.pageIndex + 1}]`,
                  heading: m.heading || undefined,
                  matchedVia: m.matchedVia ?? 'lexical',
                  snippet: m.snippet,
                })),
              }),
            },
          ],
        };
      }

      case 'search_attachment': {
        const sourceId = String(args.sourceId ?? '').trim();
        const query = String(args.query ?? '').trim();
        const maxResults = Math.max(1, Math.min(40, Number(args.maxResults ?? 15)));
        const mode = args.mode === 'exact' || args.mode === 'symbol' ? args.mode : 'auto';
        if (!sourceId || !query) throw new Error('sourceId 和 query 不能为空');

        const att = this.store.getAttachment(sourceId);
        if (att) {
          const bytes = this.readAttachmentBytes(att);
          if (!bytes) throw new Error(`找不到附件文件：${att.fileName}`);
          recordSourceEvidence(att.id, att.fileName, 'attachment', 'search');

          if (att.kind === 'pdf') {
            const idxPath = this.library ? this.library.attachmentSearchIndexPath(att.docId, att.id) : ':memory:';
            const { idx, pageCount: totalPages } = await this.ensureExternalPdfIndexed(bytes, idxPath);
            try {
              const hits = idx.search(query, { mode, maxResults });
              return {
                preview: `在 ${att.fileName} 命中 ${hits.length} 页`,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      sourceId: att.id,
                      fileName: att.fileName,
                      kind: 'pdf',
                      totalPages,
                      matches: hits.map((m) => ({ page: m.pageIndex + 1, heading: m.heading || undefined, snippet: m.snippet })),
                    }),
                  },
                ],
              };
            } finally {
              idx.close();
            }
          }

          if (att.kind === 'table') {
            const res = queryTabularAttachment(bytes, att.fileName, { search: query, limit: maxResults });
            return {
              preview: `在表格 ${att.fileName} 命中 ${res.returnedRows} 行`,
              content: [{ type: 'text', text: JSON.stringify({ sourceId: att.id, fileName: att.fileName, ...res }) }],
            };
          }

          if (att.kind === 'image') {
            return {
              preview: `${att.fileName} 是图像文件，请调用 inspect_attachment 直接看图`,
              content: [{ type: 'text', text: JSON.stringify({ sourceId: att.id, fileName: att.fileName, note: 'Image attachment — use inspect_attachment to inspect pixels.' }) }],
            };
          }

          const text = extractAttachmentText(bytes, att.fileName, att.kind);
          const hits = searchTextLines(text, query, maxResults);
          return {
            preview: `在 ${att.fileName} 命中 ${hits.length} 行`,
            content: [{ type: 'text', text: JSON.stringify({ sourceId: att.id, fileName: att.fileName, kind: att.kind, matches: hits }) }],
          };
        }

        // Otherwise check if `sourceId` refers to another PDF in the Managed Library!
        const otherDoc = this.store.getDocument(sourceId);
        if (otherDoc && this.library) {
          const pdfBytes = this.library.readSourcePdf(otherDoc.docId);
          const idxPath = this.library.searchIndexPath(otherDoc.docId);
          if (!pdfBytes && !existsSync(idxPath)) throw new Error(`找不到库文档：${sourceId}`);
          recordSourceEvidence(otherDoc.docId, otherDoc.title, 'document', 'search');
          const { idx, pageCount: totalPages } = pdfBytes
            ? await this.ensureExternalPdfIndexed(pdfBytes, idxPath)
            : { idx: SearchIndex.open(idxPath), pageCount: otherDoc.pageCount };
          try {
            const hits = idx.search(query, { mode, maxResults });
            return {
              preview: `在《${otherDoc.title}》命中 ${hits.length} 页`,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    sourceId: otherDoc.docId,
                    title: otherDoc.title,
                    fileName: otherDoc.fileName,
                    kind: 'document',
                    totalPages,
                    matches: hits.map((m) => ({ page: m.pageIndex + 1, heading: m.heading || undefined, snippet: m.snippet })),
                  }),
                },
              ],
            };
          } finally {
            idx.close();
          }
        }

        throw new Error(`找不到指定附件或文档：${sourceId}`);
      }

      case 'read_attachment': {
        const sourceId = String(args.sourceId ?? '').trim();
        if (!sourceId) throw new Error('sourceId 不能为空');

        const att = this.store.getAttachment(sourceId);
        if (att) {
          const bytes = this.readAttachmentBytes(att);
          if (!bytes) throw new Error(`找不到附件文件：${att.fileName}`);
          recordSourceEvidence(att.id, att.fileName, 'attachment', 'read');

          if (att.kind === 'pdf') {
            const idxPath = this.library ? this.library.attachmentSearchIndexPath(att.docId, att.id) : ':memory:';
            const { idx, pageCount: totalPages } = await this.ensureExternalPdfIndexed(bytes, idxPath);
            try {
              const s = Math.max(1, Math.min(totalPages || 1, Math.trunc(Number(args.startPage ?? 1))));
              const e = Math.max(s, Math.min(totalPages || 1, s + MAX_READ_PAGES_PER_CALL - 1, Math.trunc(Number(args.endPage ?? s))));
              const pagesOut: string[] = [];
              for (let p = s; p <= e; p++) {
                const body = (idx.getPageContent(p - 1) ?? '').slice(0, 6000);
                pagesOut.push(`=== ${att.fileName} [p.${p}] ===\n${body}`);
              }
              return {
                preview: `已读取 ${att.fileName} 第 ${s === e ? s : `${s}–${e}`} 页`,
                content: [{ type: 'text', text: pagesOut.join('\n\n') }],
              };
            } finally {
              idx.close();
            }
          }

          if (att.kind === 'table') {
            const res = queryTabularAttachment(bytes, att.fileName, { limit: 30 });
            return {
              preview: `已预览表格 ${att.fileName} 前 ${res.returnedRows}/${res.totalRows} 行`,
              content: [{ type: 'text', text: JSON.stringify({ sourceId: att.id, fileName: att.fileName, ...res }) }],
            };
          }

          if (att.kind === 'image') {
            return {
              preview: `${att.fileName} 是图像，请调用 inspect_attachment 查看`,
              content: [{ type: 'text', text: JSON.stringify({ sourceId: att.id, fileName: att.fileName, summary: att.summary }) }],
            };
          }

          if (att.kind === 'office' && extname(att.fileName).toLowerCase() === '.pptx') {
            const { slides } = extractPptxSlides(bytes);
            const total = slides.length;
            const s = Math.max(1, Math.min(total || 1, Math.trunc(Number(args.startPage ?? 1))));
            const e = Math.max(s, Math.min(total || 1, s + 4, Math.trunc(Number(args.endPage ?? s + 2))));
            const text = slides
              .slice(s - 1, e)
              .map((sl) => `=== ${att.fileName} [Slide ${sl.slide}/${total}] ===\n${sl.text}`)
              .join('\n\n');
            return {
              preview: `已读取 ${att.fileName} 第 ${s}–${e} 页幻灯片`,
              content: [{ type: 'text', text }],
            };
          }

          const rawText = extractAttachmentText(bytes, att.fileName, att.kind);
          if (typeof args.jsonPath === 'string' && args.jsonPath.trim() && extname(att.fileName).toLowerCase() === '.json') {
            const res = queryJsonPath(rawText, args.jsonPath);
            const serialized = JSON.stringify(res, null, 2).slice(0, 14_000);
            return {
              preview: res.found ? `已读取 ${att.fileName} → ${args.jsonPath}` : `路径不存在：${args.jsonPath}`,
              content: [{ type: 'text', text: serialized }],
            };
          }

          const startLine = Math.max(1, Math.trunc(Number(args.startLine ?? 1)));
          const endLine = args.endLine !== undefined ? Math.trunc(Number(args.endLine)) : undefined;
          const slice = readTextLineRange(rawText, startLine, endLine);
          return {
            preview: `已读取 ${att.fileName} L${slice.startLine}–L${slice.endLine}（共 ${slice.totalLines} 行）`,
            content: [
              {
                type: 'text',
                text: `=== ${att.fileName} (L${slice.startLine}–L${slice.endLine} / ${slice.totalLines}) ===\n${slice.content}`,
              },
            ],
          };
        }

        // Other managed PDF in the library
        const otherDoc = this.store.getDocument(sourceId);
        if (otherDoc && this.library) {
          const pdfBytes = this.library.readSourcePdf(otherDoc.docId);
          const idxPath = this.library.searchIndexPath(otherDoc.docId);
          if (!pdfBytes && !existsSync(idxPath)) throw new Error(`找不到库文档：${sourceId}`);
          recordSourceEvidence(otherDoc.docId, otherDoc.title, 'document', 'read');
          const { idx, pageCount: totalPages } = pdfBytes
            ? await this.ensureExternalPdfIndexed(pdfBytes, idxPath)
            : { idx: SearchIndex.open(idxPath), pageCount: otherDoc.pageCount };
          try {
            const s = Math.max(1, Math.min(totalPages || 1, Math.trunc(Number(args.startPage ?? 1))));
            const e = Math.max(s, Math.min(totalPages || 1, s + MAX_READ_PAGES_PER_CALL - 1, Math.trunc(Number(args.endPage ?? s))));
            const pagesOut: string[] = [];
            for (let p = s; p <= e; p++) {
              const body = (idx.getPageContent(p - 1) ?? '').slice(0, 6000);
              pagesOut.push(`=== ${otherDoc.title} [p.${p}] ===\n${body}`);
            }
            return {
              preview: `已读取《${otherDoc.title}》第 ${s === e ? s : `${s}–${e}`} 页`,
              content: [{ type: 'text', text: pagesOut.join('\n\n') }],
            };
          } finally {
            idx.close();
          }
        }

        throw new Error(`找不到指定附件或文档：${sourceId}`);
      }

      case 'query_attachment_table': {
        const attachmentId = String(args.attachmentId ?? '').trim();
        const att = this.store.getAttachment(attachmentId);
        if (!att) throw new Error(`找不到表格附件：${attachmentId}`);
        if (att.kind !== 'table') throw new Error(`${att.fileName} 不是表格文件（支持 CSV/TSV/XLSX）`);
        const bytes = this.readAttachmentBytes(att);
        if (!bytes) throw new Error(`附件文件缺失：${att.fileName}`);
        const result = queryTabularAttachment(bytes, att.fileName, {
          sheet: typeof args.sheet === 'string' ? args.sheet : undefined,
          sql: typeof args.sql === 'string' ? args.sql : undefined,
          search: typeof args.search === 'string' ? args.search : undefined,
          limit: args.limit !== undefined ? Number(args.limit) : undefined,
        });
        recordSourceEvidence(att.id, att.fileName, 'attachment', 'sql');
        return {
          preview: `${att.fileName} 返回 ${result.returnedRows}/${result.totalRows} 行`,
          content: [{ type: 'text', text: JSON.stringify({ attachmentId: att.id, fileName: att.fileName, ...result }) }],
        };
      }

      case 'inspect_attachment': {
        const sourceId = String(args.sourceId ?? '').trim();
        if (!sourceId) throw new Error('sourceId 不能为空');
        const att = this.store.getAttachment(sourceId);
        if (att) {
          const bytes = this.readAttachmentBytes(att);
          if (!bytes) throw new Error(`找不到附件文件：${att.fileName}`);

          if (att.kind === 'image') {
            recordSourceEvidence(att.id, att.fileName, 'attachment', 'image');
            return {
              preview: `已加载上传图片 ${att.fileName}`,
              content: [
                { type: 'text', text: `Uploaded image attachment "${att.fileName}" (${att.summary.preview}).` },
                { type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: att.mimeType },
              ],
            };
          }

          if (att.kind === 'office' && typeof args.embeddedImage === 'string' && args.embeddedImage.trim()) {
            const imgName = args.embeddedImage.trim();
            const zip = readZipEntries(bytes);
            const entry = zip.get(`word/media/${imgName}`) ?? zip.get(`ppt/media/${imgName}`);
            if (!entry) throw new Error(`找不到内嵌图像：${imgName}`);
            const { mimeType } = classifyAttachment(imgName);
            recordSourceEvidence(att.id, att.fileName, 'attachment', 'image');
            return {
              preview: `已加载 ${att.fileName} 内嵌图 ${imgName}`,
              content: [
                { type: 'text', text: `Embedded image "${imgName}" inside "${att.fileName}".` },
                { type: 'image', data: Buffer.from(entry).toString('base64'), mimeType },
              ],
            };
          }

          if (att.kind === 'pdf') {
            const source = await this.pdfLoader.load(bytes, att.fileName);
            try {
              const page = Math.max(1, Math.min(source.pages.length || 1, Math.trunc(Number(args.page ?? 1))));
              const region =
                Array.isArray(args.region) && args.region.length === 4
                  ? (args.region.map(Number) as [number, number, number, number])
                  : undefined;
              if (!source.previewPage) throw new Error('当前环境不支持渲染参考 PDF 页面截图');
              const img = await source.previewPage(page - 1, region);
              recordSourceEvidence(att.id, att.fileName, 'attachment', 'image');
              return {
                preview: `已高清渲染 ${att.fileName} 第 ${page} 页`,
                content: [
                  { type: 'text', text: `High-resolution image of attachment "${att.fileName}" [p.${page}].` },
                  { type: 'image', data: img.data, mimeType: img.mimeType },
                ],
              };
            } finally {
              await source.close();
            }
          }

          throw new Error(`${att.fileName} 不支持视觉看图，请使用 read_attachment 或 query_attachment_table`);
        }

        // Other managed PDF in the library
        const otherDoc = this.store.getDocument(sourceId);
        if (otherDoc && this.library) {
          const pdfBytes = this.library.readSourcePdf(otherDoc.docId);
          if (!pdfBytes) throw new Error(`找不到库文档：${sourceId}`);
          const source = await this.pdfLoader.load(pdfBytes, otherDoc.fileName);
          try {
            const page = Math.max(1, Math.min(source.pages.length || 1, Math.trunc(Number(args.page ?? 1))));
            const region =
              Array.isArray(args.region) && args.region.length === 4
                ? (args.region.map(Number) as [number, number, number, number])
                : undefined;
            if (!source.previewPage) throw new Error('当前环境不支持渲染该 PDF 截图');
            const img = await source.previewPage(page - 1, region);
            recordSourceEvidence(otherDoc.docId, otherDoc.title, 'document', 'image');
            return {
              preview: `已高清渲染《${otherDoc.title}》第 ${page} 页`,
              content: [
                { type: 'text', text: `High-resolution image of library document "${otherDoc.title}" [p.${page}].` },
                { type: 'image', data: img.data, mimeType: img.mimeType },
              ],
            };
          } finally {
            await source.close();
          }
        }

        throw new Error(`找不到指定附件或文档：${sourceId}`);
      }

      case 'search_literature': {
        const query = String(args.query ?? '').trim();
        if (!query) throw new Error('文献检索关键词不能为空');
        const searchCfg = this.harness.getSearchConfig();
        const rawSource = typeof args.source === 'string' ? args.source : 'auto';
        const validSources = new Set(['auto', 'openalex', 'arxiv', 'semantic_scholar', 'crossref', 'pubmed']);
        const source = (validSources.has(rawSource) ? rawSource : 'auto') as LiteratureSourceId | 'auto';
        const limit = Math.max(1, Math.min(15, Number(args.limit ?? searchCfg?.maxResults ?? 8)));
        const yearFrom = args.yearFrom !== undefined ? Math.trunc(Number(args.yearFrom)) : undefined;

        const resp = await searchLiterature(
          {
            query,
            source,
            limit,
            yearFrom,
            enabledSources: searchCfg?.literatureSources,
          },
          {
            fetch: searchCfg?.fetch,
            semanticScholarApiKey: searchCfg?.apiKeys?.semantic_scholar,
          },
        );
        for (const paper of resp.papers.slice(0, 6)) {
          const shortTitle = paper.year ? `${paper.title.slice(0, 40)} (${paper.year})` : paper.title.slice(0, 44);
          recordSourceEvidence(paper.id, shortTitle, 'paper', 'literature', paper.url || paper.pdfUrl);
        }
        return {
          preview: `${resp.papers.length} 篇文献（${resp.sourcesQueried.join(' · ')}）`,
          content: [{ type: 'text', text: JSON.stringify(resp) }],
        };
      }

      case 'lookup_paper': {
        const identifier = String(args.identifier ?? '').trim();
        if (!identifier) throw new Error('请提供 DOI、arXiv 编号或论文标题');
        const searchCfg = this.harness.getSearchConfig();
        const limit = Math.max(1, Math.min(15, Number(args.limit ?? 8)));
        const resp = await lookupPaper(
          {
            identifier,
            includeCitations: Boolean(args.includeCitations),
            includeReferences: Boolean(args.includeReferences),
            limit,
          },
          {
            fetch: searchCfg?.fetch,
            semanticScholarApiKey: searchCfg?.apiKeys?.semantic_scholar,
          },
        );
        if (resp.paper) {
          const p = resp.paper;
          const shortTitle = p.year ? `${p.title.slice(0, 40)} (${p.year})` : p.title.slice(0, 44);
          recordSourceEvidence(p.id, shortTitle, 'paper', 'literature', p.url || p.pdfUrl);
        }
        return {
          preview: resp.paper
            ? `已定位《${resp.paper.title.slice(0, 32)}》${resp.paper.citationCount !== undefined ? ` · 被引 ${resp.paper.citationCount}` : ''}`
            : '未查到精确匹配文献',
          content: [{ type: 'text', text: JSON.stringify(resp) }],
        };
      }

      case 'web_search': {
        const query = String(args.query ?? '').trim();
        if (!query) throw new Error('联网搜索关键词不能为空');
        const searchCfg = this.harness.getSearchConfig();
        const maxResults = Math.max(1, Math.min(12, Number(args.maxResults ?? searchCfg?.maxResults ?? 6)));
        const topic = args.topic === 'general' || args.topic === 'news' ? args.topic : 'research';
        const configuredProvider = searchCfg?.webProvider ?? 'native';
        const keys = searchCfg?.apiKeys ?? {};

        const pickConfiguredKeyProvider = (): Exclude<WebSearchProviderId, 'native'> | null => {
          if (configuredProvider !== 'native' && keys[configuredProvider]) return configuredProvider;
          for (const candidate of ['tavily', 'exa', 'serper', 'brave', 'bocha'] as const) {
            if (keys[candidate]) return candidate;
          }
          return null;
        };

        const byokProvider =
          configuredProvider !== 'native' && keys[configuredProvider] ? configuredProvider : null;

        // 1. Explicit BYOK search provider takes precedence when chosen by the user.
        if (byokProvider) {
          const resp = await runWebSearch({
            provider: byokProvider,
            query,
            apiKey: keys[byokProvider]!,
            maxResults,
            topic,
            fetch: searchCfg?.fetch,
          });
          for (const item of resp.results.slice(0, 6)) {
            recordSourceEvidence(item.url, item.title.slice(0, 44), 'web', 'web', item.url);
          }
          return {
            preview: `${resp.provider} 返回 ${resp.results.length} 条网页结果`,
            content: [{ type: 'text', text: JSON.stringify(resp) }],
          };
        }

        // 2. StepFun `step-5-preview`: dedicated `/v1/search` using the user's StepFun key.
        if (driver?.nativeWebSearchCapability?.() === 'stepfun-api' && driver.runProviderWebSearch) {
          const resp = await driver.runProviderWebSearch(query, maxResults, topic);
          for (const item of resp.results.slice(0, 6)) {
            recordSourceEvidence(item.url, item.title.slice(0, 44), 'web', 'web', item.url);
          }
          return {
            preview: `StepFun 搜索返回 ${resp.results.length} 条结果`,
            content: [{ type: 'text', text: JSON.stringify(resp) }],
          };
        }

        // 3. Google Gemini native Google Search grounding via zero-function-declaration sub-call.
        if (driver?.nativeWebSearchCapability?.() === 'subcall') {
          let groundedText = '';
          const sub = await driver.call({
            system: 'Use Google Search to answer the query concisely and factually with exact dates, numbers, and source references.',
            user: query,
            webSearch: 'native-only',
            maxOutputTokens: 2048,
            timeoutMs: 45_000,
            signal: signal ?? new AbortController().signal,
            onText: (d) => {
              groundedText += d;
            },
          });
          if (sub.stopReason === 'error') {
            throw new Error(`Gemini 原生搜索失败：${sub.error?.message ?? '未知错误'}`);
          }
          const sources = sub.webSources ?? [];
          for (const src of sources.slice(0, 8)) {
            recordSourceEvidence(src.url, src.title.slice(0, 44), 'web', 'web', src.url);
          }
          return {
            preview: `Google Search 返回 ${sources.length} 条核验来源`,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  provider: 'Google Search (Gemini Native)',
                  query,
                  answer: groundedText.trim(),
                  results: sources.map((s) => ({ title: s.title, url: s.url, snippet: s.snippet ?? '' })),
                }),
              },
            ],
          };
        }

        // 4. Fallback to any configured BYOK search engine key.
        const fallbackKeyProvider = pickConfiguredKeyProvider();
        if (fallbackKeyProvider) {
          const resp = await runWebSearch({
            provider: fallbackKeyProvider,
            query,
            apiKey: keys[fallbackKeyProvider]!,
            maxResults,
            topic,
            fetch: searchCfg?.fetch,
          });
          for (const item of resp.results.slice(0, 6)) {
            recordSourceEvidence(item.url, item.title.slice(0, 44), 'web', 'web', item.url);
          }
          return {
            preview: `${resp.provider} 返回 ${resp.results.length} 条网页结果`,
            content: [{ type: 'text', text: JSON.stringify(resp) }],
          };
        }

        // 5. No general search key configured on a relay/compatible endpoint: fall back cleanly to open academic literature search.
        const lit = await searchLiterature(
          { query, source: 'auto', limit: Math.min(6, maxResults), enabledSources: searchCfg?.literatureSources },
          { fetch: searchCfg?.fetch, semanticScholarApiKey: keys.semantic_scholar },
        );
        for (const p of lit.papers.slice(0, 4)) {
          recordSourceEvidence(p.id, p.title.slice(0, 44), 'paper', 'literature', p.url || p.pdfUrl);
        }
        return {
          preview: `未配置通用搜索 Key，已回退开放学术文献检索（${lit.papers.length} 篇）`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                notice:
                  '当前自定义兼容模型未启用原生联网且未配置通用搜索 API Key，已自动回退到开放学术文献检索引擎；如需通用网页搜索，请在「设置 → 联网与文献」配置 Tavily / Exa / Brave / Serper / 博查 任一 API Key。',
                papers: lit.papers,
              }),
            },
          ],
        };
      }

      case 'read_observation': {
        const refId = String(args.refId ?? '').trim();
        if (!refId) throw new Error('refId 不能为空');
        const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
        const startLine = args.startLine !== undefined ? Number(args.startLine) : undefined;
        const maxLines = args.maxLines !== undefined ? Number(args.maxLines) : undefined;
        const readRes = observationStore.read(refId, { query, startLine, maxLines });
        if (!readRes) {
          const available = observationStore.list().map((o) => `${o.refId}(${o.toolName})`);
          throw new Error(
            available.length > 0
              ? `未找到观察句柄 ${refId}；当前可用句柄：${available.join(', ')}`
              : `未找到观察句柄 ${refId}（当前会话尚无已卸载的观察句柄）`,
          );
        }
        return {
          preview: query
            ? `${refId} 筛选命中 ${readRes.matchCount ?? 0} 行`
            : `已读取 ${refId} 第 L${readRes.startLine}–L${readRes.endLine} / ${readRes.totalLines} 行`,
          content: [
            {
              type: 'text',
              text: JSON.stringify(readRes),
            },
          ],
        };
      }

      case 'open_library_document': {
        const rawTarget = String(args.docId ?? '').trim();
        if (!rawTarget) throw new Error('docId 不能为空');
        const docs = this.store.listWorkspaceTree();
        const lower = rawTarget.toLowerCase();
        const matched =
          docs.find((d) => d.docId === rawTarget) ??
          docs.find((d) => d.fileName.toLowerCase() === lower || d.title.toLowerCase() === lower) ??
          docs.find((d) => d.title.toLowerCase().includes(lower) || d.fileName.toLowerCase().includes(lower));
        if (!matched) {
          throw new Error(`文档库中未找到目标文献 “${rawTarget}”，请先调用 list_project_sources 查看可用文档。`);
        }
        if (this.library && !this.library.hasSourcePdf(matched.docId)) {
          throw new Error(`文档《${matched.title}》缺少本地 PDF 原件，无法直接打开。`);
        }
        const rawPage = args.page !== undefined ? Math.trunc(Number(args.page)) : undefined;
        const pageIndex =
          rawPage !== undefined && Number.isFinite(rawPage) && rawPage >= 1
            ? Math.min(Math.max(0, (matched.pageCount || rawPage) - 1), rawPage - 1)
            : undefined;
        const action: AgentUiAction = {
          kind: 'open_document',
          docId: matched.docId,
          fileName: matched.fileName,
          title: matched.title,
          ...(pageIndex !== undefined ? { pageIndex } : {}),
        };
        emit({ type: 'ui_action', runId, action });
        recordSourceEvidence(matched.docId, matched.title.slice(0, 44), 'document', 'read');
        return {
          preview: pageIndex !== undefined ? `已调度打开《${matched.title}》第 ${pageIndex + 1} 页` : `已调度打开《${matched.title}》`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                scheduledOpen: true,
                docId: matched.docId,
                title: matched.title,
                fileName: matched.fileName,
                ...(pageIndex !== undefined ? { page: pageIndex + 1 } : {}),
                note: 'The reader UI will switch to this document as soon as this reply completes.',
              }),
            },
          ],
        };
      }

      case 'import_paper_from_url': {
        if (!this.library) {
          throw new Error('当前运行环境未启用本地托管文档库，无法下载导入外部 PDF。');
        }
        const rawUrl = String(args.url ?? '').trim();
        if (!rawUrl) throw new Error('url 不能为空');
        const searchCfg = this.harness.getSearchConfig();
        const customFetch = searchCfg?.fetch;
        const downloadUrl = normalizeAndValidatePaperPdfUrl(rawUrl, Boolean(customFetch));
        const fetchImpl = customFetch ?? globalThis.fetch;

        const dlController = new AbortController();
        const dlTimer = setTimeout(() => dlController.abort(), 35_000);
        const onAbort = () => dlController.abort();
        signal?.addEventListener('abort', onAbort, { once: true });

        let bytes: Uint8Array;
        try {
          const res = await fetchImpl(downloadUrl, {
            method: 'GET',
            redirect: 'follow',
            headers: {
              'User-Agent': 'BabelPaper/0.1 (Academic PDF Reader)',
              Accept: 'application/pdf,application/octet-stream,*/*',
            },
            signal: dlController.signal,
          });
          if (!res.ok) {
            throw new Error(`下载 PDF 失败：HTTP ${res.status}`);
          }
          const contentLen = Number(res.headers.get('content-length') ?? '0');
          if (Number.isFinite(contentLen) && contentLen > MAX_IMPORT_PDF_BYTES) {
            throw new Error(`目标文件过大（>${Math.round(MAX_IMPORT_PDF_BYTES / 1024 / 1024)} MiB），已拒绝下载`);
          }
          const ab = await res.arrayBuffer();
          if (ab.byteLength === 0) throw new Error('下载内容为空');
          if (ab.byteLength > MAX_IMPORT_PDF_BYTES) {
            throw new Error(`目标文件超过 ${Math.round(MAX_IMPORT_PDF_BYTES / 1024 / 1024)} MiB 上限`);
          }
          bytes = new Uint8Array(ab);
        } finally {
          clearTimeout(dlTimer);
          signal?.removeEventListener('abort', onAbort);
        }

        if (!isPdfMagicHeader(bytes)) {
          throw new Error('下载的文件不是有效 PDF（缺少 %PDF- 文件头，可能是登录墙或 HTML 页面）。');
        }

        const imported = this.library.importPdfBytes(bytes);
        const userTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
        const fileName = sanitizePdfFileName(userTitle, downloadUrl);
        let importedPageCount = 0;
        let detectedTitle = userTitle || fileName.replace(/\.pdf$/i, '');
        try {
          const probed = await this.pdfLoader.load(bytes, fileName);
          try {
            importedPageCount = probed.pages.length;
            if (!userTitle && probed.title && probed.title.trim() && probed.title !== fileName) {
              detectedTitle = probed.title.trim();
            }
          } finally {
            await probed.close();
          }
        } catch {
          // Non-fatal: still persist PDF into managed library so opening parses lazily.
        }

        const docRecord = this.store.upsertDocument({
          docId: imported.docId,
          fileName,
          title: detectedTitle,
          source: 'upload',
          pageCount: importedPageCount,
          sizeBytes: bytes.byteLength,
        });
        recordSourceEvidence(docRecord.docId, docRecord.title.slice(0, 44), 'paper', 'literature', downloadUrl);
        emit({ type: 'ui_action', runId, action: { kind: 'library_updated' } });

        const shouldOpen = args.openAfterImport !== false;
        if (shouldOpen) {
          emit({
            type: 'ui_action',
            runId,
            action: {
              kind: 'open_document',
              docId: docRecord.docId,
              fileName: docRecord.fileName,
              title: docRecord.title,
            },
          });
        }

        return {
          preview: imported.deduplicated
            ? `文献已在库中（去重复用）：《${docRecord.title}》`
            : `已下载入库《${docRecord.title}》（${Math.round(bytes.byteLength / 1024)} KB）`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                docId: docRecord.docId,
                title: docRecord.title,
                fileName: docRecord.fileName,
                pageCount: docRecord.pageCount,
                sizeBytes: bytes.byteLength,
                deduplicated: imported.deduplicated,
                downloadUrl,
                scheduledOpen: shouldOpen,
              }),
            },
          ],
        };
      }

      case 'add_reader_annotation': {
        const page = Math.max(1, Math.min(pageCount, Math.trunc(Number(args.page ?? 1))));
        const pageIndex = page - 1;
        const rawQuote = String(args.quote ?? '').trim();
        if (!rawQuote) throw new Error('quote 不能为空，请提供该页上的精确原文片段');
        const kind: AnnotationKind =
          args.kind === 'underline' || args.kind === 'note' ? args.kind : 'highlight';
        const color: AnnotationColor =
          args.color === 'green' || args.color === 'blue' || args.color === 'pink' ? args.color : 'yellow';
        const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim().slice(0, 2000) : undefined;

        const blocks = await session.ensurePageAnalyzed(pageIndex);
        let matchedBlockId: string | null = null;
        let matchedSpan: { start: number; end: number; exactQuote: string } | null = null;
        for (const block of blocks) {
          const hit = findQuoteSpanInText(block.sourceText, rawQuote);
          if (hit) {
            matchedBlockId = block.id;
            matchedSpan = hit;
            break;
          }
        }
        if (!matchedBlockId || !matchedSpan) {
          throw new Error(
            `未在第 ${page} 页找到原文片段 “${rawQuote.slice(0, 80)}”。请先用 read_pages 读取第 ${page} 页并使用原文逐字子串。`,
          );
        }

        const now = nowIso();
        const annotation: Annotation = {
          id: `ann-${newId()}`,
          kind,
          color,
          side: 'source',
          nodeId: matchedBlockId,
          span: [matchedSpan.start, matchedSpan.end],
          quote: matchedSpan.exactQuote.slice(0, 500),
          ...(note ? { note } : {}),
          createdAt: now,
        };
        session.saveAnnotation(annotation);
        session.prioritizePage(pageIndex);
        recordEvidence(pageIndex, 'verify');
        emit({ type: 'navigate', runId, pageIndex });
        emit({
          type: 'ui_action',
          runId,
          action: {
            kind: 'annotation_added',
            docId: session.docId,
            pageIndex,
            annotationId: annotation.id,
            quote: annotation.quote,
            color,
            ...(note ? { note } : {}),
          },
        });
        return {
          preview: `已在第 ${page} 页添加${kind === 'underline' ? '下划线' : kind === 'note' ? '笔记' : '高亮'}批注`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                annotationId: annotation.id,
                page,
                nodeId: matchedBlockId,
                kind,
                color,
                quote: annotation.quote,
                ...(note ? { note } : {}),
              }),
            },
          ],
        };
      }

      case 'control_reader_view': {
        const action: Extract<AgentUiAction, { kind: 'control_view' }> = { kind: 'control_view' };
        const changed: string[] = [];
        if (args.viewMode === 'split' || args.viewMode === 'target' || args.viewMode === 'source') {
          action.viewMode = args.viewMode;
          changed.push(`视图=${args.viewMode}`);
        }
        if (args.workspaceMode === 'reader' || args.workspaceMode === 'split' || args.workspaceMode === 'agent') {
          action.workspaceMode = args.workspaceMode;
          changed.push(`布局=${args.workspaceMode}`);
        }
        if (typeof args.syncScroll === 'boolean') {
          action.syncScroll = args.syncScroll;
          changed.push(args.syncScroll ? '开启同步滚动' : '关闭同步滚动');
        }
        if (typeof args.zoom === 'number' && Number.isFinite(args.zoom)) {
          action.zoom = Math.max(0.5, Math.min(2.5, Math.round(args.zoom * 100) / 100));
          changed.push(`缩放=${Math.round(action.zoom * 100)}%`);
        }
        if (typeof args.fitWidth === 'boolean') {
          action.fitWidth = args.fitWidth;
          if (args.fitWidth) changed.push('适应宽度');
        }
        if (args.theme === 'light' || args.theme === 'dark' || args.theme === 'system') {
          action.theme = args.theme;
          changed.push(`主题=${args.theme}`);
        }
        if (typeof args.brightness === 'number' && Number.isFinite(args.brightness)) {
          action.brightness = Math.max(45, Math.min(100, Math.round(args.brightness)));
          changed.push(`亮度=${action.brightness}%`);
        }
        if (changed.length === 0) {
          throw new Error('请至少提供一项需要调整的阅读器参数（viewMode / workspaceMode / syncScroll / zoom / fitWidth / theme / brightness）。');
        }
        emit({ type: 'ui_action', runId, action });
        return {
          preview: `已调整阅读器：${changed.join(' · ')}`,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, applied: action }) }],
        };
      }

      case 'save_memory': {
        const layer: MemoryLayer =
          args.layer === 'profile' || args.layer === 'document' ? args.layer : 'episodic';
        const content = String(args.content ?? '').trim();
        if (!content) throw new Error('记忆内容不能为空');
        const memKey = typeof args.memKey === 'string' && args.memKey.trim() ? args.memKey.trim() : undefined;
        const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined;
        const tags = Array.isArray(args.tags) ? args.tags.map((t) => String(t)) : undefined;
        const citations = Array.isArray(args.pages)
          ? args.pages
              .map((n) => Math.trunc(Number(n)) - 1)
              .filter((n) => Number.isInteger(n) && n >= 0 && n < pageCount)
          : undefined;
        const saved = this.store.memory.upsert({
          layer,
          scope: layer === 'document' ? 'document' : 'global',
          docId: layer === 'profile' ? null : session.docId,
          memKey,
          category,
          content,
          tags,
          citations,
          pinned: typeof args.pinned === 'boolean' ? args.pinned : layer === 'profile',
          source: 'agent',
        });
        emit({ type: 'ui_action', runId, action: { kind: 'memories_updated' } });
        const layerLabel = layer === 'profile' ? '用户画像' : layer === 'document' ? '当前文档记忆' : '跨文档情景记忆';
        return {
          preview: `已保存${layerLabel}（${saved.id}）`,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, memory: saved }) }],
        };
      }

      case 'recall_memory': {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        const layerArg = typeof args.layer === 'string' ? args.layer : 'all';
        const layers: MemoryLayer[] | undefined =
          layerArg === 'profile' || layerArg === 'episodic' || layerArg === 'document' ? [layerArg] : undefined;
        const includeAllDocs = Boolean(args.includeAllDocs);
        const limit = Math.max(1, Math.min(20, Number(args.limit ?? 8)));
        const hits = this.store.memory.recall(query, {
          docId: includeAllDocs ? null : session.docId,
          layers,
          limit,
          touchAccess: true,
        });
        return {
          preview: hits.length > 0 ? `召回 ${hits.length} 条相关长期记忆` : '未命中相关长期记忆',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                query,
                count: hits.length,
                memories: hits.map((m) => ({
                  id: m.id,
                  layer: m.layer,
                  category: m.category,
                  memKey: m.memKey,
                  docId: m.docId,
                  content: m.content,
                  tags: m.tags,
                  pages: m.citations.map((p) => p + 1),
                  pinned: m.pinned,
                  score: m.score,
                })),
              }),
            },
          ],
        };
      }

      case 'forget_memory': {
        const memoryId = typeof args.memoryId === 'string' ? args.memoryId.trim() : '';
        let removed = 0;
        if (memoryId) {
          removed = this.store.memory.delete(memoryId) ? 1 : 0;
        } else {
          const layer: MemoryLayer =
            args.layer === 'profile' || args.layer === 'document' ? args.layer : 'episodic';
          const memKey = typeof args.memKey === 'string' ? args.memKey.trim() : '';
          if (!memKey) throw new Error('请提供 memoryId 或 memKey');
          removed = this.store.memory.deleteByKey(layer, memKey, layer === 'document' ? session.docId : undefined);
        }
        if (removed > 0) {
          emit({ type: 'ui_action', runId, action: { kind: 'memories_updated' } });
        }
        return {
          preview: removed > 0 ? `已删除 ${removed} 条记忆` : '未找到需要删除的记忆',
          content: [{ type: 'text', text: JSON.stringify({ ok: removed > 0, removed }) }],
        };
      }

      case 'load_skill': {
        const rawSkill = String(args.skillId ?? '').trim();
        if (!rawSkill) throw new Error('skillId 不能为空');
        const skill = this.skills.getSkill(rawSkill);
        if (!skill) {
          const available = this.skills.listSummaries({ enabledOnly: true }).map((s) => `${s.id} (${s.slashCommand})`);
          throw new Error(`未找到技能 “${rawSkill}”；当前可用技能：${available.join(', ')}`);
        }
        if (!skill.enabled) {
          throw new Error(`技能「${skill.name}」(${skill.id}) 当前已被禁用，用户可在设置中重新启用。`);
        }
        this.store.memory.recordBehaviorEvent(`skill:${skill.id}`, skill.name);
        return {
          preview: `已载入技能 SOP：《${skill.name}》(${skill.slashCommand})`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                id: skill.id,
                name: skill.name,
                slashCommand: skill.slashCommand,
                category: skill.category,
                recommendedTools: skill.recommendedTools,
                instructions: skill.instructions,
              }),
            },
          ],
        };
      }

      case 'create_walkthrough': {
        const title = String(args.title ?? '').trim() || `${session.info.title} 交互式导读`;
        const subtitle = typeof args.subtitle === 'string' && args.subtitle.trim() ? args.subtitle.trim() : undefined;
        const audience = typeof args.audience === 'string' && args.audience.trim() ? args.audience.trim() : undefined;
        const rawSteps = Array.isArray(args.steps) ? (args.steps as Record<string, unknown>[]) : [];
        if (rawSteps.length === 0) throw new Error('导读至少需要包含 1 个步骤');

        const steps: WalkthroughStep[] = rawSteps.slice(0, 12).map((raw, i) => {
          const rawPage = Math.trunc(Number(raw.page ?? 1));
          const pageIndex = Math.max(0, Math.min(Math.max(0, pageCount - 1), rawPage - 1));
          const figureCrop = parseFigureCropArg(raw.figureCrop, pageCount);
          const keyPoints = Array.isArray(raw.keyPoints)
            ? raw.keyPoints.map((k) => String(k ?? '').trim()).filter(Boolean).slice(0, 6)
            : [];
          return {
            index: i + 1,
            title: String(raw.title ?? `步骤 ${i + 1}`).trim(),
            ...(typeof raw.badge === 'string' && raw.badge.trim() ? { badge: raw.badge.trim() } : {}),
            summary: String(raw.summary ?? '').trim(),
            explanation: String(raw.explanation ?? '').trim(),
            keyPoints: keyPoints.length > 0 ? keyPoints : [String(raw.summary ?? '').trim() || '参见原页'],
            pageIndex,
            ...(typeof raw.quote === 'string' && raw.quote.trim() ? { quote: raw.quote.trim().slice(0, 320) } : {}),
            ...(figureCrop ? { figureCrop } : {}),
            ...(typeof raw.question === 'string' && raw.question.trim() ? { question: raw.question.trim() } : {}),
            ...(typeof raw.answer === 'string' && raw.answer.trim() ? { answer: raw.answer.trim() } : {}),
          };
        });

        const estimatedMinutes = Math.max(
          1,
          Math.min(60, Math.round(Number(args.estimatedMinutes ?? Math.max(3, steps.length)))),
        );
        const spec: WalkthroughSpec = {
          version: 1,
          docId: session.docId,
          docTitle: session.info.title,
          title,
          ...(subtitle ? { subtitle } : {}),
          estimatedMinutes,
          ...(audience ? { audience } : {}),
          steps,
          createdAt: nowIso(),
        };

        const citations = [...new Set(steps.flatMap((s) => (s.figureCrop ? [s.pageIndex, s.figureCrop.pageIndex] : [s.pageIndex])))].sort(
          (a, b) => a - b,
        );
        const art = this.store.saveArtifact({
          docId: session.docId,
          sessionId,
          title,
          kind: 'walkthrough',
          markdown: serializeWalkthroughArtifact(spec),
          citations,
        });
        artifactIds.push(art.id);
        emit({ type: 'artifact_saved', runId, artifact: art });
        emit({ type: 'ui_action', runId, action: { kind: 'open_artifact', artifactId: art.id } });
        const figureCount = steps.filter((s) => Boolean(s.figureCrop)).length;
        return {
          preview: `已生成 ${steps.length} 步交互式导读（含 ${figureCount} 处原图预览）`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                artifactId: art.id,
                title: art.title,
                stepCount: steps.length,
                figureCount,
                estimatedMinutes,
                openedInPlayer: true,
              }),
            },
          ],
        };
      }

      case 'create_presentation': {
        const title = String(args.title ?? '').trim() || `${session.info.title} 汇报演示`;
        const subtitle = typeof args.subtitle === 'string' && args.subtitle.trim() ? args.subtitle.trim() : undefined;
        const author = typeof args.author === 'string' && args.author.trim() ? args.author.trim() : undefined;
        const theme: PresentationTheme =
          args.theme === 'dark' || args.theme === 'minimal' ? args.theme : 'academic';
        const rawSlides = Array.isArray(args.slides) ? (args.slides as Record<string, unknown>[]) : [];
        if (rawSlides.length === 0) throw new Error('幻灯片至少需要包含 1 页内容');

        const validLayouts = new Set<PresentationSlide['layout']>(['title', 'agenda', 'content', 'figure_split', 'summary']);
        const slides: PresentationSlide[] = rawSlides.slice(0, 18).map((raw, i) => {
          const rawLayout = String(raw.layout ?? 'content') as PresentationSlide['layout'];
          const figureCrop = parseFigureCropArg(raw.figureCrop, pageCount);
          const layout: PresentationSlide['layout'] = validLayouts.has(rawLayout)
            ? rawLayout
            : figureCrop
              ? 'figure_split'
              : 'content';
          const bullets = Array.isArray(raw.bullets)
            ? raw.bullets.map((b) => String(b ?? '').trim()).filter(Boolean).slice(0, 8)
            : [];
          const pages = Array.isArray(raw.pages)
            ? raw.pages
                .map((p) => Math.trunc(Number(p)) - 1)
                .filter((p) => Number.isInteger(p) && p >= 0 && p < pageCount)
            : [];
          if (figureCrop && !pages.includes(figureCrop.pageIndex)) pages.push(figureCrop.pageIndex);
          return {
            index: i + 1,
            layout,
            ...(typeof raw.section === 'string' && raw.section.trim() ? { section: raw.section.trim() } : {}),
            title: String(raw.title ?? `Slide ${i + 1}`).trim(),
            ...(typeof raw.subtitle === 'string' && raw.subtitle.trim() ? { subtitle: raw.subtitle.trim() } : {}),
            ...(typeof raw.callout === 'string' && raw.callout.trim() ? { callout: raw.callout.trim() } : {}),
            bullets,
            ...(typeof raw.speakerNotes === 'string' && raw.speakerNotes.trim()
              ? { speakerNotes: raw.speakerNotes.trim() }
              : {}),
            citations: [...new Set(pages)].sort((a, b) => a - b),
            ...(figureCrop ? { figureCrop } : {}),
          };
        });

        const spec: PresentationSpec = {
          version: 1,
          docId: session.docId,
          docTitle: session.info.title,
          title,
          ...(subtitle ? { subtitle } : {}),
          ...(author ? { author } : {}),
          theme,
          slides,
          embeddedFigureCount: 0,
          createdAt: nowIso(),
        };

        const built = await renderPresentationAndBuildPptx(spec, async (crop) => {
          const img = await session.previewPageImage(crop.pageIndex, crop.region);
          recordEvidence(crop.pageIndex, 'image');
          return {
            bytes: new Uint8Array(Buffer.from(img.data, 'base64')),
            mimeType: img.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
          };
        });
        spec.embeddedFigureCount = built.embeddedFigureCount;

        // Materialize real `.pptx` inside `docs/<docId>/artifacts/` when managed library is active.
        if (this.library) {
          const artDir = this.library.artifactsDir(session.docId);
          mkdirSync(artDir, { recursive: true });
          const fileName = safePptxFileName(title, newId().slice(0, 8));
          writeFileSync(join(artDir, fileName), built.buffer);
          spec.pptxFilePath = `artifacts/${fileName}`;
        }

        const allCites = [...new Set(slides.flatMap((s) => s.citations))].sort((a, b) => a - b);
        const art = this.store.saveArtifact({
          docId: session.docId,
          sessionId,
          title,
          kind: 'presentation',
          markdown: serializePresentationArtifact(spec),
          citations: allCites,
        });
        artifactIds.push(art.id);
        emit({ type: 'artifact_saved', runId, artifact: art });
        emit({ type: 'ui_action', runId, action: { kind: 'open_artifact', artifactId: art.id } });

        return {
          preview: `已生成 ${slides.length} 页 PPTX（嵌入 ${built.embeddedFigureCount} 张 PDF 原图 · ${Math.round(built.buffer.byteLength / 1024)} KB）`,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                artifactId: art.id,
                title: art.title,
                slideCount: slides.length,
                embeddedFigureCount: built.embeddedFigureCount,
                pptxBytes: built.buffer.byteLength,
                ...(spec.pptxFilePath ? { pptxFilePath: spec.pptxFilePath } : {}),
                openedInViewer: true,
              }),
            },
          ],
        };
      }

      case 'calculate_expression': {
        const expr = String(args.expression ?? '').trim();
        const rawVars =
          args.variables && typeof args.variables === 'object' && !Array.isArray(args.variables)
            ? { ...(args.variables as Record<string, number>) }
            : {};

        const groundedBindings: ResolvedTableCellBinding[] = [];
        const ambiguityWarnings: string[] = [];
        if (args.bindings && typeof args.bindings === 'object' && !Array.isArray(args.bindings)) {
          const pageTextCache = new Map<number, string | null>();
          for (const [varName, rawBinding] of Object.entries(args.bindings as Record<string, unknown>)) {
            if (!rawBinding || typeof rawBinding !== 'object' || Array.isArray(rawBinding)) continue;
            const rec = rawBinding as Record<string, unknown>;
            const page = Math.trunc(Number(rec.page));
            const row = String(rec.row ?? '').trim();
            if (!Number.isInteger(page) || page < 1 || page > pageCount || !row) continue;

            let pageText = pageTextCache.get(page);
            if (pageText === undefined) {
              try {
                const blocks = await session.ensurePageAnalyzed(page - 1);
                pageText = blocks.map((b) => b.sourceText).join('\n');
                recordEvidence(page - 1, 'verify');
              } catch {
                pageText = null;
              }
              pageTextCache.set(page, pageText);
            }

            const bindingInput: TableCellBindingInput = {
              page,
              row,
              ...(typeof rec.column === 'string' && rec.column.trim() ? { column: rec.column.trim() } : {}),
              ...(typeof rec.value === 'number' && Number.isFinite(rec.value) ? { value: rec.value } : {}),
              ...(normalizeNumericUnit(rec.unit) ? { unit: normalizeNumericUnit(rec.unit) } : {}),
              ...(normalizeNumericUnit(rec.targetUnit) ? { targetUnit: normalizeNumericUnit(rec.targetUnit) } : {}),
            };
            const resolved = resolveTableCellBinding(varName, bindingInput, pageText);
            groundedBindings.push(resolved);
            rawVars[varName] = resolved.numericValue;
            for (const w of resolved.warnings) ambiguityWarnings.push(w);
          }
        }

        const evaluated = evaluateMathExpression(expr, Object.keys(rawVars).length > 0 ? rawVars : undefined);
        const payload = {
          ...evaluated,
          ...(groundedBindings.length > 0 ? { groundedBindings } : {}),
          ...(ambiguityWarnings.length > 0
            ? {
                ambiguityWarnings,
                recommendedAction:
                  'Detected sibling rows or unit/value discrepancies on the cited page(s). Confirm which line item/attribution scope matches the question, or call `verify_answer` / report both conventions clearly.',
              }
            : {}),
        };
        const warnTag = ambiguityWarnings.length > 0 ? ` ⚠ ${ambiguityWarnings.length} 条口径提示` : '';
        return {
          preview: `${evaluated.expression} = ${evaluated.formatted} (${evaluated.percentage})${warnTag}`,
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      }

      case 'dispatch_subagents': {
        if (!subagentContext) {
          throw new Error('多 Agent 并行调度在当前上下文中未启用（或不允许子 Agent 递归嵌套调度）');
        }
        const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
        if (rawTasks.length === 0) throw new Error('dispatch_subagents 至少需要 1 个子任务');
        const validRoles = new Set(['researcher', 'table_analyst', 'cross_doc_analyst', 'literature_scout']);
        const tasks: DispatchSubagentTaskInput[] = rawTasks.slice(0, 4).map((raw, idx) => {
          const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
          const role = validRoles.has(String(obj.role))
            ? (String(obj.role) as DispatchSubagentTaskInput['role'])
            : 'researcher';
          const title = String(obj.title ?? `子任务 ${idx + 1}`).trim() || `子任务 ${idx + 1}`;
          const goal = String(obj.goal ?? '').trim();
          if (!goal) throw new Error(`子任务 "${title}" 缺少 goal 描述`);
          return {
            role,
            title,
            goal,
            ...(typeof obj.startPage === 'number' && Number.isInteger(obj.startPage) ? { startPage: obj.startPage } : {}),
            ...(typeof obj.endPage === 'number' && Number.isInteger(obj.endPage) ? { endPage: obj.endPage } : {}),
            ...(typeof obj.sourceId === 'string' && obj.sourceId.trim() ? { sourceId: obj.sourceId.trim() } : {}),
          };
        });
        const maxTurnsPerWorker = typeof args.maxTurnsPerWorker === 'number' ? args.maxTurnsPerWorker : 5;
        const dispatched = await dispatchParallelSubagents(subagentContext.bridge, tasks, maxTurnsPerWorker);
        subagentContext.addTokens(dispatched.totalTokens);
        subagentContext.recordDispatch(dispatched.results.length);
        const okCount = dispatched.results.filter((r) => r.status === 'done').length;
        return {
          preview: `${okCount}/${dispatched.results.length} 个子 Agent 完成并行研读（${(dispatched.wallClockMs / 1000).toFixed(1)}s）`,
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  parallelWallClockMs: dispatched.wallClockMs,
                  workerCount: dispatched.results.length,
                  results: dispatched.results,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      case 'verify_answer': {
        if (!subagentContext) {
          throw new Error('独立核验官在当前上下文中未启用（或不允许递归调用）');
        }
        const question = String(args.question ?? '').trim();
        const draftAnswer = String(args.draftAnswer ?? '').trim();
        if (!question || !draftAnswer) throw new Error('verify_answer 需要 question 与 draftAnswer');
        const claimedPages = Array.isArray(args.claimedPages)
          ? args.claimedPages.map(Number).filter((p) => Number.isInteger(p) && p >= 1 && p <= pageCount)
          : undefined;
        const criteria = typeof args.criteria === 'string' ? args.criteria.trim() : undefined;
        const mode =
          args.mode === 'surgical' || args.mode === 'counter_hypothesis' || args.mode === 'auto'
            ? args.mode
            : 'auto';
        const verified = await runAdversarialVerifier(subagentContext.bridge, {
          question,
          draftAnswer,
          claimedPages,
          criteria,
          mode,
        });
        subagentContext.addTokens(verified.tokens);
        subagentContext.recordVerifier();
        const verdictLabel =
          verified.audit.verdict === 'verified'
            ? `核验通过 (${Math.round(verified.audit.confidence * 100)}%)`
            : verified.audit.verdict === 'needs_revision'
              ? `发现 ${verified.audit.discrepancies.length} 处需修正差异`
              : '部分主张无法核验';
        return {
          preview: `${verdictLabel}（${(verified.durationMs / 1000).toFixed(1)}s）`,
          content: [{ type: 'text', text: JSON.stringify(verified.audit, null, 2) }],
        };
      }

      default:
        throw new Error(`未知工具：${name}`);
    }
  }

  /** Lightweight offline fallback when running in simulated mode without an API key. */
  private async runSimulated(
    session: DocumentSession,
    sessionId: string,
    request: AgentRunRequest,
    runId: string,
    emit: (event: AgentEvent) => void,
    toolTraces: AgentToolTrace[],
    artifactIds: string[],
    activeSkill: SkillDefinition | null = null,
  ): Promise<string> {
    const trace: AgentToolTrace = {
      id: `sim-${newId()}`,
      name: 'get_document_overview',
      args: {},
      status: 'running',
      summary: '查看文档概览与目录',
    };
    toolTraces.push(trace);
    emit({ type: 'tool_start', runId, trace: { ...trace } });
    const stats = session.getStats();
    const toc = session.getOutlineEntries().slice(0, 8);
    trace.status = 'done';
    trace.durationMs = 15;
    trace.resultPreview = `${stats.pageCount} 页 · ${toc.length} 条目录`;
    emit({ type: 'tool_end', runId, trace: { ...trace } });

    const pageNum = (request.currentPage ?? 0) + 1;
    const wantsWalkthrough = activeSkill?.id === 'guided-walkthrough' || /导读|流程讲解|walkthrough/i.test(request.prompt);
    const wantsPpt = activeSkill?.id === 'ppt-deck' || /\bppt\b|\bpptx\b|幻灯片|演示文稿/i.test(request.prompt);

    if (wantsWalkthrough || wantsPpt) {
      const tocSteps =
        toc.length > 0
          ? toc.slice(0, 4).map((t, i) => ({
              index: i + 1,
              title: t.title,
              badge: i === 0 ? '导言与背景' : i === toc.length - 1 ? '总结与结论' : `核心模块 ${i}`,
              summary: `定位至《${session.info.title}》第 ${t.pageIndex + 1} 页「${t.title}」核心要点。`,
              explanation: `当前处于离线模拟演示模式。配置 API Key 后，Agent 会自动精读 [p.${t.pageIndex + 1}] 原文并提炼公式、实验指标与原图裁剪。`,
              keyPoints: [`章节锚点：${t.title} [p.${t.pageIndex + 1}]`, '点击上方页码或右侧预览可直接同步跳转原页'],
              pageIndex: t.pageIndex,
              ...(i === 0 ? { figureCrop: { pageIndex: t.pageIndex, region: [0.08, 0.1, 0.92, 0.55] as [number, number, number, number], caption: `第 ${t.pageIndex + 1} 页原图示例裁剪` } } : {}),
              question: `第 ${t.pageIndex + 1} 页「${t.title}」最核心要解决什么问题？`,
              answer: '配置真实模型 API Key 后，此处会自动生成紧扣原文的苏格拉底式自测解析。',
            }))
          : [
              {
                index: 1,
                title: '文档首页与核心问题',
                badge: '问题背景',
                summary: `《${session.info.title}》（共 ${stats.pageCount} 页）首页结构速览。`,
                explanation: '当前为模拟演示模式，展示交互式导读播放器与原图裁剪/PPT 导出链路。',
                keyPoints: [`总页数：${stats.pageCount} 页`, `当前位于第 ${pageNum} 页`],
                pageIndex: Math.max(0, pageNum - 1),
                figureCrop: { pageIndex: 0, region: [0.08, 0.1, 0.92, 0.55] as [number, number, number, number], caption: '首页原图示例裁剪' },
              },
            ];

      const wtSpec: WalkthroughSpec = {
        version: 1,
        docId: session.docId,
        docTitle: session.info.title,
        title: `${session.info.title.slice(0, 28)} · 交互式导读`,
        subtitle: '模拟模式演示版（支持联动翻页、原图裁剪预览与一键导出 .pptx）',
        estimatedMinutes: Math.max(3, tocSteps.length),
        steps: tocSteps,
        createdAt: nowIso(),
      };

      if (wantsPpt) {
        const presSpec = buildPresentationSpecFromWalkthrough(wtSpec, 'academic');
        const built = await renderPresentationAndBuildPptx(presSpec, async (crop) => {
          const img = await session.previewPageImage(crop.pageIndex, crop.region).catch(() => null);
          if (!img) return null;
          return { bytes: new Uint8Array(Buffer.from(img.data, 'base64')), mimeType: 'image/png' };
        });
        presSpec.embeddedFigureCount = built.embeddedFigureCount;
        if (this.library) {
          const artDir = this.library.artifactsDir(session.docId);
          mkdirSync(artDir, { recursive: true });
          const fileName = safePptxFileName(presSpec.title, newId().slice(0, 8));
          writeFileSync(join(artDir, fileName), built.buffer);
          presSpec.pptxFilePath = `artifacts/${fileName}`;
        }
        const art = this.store.saveArtifact({
          docId: session.docId,
          sessionId,
          title: `${session.info.title.slice(0, 24)} · 汇报 PPT`,
          kind: 'presentation',
          markdown: serializePresentationArtifact(presSpec),
          citations: tocSteps.map((s) => s.pageIndex),
        });
        artifactIds.push(art.id);
        emit({ type: 'artifact_saved', runId, artifact: art });
        emit({ type: 'ui_action', runId, action: { kind: 'open_artifact', artifactId: art.id } });
        const reply = `已在模拟模式下生成 **${presSpec.slides.length} 页演示 PPT**（已真实裁剪嵌入 ${built.embeddedFigureCount} 张 PDF 原图），点击下方卡片或弹窗右上角即可下载真实 \`.pptx\` 文件。配置 API Key 后将由大模型自动精读全文撰写专业讲稿。`;
        emit({ type: 'text_delta', runId, delta: reply });
        return reply;
      }

      const art = this.store.saveArtifact({
        docId: session.docId,
        sessionId,
        title: wtSpec.title,
        kind: 'walkthrough',
        markdown: serializeWalkthroughArtifact(wtSpec),
        citations: tocSteps.map((s) => s.pageIndex),
      });
      artifactIds.push(art.id);
      emit({ type: 'artifact_saved', runId, artifact: art });
      emit({ type: 'ui_action', runId, action: { kind: 'open_artifact', artifactId: art.id } });
      const reply = `已在模拟模式下生成 **${wtSpec.steps.length} 步交互式导读**并自动打开导读播放器，可点击每一步体验联动翻页、原图裁剪预览与一键导出 \`.pptx\`。配置 API Key 后将由大模型精读全文生成深度导读。`;
      emit({ type: 'text_delta', runId, delta: reply });
      return reply;
    }

    const reply = [
      `当前处于**模拟模式**（未配置 API Key）。已读取《${session.info.title}》概览（共 ${stats.pageCount} 页，当前位于 [p.${pageNum}]）。`,
      '',
      toc.length > 0 ? `**文档目录前几节**：\n${toc.map((t) => `- ${t.title} [p.${t.pageIndex + 1}]`).join('\n')}` : '',
      '',
      '在左下角「设置」中配置 API Key 后，Document Agent 即可真实执行全书检索、高清看图、定向翻译、长期记忆与交互式导读/PPT 产出。',
    ]
      .filter(Boolean)
      .join('\n');

    emit({ type: 'text_delta', runId, delta: reply });

    if (/摘要|总结|表|artifact/i.test(request.prompt)) {
      const art = this.store.saveArtifact({
        docId: session.docId,
        sessionId,
        title: `${session.info.title.slice(0, 20)} 概览`,
        kind: 'summary',
        markdown: `## 文档概览\n\n- 总页数：${stats.pageCount} 页\n- 当前页：[p.${pageNum}]\n`,
        citations: [pageNum - 1],
      });
      artifactIds.push(art.id);
      emit({ type: 'artifact_saved', runId, artifact: art });
    }
    return reply;
  }
}
