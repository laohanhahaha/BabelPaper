/**
 * Contract between the UI and a translation engine.
 *
 * The desktop app talks to the engine only through `EngineClient`.
 * Implementations: an in-process mock (frontend development), a
 * MessagePort client (local engine) and a WebSocket client (cloud).
 */

import type {
  Block,
  BlockState,
  DocumentInfo,
  NodeId,
  OutlineEntry,
  PageInfo,
  ReferenceEntry,
  Segment,
} from './ast';
import type { Annotation } from './annotation';
import type { GlossaryEntry } from './documentMemory';
import type { TargetLayoutMode, TargetLayoutPlan } from './targetLayout';
import type { PageQuality } from './pageQuality';
import type { DocumentSnapshot } from './wire';
import type { VisualReviewReport } from './visualReview';

export type ErrorCode =
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'network'
  | 'content_filter'
  | 'parse'
  | 'internal';

/** Legacy wire labels; translation jobs always follow document order. */
export type TranslationPriority = 'visible' | 'nearby' | 'context' | 'background';

/** Live request phases; timestamps measure elapsed time, never estimated progress. */
export interface SessionActivity {
  paused: 'user' | ErrorCode | null;
  queued: number;
  requests: Array<{ nodeId: NodeId; phase: 'waiting' | 'receiving' | 'streaming' | 'retrying'; since: number; retryAt?: number }>;
  layout: { pageIndex: number; mode: TargetLayoutMode; pageIndices?: number[]; modes?: TargetLayoutMode[]; since: number; visual?: boolean; round?: number; phase?: 'scan' | 'repair' } | null;
  layoutFallback?: { pageIndex: number; mode: TargetLayoutMode } | null;
}

export type EngineEvent =
  | { type: 'documentOpened'; doc: DocumentInfo; pages: PageInfo[] }
  | { type: 'snapshotRestored'; snapshot: DocumentSnapshot }
  | { type: 'sessionActivity'; docId: string; activity: SessionActivity }
  /** Page analysis streams in page by page; optional `page` updates dimensions on lazily opened mixed-size manuals. */
  | { type: 'pageLayoutReady'; docId: string; pageIndex: number; blocks: Block[]; quality?: PageQuality; page?: PageInfo }
  /** Sent once every page has been analysed. */
  | { type: 'documentAnalyzed'; docId: string; outline: OutlineEntry[]; references: ReferenceEntry[] }
  | { type: 'annotationsLoaded'; docId: string; annotations: Annotation[] }
  | { type: 'annotationSaved'; docId: string; annotation: Annotation }
  | { type: 'annotationDeleted'; docId: string; annotationId: string }
  | { type: 'glossaryUpdated'; docId: string; entries: GlossaryEntry[] }
  | { type: 'targetLayoutReady'; docId: string; plan: TargetLayoutPlan }
  | { type: 'visualReviewReady'; docId: string; report: VisualReviewReport }
  | { type: 'blockState'; docId: string; nodeId: NodeId; state: BlockState }
  /**
   * A translation revision opened for a block. Its segments (sentences kept
   * from an interrupted attempt, often none) replace what the UI shows.
   */
  | {
      type: 'translationStarted';
      docId: string;
      nodeId: NodeId;
      revisionId: string;
      generation: number;
      segments: Segment[];
    }
  /** A finished, validated and persisted sentence; the UI appends it without touching earlier segments. */
  | { type: 'segmentCommitted'; docId: string; nodeId: NodeId; segment: Segment; revisionId?: string; readyAtUnixMs?: number }
  /** Final content for a block; replaces any streamed segments. */
  | { type: 'blockCommitted'; docId: string; nodeId: NodeId; segments: Segment[]; revisionId?: string }
  /** Cumulative usage for the document. */
  | ({ type: 'usage'; docId: string } & UsageTotals)
  | {
      type: 'error';
      docId?: string;
      nodeId?: NodeId;
      code: ErrorCode;
      message: string;
      retryable: boolean;
    };

export type EngineEventType = EngineEvent['type'];

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
}

export interface OpenDocumentRequest {
  /** Absolute path on disk; a local engine reads the file itself. */
  path: string;
  /** Raw bytes, for engines that cannot access the file system. */
  data?: Uint8Array;
  /** Optional Managed Library docId so local/web engines can open straight from disk without re-uploading bytes. */
  managedDocId?: string;
  /** Optional user password for encrypted PDFs. */
  password?: string;
}

export interface EngineClient {
  /** Human-readable engine name, shown in the status bar. */
  readonly name: string;
  /** True for engines that produce placeholder output. */
  readonly simulated: boolean;
  openDocument(req: OpenDocumentRequest): Promise<DocumentInfo>;
  closeDocument(docId: string): Promise<void>;
  /** 'all' includes pages still being parsed and persists across restart. */
  requestTranslation(docId: string, nodeIds: NodeId[] | 'all', priority: TranslationPriority): Promise<void>;
  /** Legacy viewport hints are ignored; scrolling does not change translation work. */
  reprioritize(docId: string, visible: NodeId[], nearby: NodeId[]): Promise<void>;
  retranslate(docId: string, nodeId: NodeId): Promise<void>;
  /** Saves a manual user edit to a translated block (or specific sentence index) as a committed revision. */
  editTranslation?(docId: string, nodeId: NodeId, text: string, segmentIndex?: number): Promise<void>;
  /** Pauses queued work until resume; current requests finish and committed blocks are kept. */
  cancel(docId: string): Promise<void>;
  /** Continues a user pause or work paused by an auth or quota problem. */
  resume?(docId: string): Promise<void>;
  saveAnnotation?(docId: string, annotation: Annotation): Promise<void>;
  deleteAnnotation?(docId: string, annotationId: string): Promise<void>;
  saveGlossaryEntry?(docId: string, entry: GlossaryEntry): Promise<void>;
  deleteGlossaryEntry?(docId: string, entryId: string): Promise<void>;
  requestTargetLayout?(docId: string, pageIndex: number, mode: TargetLayoutMode, force?: boolean): Promise<void>;
  /** Replaces a lagging renderer's queue with persisted state and resumes from its sequence. */
  refreshSnapshot?(): Promise<void>;
  /** Returns an unsubscribe function. */
  subscribe(listener: (event: EngineEvent) => void): () => void;
}
