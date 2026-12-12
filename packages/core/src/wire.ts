/**
 * Wire protocol v2 between the UI and the local engine.
 *
 * Commands carry a request id so retries are idempotent. Events carry a
 * per-document sequence number taken from the engine's transactional
 * outbox: a client restores state with `getSnapshot` (which returns the
 * sequence it reflects) and then `subscribe(afterSeq)`, dropping anything
 * at or below a sequence it has already applied. Transient progress
 * (block states, usage, notices) is not persisted and carries the latest
 * persisted sequence with `transient: true`.
 */

import type { Block, BlockState, DocumentInfo, NodeId, OutlineEntry, PageInfo, ReferenceEntry, Segment } from './ast';
import type { EngineEvent, TranslationPriority, UsageTotals, SessionActivity } from './protocol';
import type { Annotation } from './annotation';
import type { GlossaryEntry } from './documentMemory';
import type { TargetLayoutMode, TargetLayoutPlan } from './targetLayout';
import type { PageQuality } from './pageQuality';
import type { VisualReviewReport } from './visualReview';

export const PROTOCOL_VERSION = 2;

export type EngineCommand =
  /** The UI passes the bytes it already holds; the engine never reads paths the UI names. */
  | { type: 'openDocument'; name: string; data: Uint8Array; managedDocId?: string; password?: string }
  | { type: 'closeDocument'; docId: string }
  | { type: 'getSnapshot'; docId: string }
  | { type: 'subscribe'; docId: string; afterSeq: number }
  | { type: 'unsubscribe'; docId: string }
  | { type: 'requestTranslation'; docId: string; nodeIds: NodeId[] | 'all'; priority: TranslationPriority }
  | { type: 'reprioritize'; docId: string; visible: NodeId[]; nearby: NodeId[] }
  | { type: 'retranslate'; docId: string; nodeId: NodeId }
  /** Commits a user-edited manual translation revision for a block or single sentence. */
  | { type: 'editTranslation'; docId: string; nodeId: NodeId; text: string; segmentIndex?: number }
  /** Pauses queued work until resume; in-flight requests finish and commit. */
  | { type: 'cancel'; docId: string }
  /** Resumes a user pause or work paused by an auth or quota problem. */
  | { type: 'resume'; docId: string }
  | { type: 'saveAnnotation'; docId: string; annotation: Annotation }
  | { type: 'deleteAnnotation'; docId: string; annotationId: string }
  | { type: 'saveGlossaryEntry'; docId: string; entry: GlossaryEntry }
  | { type: 'deleteGlossaryEntry'; docId: string; entryId: string }
  | { type: 'requestTargetLayout'; docId: string; pageIndex: number; mode: TargetLayoutMode; force?: boolean };

export type EngineCommandType = EngineCommand['type'];

export interface CommandEnvelope {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  command: EngineCommand;
}

export interface CommandError {
  code: 'invalid' | 'not_found' | 'busy' | 'resync_required' | 'internal';
  message: string;
}

export type CommandResultValue =
  | { type: 'opened'; doc: DocumentInfo }
  | { type: 'snapshot'; snapshot: DocumentSnapshot }
  | { type: 'ok' };

export interface CommandResult {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  ok: boolean;
  value?: CommandResultValue;
  error?: CommandError;
}

export interface EventEnvelope {
  protocolVersion: typeof PROTOCOL_VERSION;
  docId: string;
  seq: number;
  /** Not persisted; a snapshot already reflects its effect. */
  transient?: true;
  requestId?: string;
  emittedAt: string;
  event: EngineEvent;
}

export interface BlockTranslationSnapshot {
  state: BlockState;
  segments: Segment[];
  revisionId?: string;
  activeRevisionId?: string;
  candidateRevisionId?: string;
  candidateSegments?: Segment[];
}

/** Everything a client needs to render a document, consistent with `seq`. */
export interface DocumentSnapshot {
  visualReviews?: VisualReviewReport[];
  activity?: SessionActivity;
  seq: number;
  doc: DocumentInfo;
  pages: PageInfo[];
  /** Blocks per page in reading order; null for pages not analysed yet. */
  pageBlocks: (Block[] | null)[];
  analyzed: boolean;
  outline: OutlineEntry[];
  references: ReferenceEntry[];
  translations: Record<NodeId, BlockTranslationSnapshot>;
  usage: UsageTotals;
  annotations: Annotation[];
  glossary: GlossaryEntry[];
  targetLayouts: TargetLayoutPlan[];
  pageQualities: (PageQuality | null)[];
}

/** Messages the engine sends on a client port. */
export type EngineMessage =
  | { kind: 'result'; result: CommandResult }
  | { kind: 'event'; envelope: EventEnvelope }
  /** The client asked for events the outbox no longer holds; fetch a snapshot. */
  | { kind: 'resync'; docId: string };
