/**
 * EngineClient over a MessagePort to the engine utility process.
 *
 * It translates the UI's `EngineClient` calls into v2 command envelopes and
 * keeps the UI consistent across reconnects: after an engine restart or a
 * dropped port it re-opens the document, applies a single checkpoint and
 * subscribes from the snapshot's sequence. Persisted
 * events at or below the last applied sequence are dropped, so delivery
 * is at least once on the wire and exactly once for the UI.
 */

import {
  PROTOCOL_VERSION,
  type CommandResultValue,
  type DocumentInfo,
  type DocumentSnapshot,
  type EngineClient,
  type EngineCommand,
  type EngineEvent,
  type EngineMessage,
  type NodeId,
  type OpenDocumentRequest,
  type TranslationPriority,
} from '@babelpaper/core';

/** How the client obtains a port; called again whenever the engine restarts. */
export interface PortSource {
  connect(): Promise<{ port: MessagePort; simulated: boolean }>;
  /** Registers a callback for engine restarts; the client then reconnects. */
  onRestart(listener: () => void): void;
}

interface Pending {
  resolve(value: CommandResultValue | undefined): void;
  reject(error: Error): void;
}

interface OpenDoc {
  docId: string;
  name: string;
  data: Uint8Array;
  managedDocId?: string;
  password?: string;
  /** Highest persisted sequence applied to the UI. */
  seq: number;
}

export class PortEngineClient implements EngineClient {
  readonly name = '翻译引擎';
  simulated = false;

  private port: MessagePort | null = null;
  private ready: Promise<void> | null = null;
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  private doc: OpenDoc | null = null;
  private nextRequest = 1;
  private refreshing: Promise<void> | null = null;
  private suppressDocId: string | null = null;

  constructor(private readonly source: PortSource) {
    source.onRestart(() => void this.reconnect());
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: EngineEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  // ------------------------------------------------------------ connection

  private ensurePort(): Promise<void> {
    this.ready ??= this.source.connect().then(({ port, simulated }) => {
      this.simulated = simulated;
      this.port = port;
      port.onmessage = (event: MessageEvent<EngineMessage>) => this.receive(event.data);
      port.start();
    });
    return this.ready;
  }

  private async reconnect(): Promise<void> {
    this.port?.close();
    this.port = null;
    this.ready = null;
    for (const pending of this.pending.values()) pending.reject(new Error('引擎已重启'));
    this.pending.clear();
    const doc = this.doc;
    if (!doc) return;
    try {
      await this.ensurePort();
      await this.send({ type: 'openDocument', name: doc.name, data: doc.data, managedDocId: doc.managedDocId, password: doc.password });
      await this.resync(doc);
    } catch (error) {
      this.emit({ type: 'error', docId: doc.docId, code: 'internal', message: `重新连接引擎失败：${String(error)}`, retryable: true });
    }
  }

  private receive(message: EngineMessage): void {
    switch (message.kind) {
      case 'result': {
        const pending = this.pending.get(message.result.requestId);
        if (!pending) return;
        this.pending.delete(message.result.requestId);
        if (message.result.ok) pending.resolve(message.result.value);
        else pending.reject(new Error(message.result.error?.message ?? 'engine error'));
        return;
      }
      case 'event': {
        const { envelope } = message;
        if (envelope.docId === this.suppressDocId) return;
        const doc = this.doc;
        if (!doc || envelope.docId !== doc.docId) return;
        if (!envelope.transient) {
          if (envelope.seq <= doc.seq) return;
          doc.seq = envelope.seq;
        }
        this.emit(envelope.event);
        return;
      }
      case 'resync':
        if (this.doc?.docId === message.docId) void this.resync(this.doc);
        return;
    }
  }

  private async send(command: EngineCommand): Promise<CommandResultValue | undefined> {
    await this.ensurePort();
    const requestId = `r${this.nextRequest++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      this.port!.postMessage({ protocolVersion: PROTOCOL_VERSION, requestId, command });
    });
  }

  /** Replaces UI state with a fresh snapshot, then follows events after it. */
  private async resync(doc: OpenDoc): Promise<void> {
    const value = await this.send({ type: 'getSnapshot', docId: doc.docId });
    if (value?.type !== 'snapshot' || this.doc !== doc) return;
    this.applySnapshot(value.snapshot);
    doc.seq = value.snapshot.seq;
    await this.send({ type: 'subscribe', docId: doc.docId, afterSeq: doc.seq });
  }

  /** One bounded checkpoint, not thousands of synthetic per-sentence events. */
  private applySnapshot(snapshot: DocumentSnapshot): void {
    const { docId } = snapshot.doc;
    this.emit({ type: 'snapshotRestored', snapshot });
    this.emit({ type: 'annotationsLoaded', docId, annotations: snapshot.annotations });
    this.emit({ type: 'glossaryUpdated', docId, entries: snapshot.glossary });
  }

  refreshSnapshot(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const doc = this.doc;
    if (!doc) return Promise.resolve();
    this.suppressDocId = doc.docId;
    this.refreshing = (async () => {
      try {
        await this.send({ type: 'unsubscribe', docId: doc.docId });
        const value = await this.send({ type: 'getSnapshot', docId: doc.docId });
        if (value?.type !== 'snapshot' || this.doc !== doc) return;
        this.applySnapshot(value.snapshot); doc.seq = value.snapshot.seq;
      } finally {
        this.suppressDocId = null;
        try { if (this.doc === doc) await this.send({ type: 'subscribe', docId: doc.docId, afterSeq: doc.seq }); }
        finally { this.refreshing = null; }
      }
    })();
    return this.refreshing;
  }

  // --------------------------------------------------------------- commands

  async openDocument(req: OpenDocumentRequest): Promise<DocumentInfo> {
    if (!req.data && !req.managedDocId) throw new Error('需要文件内容');
    const data = req.data ?? new Uint8Array(0);
    const name = req.path.split(/[\\/]/).pop() ?? req.path;
    const value = await this.send({ type: 'openDocument', name, data, managedDocId: req.managedDocId, password: req.password });
    if (value?.type !== 'opened') throw new Error('engine did not open the document');
    const doc: OpenDoc = { docId: value.doc.docId, name, data, managedDocId: req.managedDocId, password: req.password, seq: 0 };
    this.doc = doc;
    await this.resync(doc);
    return value.doc;
  }

  async closeDocument(docId: string): Promise<void> {
    if (this.doc?.docId === docId) this.doc = null;
    await this.send({ type: 'closeDocument', docId });
  }

  async requestTranslation(docId: string, nodeIds: NodeId[] | 'all', priority: TranslationPriority): Promise<void> {
    if (nodeIds.length) await this.send({ type: 'requestTranslation', docId, nodeIds, priority });
  }

  async reprioritize(docId: string, visible: NodeId[], nearby: NodeId[]): Promise<void> {
    await this.send({ type: 'reprioritize', docId, visible, nearby });
  }

  async retranslate(docId: string, nodeId: NodeId): Promise<void> {
    await this.send({ type: 'retranslate', docId, nodeId });
  }

  async editTranslation(docId: string, nodeId: NodeId, text: string, segmentIndex?: number): Promise<void> {
    await this.send({ type: 'editTranslation', docId, nodeId, text, segmentIndex });
  }

  async cancel(docId: string): Promise<void> {
    await this.send({ type: 'cancel', docId });
  }

  async resume(docId: string): Promise<void> {
    await this.send({ type: 'resume', docId });
  }

  async saveAnnotation(docId: string, annotation: import('@babelpaper/core').Annotation): Promise<void> {
    await this.send({ type: 'saveAnnotation', docId, annotation });
  }

  async deleteAnnotation(docId: string, annotationId: string): Promise<void> {
    await this.send({ type: 'deleteAnnotation', docId, annotationId });
  }

  async saveGlossaryEntry(docId: string, entry: import('@babelpaper/core').GlossaryEntry): Promise<void> {
    await this.send({ type: 'saveGlossaryEntry', docId, entry });
  }

  async deleteGlossaryEntry(docId: string, entryId: string): Promise<void> {
    await this.send({ type: 'deleteGlossaryEntry', docId, entryId });
  }

  async requestTargetLayout(docId: string, pageIndex: number, mode: import('@babelpaper/core').TargetLayoutMode, force = false): Promise<void> {
    await this.send({ type: 'requestTargetLayout', docId, pageIndex, mode, force });
  }
}
