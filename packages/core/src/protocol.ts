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

export type ErrorCode =
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'network'
  | 'content_filter'
  | 'parse'
  | 'internal';

export type TranslationPriority = 'visible' | 'nearby' | 'context' | 'background';

export type EngineEvent =
  | { type: 'documentOpened'; doc: DocumentInfo; pages: PageInfo[] }
  /** Page analysis streams in page by page. */
  | { type: 'pageLayoutReady'; docId: string; pageIndex: number; blocks: Block[] }
  /** Sent once every page has been analysed. */
  | { type: 'documentAnalyzed'; docId: string; outline: OutlineEntry[]; references: ReferenceEntry[] }
  | { type: 'blockState'; docId: string; nodeId: NodeId; state: BlockState }
  /** A finished sentence; the UI appends it without touching earlier segments. */
  | { type: 'segmentCommitted'; docId: string; nodeId: NodeId; segment: Segment }
  /** Final content for a block; replaces any streamed segments. */
  | { type: 'blockCommitted'; docId: string; nodeId: NodeId; segments: Segment[] }
  /** Cumulative usage for the document. */
  | { type: 'usage'; docId: string; inputTokens: number; outputTokens: number; cost: number }
  | {
      type: 'error';
      docId?: string;
      nodeId?: NodeId;
      code: ErrorCode;
      message: string;
      retryable: boolean;
    };

export type EngineEventType = EngineEvent['type'];

export interface CostEstimate {
  blocks: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

export interface OpenDocumentRequest {
  /** Absolute path on disk; a local engine reads the file itself. */
  path: string;
  /** Raw bytes, for engines that cannot access the file system. */
  data?: Uint8Array;
}

export interface EngineClient {
  /** Human-readable engine name, shown in the status bar. */
  readonly name: string;
  /** True for engines that produce placeholder output. */
  readonly simulated: boolean;
  openDocument(req: OpenDocumentRequest): Promise<DocumentInfo>;
  closeDocument(docId: string): Promise<void>;
  requestTranslation(docId: string, nodeIds: NodeId[], priority: TranslationPriority): Promise<void>;
  /** Viewport moved; in-flight requests are not cancelled. */
  reprioritize(docId: string, visible: NodeId[], nearby: NodeId[]): Promise<void>;
  retranslate(docId: string, nodeId: NodeId): Promise<void>;
  /** `'all'` means every translatable block not yet committed. */
  estimateCost(docId: string, nodeIds: NodeId[] | 'all'): Promise<CostEstimate>;
  /** Stops queued work; already committed blocks are kept. */
  cancel(docId: string): Promise<void>;
  /** Returns an unsubscribe function. */
  subscribe(listener: (event: EngineEvent) => void): () => void;
}
