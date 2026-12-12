/**
 * Shared types for the interactive Document Agent: sessions, streaming tool
 * traces, structured artifacts and SSE event envelopes.
 */

import type { ModelReasoningEffort } from '@babelpaper/core';

export type AgentArtifactKind =
  | 'summary'
  | 'table'
  | 'comparison'
  | 'glossary'
  | 'notes'
  | 'analysis'
  | 'walkthrough'
  | 'presentation';

export type MemoryLayer = 'profile' | 'episodic' | 'document';
export type MemoryScope = 'global' | 'document';
export type MemorySource = 'user' | 'agent' | 'auto';

export interface MemoryRecord {
  id: string;
  layer: MemoryLayer;
  scope: MemoryScope;
  docId: string | null;
  memKey: string | null;
  category: string;
  content: string;
  tags: string[];
  citations: number[];
  confidence: number;
  pinned: boolean;
  source: MemorySource;
  accessCount: number;
  lastAccessedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryRecallResult extends MemoryRecord {
  score: number;
  matchedSnippet?: string;
}

export type SkillCategory = 'reading' | 'writing' | 'presentation' | 'hardware' | 'research' | 'custom';

export interface SkillSummary {
  id: string;
  name: string;
  slashCommand: string;
  category: SkillCategory;
  description: string;
  triggerHints: string[];
  recommendedTools: string[];
  builtIn: boolean;
  enabled: boolean;
  filePath?: string;
}

export interface SkillDefinition extends SkillSummary {
  instructions: string;
  updatedAt?: string;
}

export interface FigureCropSpec {
  /** 0-based PDF page index. */
  pageIndex: number;
  /** Optional normalized [x0, y0, x1, y1] bounding box in 0..1 page fraction (origin top-left). */
  region?: [number, number, number, number];
  caption?: string;
}

export interface WalkthroughStep {
  index: number;
  title: string;
  badge?: string;
  summary: string;
  explanation: string;
  keyPoints: string[];
  /** 0-based anchor page in the PDF. */
  pageIndex: number;
  quote?: string;
  figureCrop?: FigureCropSpec;
  question?: string;
  answer?: string;
}

export interface WalkthroughSpec {
  version: 1;
  docId: string;
  docTitle: string;
  title: string;
  subtitle?: string;
  estimatedMinutes: number;
  audience?: string;
  steps: WalkthroughStep[];
  createdAt: string;
}

export type PresentationTheme = 'academic' | 'dark' | 'minimal';

export interface PresentationSlide {
  index: number;
  layout: 'title' | 'agenda' | 'content' | 'figure_split' | 'summary';
  section?: string;
  title: string;
  subtitle?: string;
  callout?: string;
  bullets: string[];
  speakerNotes?: string;
  /** 0-based referenced PDF pages. */
  citations: number[];
  figureCrop?: FigureCropSpec;
}

export interface PresentationSpec {
  version: 1;
  docId: string;
  docTitle: string;
  title: string;
  subtitle?: string;
  author?: string;
  theme: PresentationTheme;
  slides: PresentationSlide[];
  /** Relative path inside `docs/<docId>/` once materialized (e.g. `artifacts/deck-xxxx.pptx`). */
  pptxFilePath?: string;
  embeddedFigureCount: number;
  createdAt: string;
}

export interface AcademicMetadata {
  authors?: string[];
  year?: number;
  venue?: string;
  doi?: string;
  arxivId?: string;
  abstract?: string;
  citationKey?: string;
  url?: string;
  zoteroKey?: string;
}

export interface WorkspaceCollection {
  id: string;
  name: string;
  parentId: string | null;
  description?: string;
  createdAt: string;
  updatedAt: string;
  docCount: number;
}

/** Multi-paper Research Workspace grouping 2..N documents under a shared research question. */
export interface ResearchWorkspace {
  id: string;
  title: string;
  researchQuestion: string;
  docIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceDocument {
  docId: string;
  fileName: string;
  title: string;
  source: 'upload' | 'sample';
  pageCount: number;
  sizeBytes: number;
  addedAt: string;
  lastOpenedAt: string;
  pinned?: boolean;
  tags?: string[];
  /** Academic bibliographic metadata (authors, year, venue, DOI, arXiv, BibTeX key). */
  metadata?: AcademicMetadata;
  /** Folder / collection IDs this document belongs to. */
  collectionIds?: string[];
  /** 0-based last read page persisted in `library.sqlite` (cloud-sync friendly). */
  lastPage?: number;
  updatedAt?: string;
  sessions: AgentSession[];
}

export interface LibrarySearchHit {
  docId: string;
  title: string;
  fileName: string;
  pageIndex: number;
  heading?: string;
  snippet: string;
  matchCount: number;
  score: number;
  /** Retrieval channel that produced this hit (`lexical`, `vector`, or `hybrid`). */
  matchedVia?: 'lexical' | 'vector' | 'hybrid';
}

export interface LibrarySearchResult {
  query: string;
  mode: 'auto' | 'exact' | 'symbol';
  totalDocs: number;
  indexedDocs: number;
  /** Number of documents that had persisted embeddings matching the active vector model. */
  vectorDocs?: number;
  /** True when cross-document dense semantic vectors contributed to the ranking. */
  usedVector?: boolean;
  matches: LibrarySearchHit[];
}

export interface VectorIndexStatus {
  state: 'idle' | 'running' | 'done' | 'error' | 'canceled';
  enabled: boolean;
  model: string | null;
  embeddedPages: number;
  ftsIndexedPages: number;
  totalPages: number;
  totalChunks: number;
  error?: string;
}

export interface AgentSession {
  id: string;
  docId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface AgentToolTrace {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error';
  summary?: string;
  resultPreview?: string;
  durationMs?: number;
}

export type SubagentRole =
  | 'researcher'
  | 'table_analyst'
  | 'cross_doc_analyst'
  | 'literature_scout'
  | 'verifier';

export type MultiAgentMode = 'auto' | 'off';

export interface SubagentVerifiedFact {
  claim: string;
  /** 1-based page number where this fact was observed. */
  page?: number;
  quote?: string;
  sourceLabel?: string;
}

export interface AgentSubagentRun {
  id: string;
  role: SubagentRole;
  title: string;
  goal: string;
  status: 'queued' | 'running' | 'done' | 'error';
  scope?: {
    startPage?: number;
    endPage?: number;
    sourceId?: string;
  };
  currentStep?: string;
  summary?: string;
  /** Structured audit verdict emitted by the adversarial `verifier` role. */
  verdict?: 'verified' | 'needs_revision' | 'unverifiable';
  /** 0-based page numbers verified or cited by this worker. */
  citedPages: number[];
  verifiedFacts?: SubagentVerifiedFact[];
  toolTraces: AgentToolTrace[];
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  durationMs?: number;
  error?: string;
}

export type EvidenceMethod = 'read' | 'image' | 'verify';

export interface PageEvidenceRecord {
  pageIndex: number;
  methods: EvidenceMethod[];
}

export type AttachmentKind = 'image' | 'table' | 'structured' | 'pdf' | 'office' | 'text';

export interface AttachmentColumnSchema {
  name: string;
  sqlName: string;
  type: 'number' | 'text';
}

export interface AttachmentSummary {
  kind: AttachmentKind;
  preview: string;
  width?: number;
  height?: number;
  pageCount?: number;
  lineCount?: number;
  rowCount?: number;
  sheetNames?: string[];
  columns?: AttachmentColumnSchema[];
  sampleRows?: Record<string, string>[];
  topLevelKeys?: string[];
  embeddedImages?: string[];
}

export interface AgentAttachment {
  id: string;
  docId: string;
  sessionId: string | null;
  fileName: string;
  mimeType: string;
  kind: AttachmentKind;
  sizeBytes: number;
  /** Relative path inside `docs/<docId>/` (e.g. `attachments/att-xxx-pinmux.csv`). */
  filePath: string;
  summary: AttachmentSummary;
  createdAt: string;
}

export type SourceEvidenceMethod = 'read' | 'image' | 'verify' | 'sql' | 'search' | 'web' | 'literature';

export interface SourceEvidenceRecord {
  sourceId: string;
  label: string;
  kind: 'attachment' | 'document' | 'web' | 'paper';
  methods: SourceEvidenceMethod[];
  /** Optional clickable external URL for web search or academic paper citations. */
  url?: string;
}

export interface AgentContextStats {
  estimatedInputTokens: number;
  contextWindowTokens: number;
  utilizationPct: number;
  cacheReadTokens: number;
  offloadedObservations: number;
  compactedMessages: number;
  prunedToolOutputs: number;
  pinnedPrefixTokens: number;
  /** Cumulative billed/reported input tokens across all LLM turns in this run. */
  totalInputTokens?: number;
  /** Cumulative billed/reported output tokens across all LLM turns in this run. */
  totalOutputTokens?: number;
  /** Number of LLM turns executed in this run. */
  turns?: number;
  /** Number of specialist subagents dispatched during this run. */
  subagentRuns?: number;
  /** Number of independent adversarial verifier checks run during this run. */
  verifierRuns?: number;
}

export type AgentUiAction =
  | { kind: 'open_document'; docId: string; fileName: string; title: string; pageIndex?: number }
  | {
      kind: 'annotation_added';
      docId: string;
      pageIndex: number;
      annotationId: string;
      quote: string;
      color: 'yellow' | 'green' | 'blue' | 'pink';
      note?: string;
    }
  | {
      kind: 'control_view';
      viewMode?: 'split' | 'target' | 'source';
      workspaceMode?: 'reader' | 'split' | 'agent';
      syncScroll?: boolean;
      zoom?: number;
      fitWidth?: boolean;
      theme?: 'light' | 'dark' | 'system';
      brightness?: number;
    }
  | { kind: 'library_updated' }
  | { kind: 'open_artifact'; artifactId: string }
  | { kind: 'memories_updated' };

export interface AgentMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  citations: number[];
  /** Exact pages verified by tool calls during this turn (for transparent developer provenance). */
  evidencePages?: PageEvidenceRecord[];
  /** Attachments or cross-library documents verified by tool calls during this turn. */
  evidenceSources?: SourceEvidenceRecord[];
  /** Attachment IDs explicitly uploaded with this user message. */
  attachmentIds?: string[];
  /** Context engineering telemetry captured for this assistant turn. */
  contextStats?: AgentContextStats;
  /** Specialist subagents & independent verifier runs spawned during this assistant turn. */
  subagents?: AgentSubagentRun[];
  toolTraces: AgentToolTrace[];
  artifactIds: string[];
  createdAt: string;
}

export interface AgentArtifact {
  id: string;
  docId: string;
  sessionId: string | null;
  title: string;
  kind: AgentArtifactKind;
  markdown: string;
  citations: number[];
  /** Relative path inside the document's managed folder when materialized on disk (e.g. `artifacts/...md`). */
  filePath?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LibraryDocumentStats {
  docId: string;
  dirPath: string;
  hasSourcePdf: boolean;
  pdfBytes: number;
  dbBytes: number;
  artifactCount: number;
  totalBytes: number;
}

export interface LibraryStats {
  rootDir: string;
  documentCount: number;
  artifactCount: number;
  pdfBytes: number;
  dbBytes: number;
  totalBytes: number;
  docs: LibraryDocumentStats[];
}

export interface AgentRunRequest {
  sessionId: string;
  docId: string;
  /** Optional multi-paper Research Workspace ID binding multiple library PDFs into this turn. */
  workspaceId?: string;
  prompt: string;
  /** 0-based page currently visible in the reader, if any. */
  currentPage?: number;
  /** Optional text currently selected by the user in the reader. */
  selection?: {
    text: string;
    pageIndex?: number;
    nodeId?: string;
  };
  /** Optional supplementary files attached to this turn (images, CSV/XLSX, JSON/SVD, DOCX/PPTX, auxiliary PDFs). */
  attachmentIds?: string[];
  /** Optional override for interactive latency vs depth (`off` .. `xhigh`). */
  reasoningEffort?: ModelReasoningEffort;
  /** Enable online web search & academic literature search tools for this turn. */
  webSearch?: boolean;
  /** Optional Skill ID explicitly activated by the user (Progressive Disclosure Tier 1). */
  skillId?: string;
  /** Optional cap on multi-step tool loop turns (defaults to 12). */
  maxTurns?: number;
  /** Disable `inspect_page_image` when running with a text-only LLM endpoint (e.g. `deepseek-chat`). */
  disableVision?: boolean;
  /** Adaptive multi-agent collaboration (`'auto'` enables `dispatch_subagents` & `verify_answer`; `'off'` keeps strict single-agent). */
  multiAgentMode?: MultiAgentMode;
}

export type AgentEvent =
  | { type: 'run_start'; runId: string; sessionId: string; userMessage: AgentMessage }
  | { type: 'text_delta'; runId: string; delta: string }
  | { type: 'tool_start'; runId: string; trace: AgentToolTrace }
  | { type: 'tool_end'; runId: string; trace: AgentToolTrace }
  | { type: 'subagent_update'; runId: string; subagent: AgentSubagentRun }
  | { type: 'artifact_saved'; runId: string; artifact: AgentArtifact }
  | { type: 'navigate'; runId: string; pageIndex: number }
  | { type: 'context_stats'; runId: string; stats: AgentContextStats }
  | { type: 'ui_action'; runId: string; action: AgentUiAction }
  | { type: 'run_done'; runId: string; message: AgentMessage; session: AgentSession }
  | { type: 'run_error'; runId: string; message: string };
