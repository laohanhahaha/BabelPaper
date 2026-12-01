import type { BBox } from './ast';
import type { DocumentSnapshot } from './wire';
import type { TargetLayoutMode } from './targetLayout';

export interface EvidenceNodeGeometry { nodeId: string; rect: BBox }

export interface LayoutDiagnostic {
  code: 'horizontal-overflow' | 'outside-page' | 'overlap' | 'detached-caption';
  nodeIds: string[];
  message: string;
  /** Measured CSS/page units, not image pixels. */
  measurements?: Record<string, number>;
}

/** Images come from the same renderer as the reader, with a frozen snapshot. */
export interface EvidenceRequest {
  pageIndex: number;
  mode: 'source' | TargetLayoutMode;
  region?: BBox;
  scale?: number;
  /** Resolve current rendered node geometry, including immediate neighbours; avoids stale crop coordinates. */
  nodeIds?: string[];
  /** Internal reference geometry for expanding a local crop when other blocks move. */
  referenceGeometry?: EvidenceNodeGeometry[];
}
export interface EvidenceRenderInput {
  data: Uint8Array;
  snapshot: DocumentSnapshot;
  request: EvidenceRequest;
}
export interface RenderedEvidence {
  data: string;
  mimeType: 'image/png';
  width: number;
  height: number;
  /** Output pixel rectangles; these identify visible nodes in this image. */
  nodes: Array<{ nodeId: string; rect: BBox }>;
  /** All node rectangles in page CSS units, including those outside a crop. */
  geometry?: EvidenceNodeGeometry[];
  diagnostics: string[];
  layoutDiagnostics?: LayoutDiagnostic[];
  /** Mapping from output image pixels to the rendered page's CSS coordinates. */
  coordinates?: { pageOriginInImage: readonly [number, number]; pixelsPerPageUnit: readonly [number, number]; pageSize: readonly [number, number] };
}
export interface VisualReviewReport {
  pageIndex: number;
  mode: TargetLayoutMode;
  inputHash: string;
  summary: string;
  unresolved: string[];
  evidence: Array<{ pageIndex: number; mode: EvidenceRequest['mode']; candidate: boolean }>;
  changedNodes: string[];
  completedAt: string;
  workflow?: 'page-v1' | 'batch-v2' | 'defect-v3';
  batchId?: string;
  rounds?: number;
  coveredPages?: number[];
  semanticReviewed?: boolean;
  defects?: Array<{ nodeIds: string[]; kind: string; description: string; status: 'repaired' | 'unresolved' | 'unsupported' }>;
}
