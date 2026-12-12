/**
 * DocumentHarness: the engine's kernel.
 *
 * It owns the open document sessions, the shared request gate and the
 * model configuration, and dispatches protocol commands. Transports
 * (MessagePort, tests) only deliver envelopes; they hold no state.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  PROTOCOL_VERSION,
  normalizeModelExecutionLimits,
  normalizeTranslationConfig,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  type CommandEnvelope,
  type CommandResult,
  type CommandResultValue,
  type EngineCommand,
  type EngineMessage,
  type EventEnvelope,
  type EvidenceRenderInput,
  type GlossaryEntry,
  type RenderedEvidence,
  type TranslationConfig,
} from '@babelpaper/core';
import { ANALYZER_VERSION, pdfLoader, type DocumentLoader } from '../pdf/source';
import { ModelUnavailableError, type ModelDriver } from '../providers/ModelDriver';
import { PiModelDriver, type ModelProfile, type PiDriverOptions } from '../providers/PiModelDriver';
import { ProjectBusyError, ProjectStore } from '../store/ProjectStore';
import { InvalidCommandError } from '../store/validation';
import type { EmbeddingProvider } from '../index/embeddingProvider';
import type { SearchRuntimeConfig } from '../search/types';
import { errorMessage, hashOf, sha256 } from '../util';
import { DocumentSession, type SessionSettings } from './DocumentSession';
import { RequestGate } from './scheduling';

export interface EngineConfig {
  /** null when no API key is configured for the selected provider. */
  profile: ModelProfile | null;
  concurrency: number;
  layoutProfile?: ModelProfile | null;
  layoutEnabled?: boolean;
  sourceRepairEnabled?: boolean;
  visualReviewEnabled?: boolean;
  /** Runtime web & academic literature search settings + decrypted search API keys. */
  searchConfig?: SearchRuntimeConfig;
  /** Optional Dense Embedding provider for SQLite Hybrid Search (Dense + BM25 + Symbol RRF). */
  embeddingProvider?: EmbeddingProvider | null;
  /** Multi-language source/target & style configuration for block translation. */
  translationConfig?: Partial<TranslationConfig>;
}

export interface HarnessOptions {
  /** Directory holding one `.babel` project per document (keyed by file hash). */
  projectsDir: string;
  /** Optional custom resolver for per-document `.babel` database paths (used by ManagedLibrary). */
  resolveProjectPath?: (docId: string) => string;
  /** Optional resolver for per-document persistent FTS5 `search.sqlite` index paths. */
  resolveSearchIndexPath?: (docId: string) => string;
  /** Optional provider returning cross-document global glossary entries for a target language. */
  getGlobalGlossary?: (targetLang?: string) => GlossaryEntry[];
  loader?: DocumentLoader;
  /** Overrides the model, e.g. a fake one for tests and offline development. */
  driverFactory?: (profile: ModelProfile | null) => Promise<ModelDriver>;
  piOptions?: PiDriverOptions;
  renderEvidence?(input: EvidenceRenderInput, signal: AbortSignal): Promise<RenderedEvidence>;
}

/** A client connection: receives results and the events of documents it subscribed to. */
export interface HarnessClient {
  send(message: EngineMessage): void;
}

type Failure = { code: NonNullable<CommandResult['error']>['code']; message: string };

class CommandFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message);
  }
}

export class DocumentHarness {
  private readonly sessions = new Map<string, DocumentSession>();
  private readonly subscribers = new Map<string, Set<HarnessClient>>();
  private readonly gate = new RequestGate(3);
  private config: EngineConfig = { profile: null, concurrency: 3 };
  private driver: Promise<ModelDriver> | null = null;
  private layoutDriver: Promise<ModelDriver> | null = null;
  private readonly loader: DocumentLoader;

  constructor(private readonly options: HarnessOptions) {
    this.loader = options.loader ?? pdfLoader;
    mkdirSync(options.projectsDir, { recursive: true });
  }

  configure(config: EngineConfig): void {
    const profileChanged = JSON.stringify(config.profile) !== JSON.stringify(this.config.profile);
    const layoutChanged = JSON.stringify(config.layoutProfile) !== JSON.stringify(this.config.layoutProfile) || config.layoutEnabled !== this.config.layoutEnabled
      || config.visualReviewEnabled !== this.config.visualReviewEnabled;
    const translationChanged =
      JSON.stringify(normalizeTranslationConfig(config.translationConfig)) !==
      JSON.stringify(normalizeTranslationConfig(this.config.translationConfig));
    this.config = config;
    if (profileChanged) this.driver = null;
    if (layoutChanged) this.layoutDriver = null;
    if (profileChanged || layoutChanged || translationChanged) {
      for (const session of this.sessions.values()) session.settingsChanged();
    }
    // setLimit notifies sessions synchronously. Reset/cancel old configuration
    // before it can schedule the first page under the new configuration.
    this.gate.setLimit(config.concurrency);
  }

  getSearchConfig(): SearchRuntimeConfig | undefined {
    return this.config.searchConfig;
  }

  getEmbeddingProvider(): EmbeddingProvider | null {
    return this.config.embeddingProvider ?? null;
  }

  getContextWindowTokens(): number {
    return this.config.profile?.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  }

  private settings = (): SessionSettings => {
    const profile = this.config.layoutProfile ?? this.config.profile;
    return { layoutEnabled: !!this.config.layoutEnabled,
      visualReviewEnabled: !!this.config.visualReviewEnabled && !!this.options.renderEvidence,
      executionLimits: normalizeModelExecutionLimits(profile?.executionLimits),
      layoutContextWindowTokens: profile?.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
      translationExecutionLimits: normalizeModelExecutionLimits(this.config.profile?.executionLimits),
      translationConfig: normalizeTranslationConfig(this.config.translationConfig),
      sourceRepairEnabled: !!this.config.sourceRepairEnabled, layoutModelKey: hashOf(profile ? [profile.provider, profile.model, profile.baseUrl,
        profile.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS, normalizeModelExecutionLimits(profile.executionLimits)] : 'offline') };
  };

  private getLayoutDriver = (): Promise<ModelDriver> => {
    if (!this.layoutDriver) {
      const profile = this.config.layoutProfile ?? this.config.profile;
      const created = this.options.driverFactory ? this.options.driverFactory(profile)
        : profile ? PiModelDriver.create(profile, this.options.piOptions)
          : Promise.reject(new ModelUnavailableError('auth', '排版模型尚未配置 API Key'));
      this.layoutDriver = created.catch((error: unknown) => { this.layoutDriver = null; throw error; });
    }
    return this.layoutDriver;
  };

  private getDriver = (): Promise<ModelDriver> => {
    if (!this.driver) {
      const profile = this.config.profile;
      const factory = this.options.driverFactory;
      const created = factory
        ? factory(profile)
        : profile
          ? PiModelDriver.create(profile, this.options.piOptions)
          : Promise.reject(new ModelUnavailableError('auth', '尚未设置 API Key，请在设置中填写后继续翻译。'));
      // A failed setup is not cached; the next request tries again.
      this.driver = created.catch((error: unknown) => {
        this.driver = null;
        throw error;
      });
    }
    return this.driver;
  };

  /** Read-only session lookup for companion runtimes (e.g. Document Agent, web dev middleware). */
  getSession(docId: string): DocumentSession | undefined {
    return this.sessions.get(docId);
  }

  /** Exposes the active model driver so the Document Agent shares the user's configured provider/key. */
  getModelDriver(): Promise<ModelDriver> {
    return this.getDriver();
  }

  /** Returns the current engine configuration (without exposing keys to renderers). */
  getEngineConfig(): EngineConfig {
    return this.config;
  }

  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.close()));
    this.sessions.clear();
    this.subscribers.clear();
  }

  /** Forgets a client (its port closed). */
  disconnect(client: HarnessClient): void {
    for (const set of this.subscribers.values()) set.delete(client);
  }

  async dispatch(envelope: CommandEnvelope, client: HarnessClient): Promise<CommandResult> {
    const base = { protocolVersion: PROTOCOL_VERSION, requestId: envelope.requestId } as const;
    if (envelope.protocolVersion !== PROTOCOL_VERSION) {
      return { ...base, ok: false, error: { code: 'invalid', message: `unsupported protocol ${envelope.protocolVersion}` } };
    }
    try {
      const value = await this.execute(envelope.command, client);
      return { ...base, ok: true, value };
    } catch (error) {
      const failure: Failure =
        error instanceof CommandFailure ? error.failure : { code: error instanceof InvalidCommandError ? 'invalid' : 'internal', message: errorMessage(error) };
      return { ...base, ok: false, error: failure };
    }
  }

  private session(docId: string): DocumentSession {
    const session = this.sessions.get(docId);
    if (!session) throw new CommandFailure({ code: 'not_found', message: `document ${docId} is not open` });
    return session;
  }

  private async execute(command: EngineCommand, client: HarnessClient): Promise<CommandResultValue> {
    switch (command.type) {
      case 'openDocument':
        return { type: 'opened', doc: await this.open(command.name, command.data, command.password) };
      case 'closeDocument': {
        const session = this.sessions.get(command.docId);
        this.sessions.delete(command.docId);
        this.subscribers.delete(command.docId);
        await session?.close();
        return { type: 'ok' };
      }
      case 'getSnapshot':
        return { type: 'snapshot', snapshot: this.session(command.docId).snapshot() };
      case 'subscribe': {
        const session = this.session(command.docId);
        const backlog = session.eventsAfter(command.afterSeq);
        this.addSubscriber(command.docId, client);
        if (backlog === null) client.send({ kind: 'resync', docId: command.docId });
        else for (const envelope of backlog) client.send({ kind: 'event', envelope });
        return { type: 'ok' };
      }
      case 'unsubscribe':
        this.subscribers.get(command.docId)?.delete(client);
        return { type: 'ok' };
      case 'requestTranslation':
        this.session(command.docId).requestTranslation(command.nodeIds, command.priority);
        return { type: 'ok' };
      case 'reprioritize':
        this.session(command.docId).reprioritize(command.visible, command.nearby);
        return { type: 'ok' };
      case 'retranslate':
        this.session(command.docId).retranslate(command.nodeId);
        return { type: 'ok' };
      case 'editTranslation':
        this.session(command.docId).editTranslation(command.nodeId, command.text, command.segmentIndex);
        return { type: 'ok' };
      case 'cancel':
        this.session(command.docId).cancel();
        return { type: 'ok' };
      case 'resume':
        this.session(command.docId).resume();
        return { type: 'ok' };
      case 'saveAnnotation':
        this.session(command.docId).saveAnnotation(command.annotation);
        return { type: 'ok' };
      case 'deleteAnnotation':
        this.session(command.docId).deleteAnnotation(command.annotationId);
        return { type: 'ok' };
      case 'saveGlossaryEntry':
        this.session(command.docId).saveGlossaryEntry(command.entry);
        return { type: 'ok' };
      case 'deleteGlossaryEntry':
        this.session(command.docId).deleteGlossaryEntry(command.entryId);
        return { type: 'ok' };
      case 'requestTargetLayout':
        this.session(command.docId).requestTargetLayout(command.pageIndex, command.mode, command.force);
        return { type: 'ok' };
    }
  }

  private addSubscriber(docId: string, client: HarnessClient): void {
    let set = this.subscribers.get(docId);
    if (!set) this.subscribers.set(docId, (set = new Set()));
    set.add(client);
  }

  private publish = (envelope: EventEnvelope): void => {
    for (const client of this.subscribers.get(envelope.docId) ?? []) client.send({ kind: 'event', envelope });
  };

  /**
   * Opens the project for a PDF, creating it on first sight. The project is
   * keyed by the file's hash, so reopening the same paper restores its
   * translations; a renamed copy maps to the same project.
   */
  private async open(name: string, data: Uint8Array, password?: string): Promise<import('@babelpaper/core').DocumentInfo> {
    if (!(data instanceof Uint8Array) || data.byteLength === 0) {
      throw new CommandFailure({ code: 'invalid', message: 'empty file' });
    }
    const fileHash = sha256(data);
    const docId = `doc-${fileHash.slice(0, 24)}`;
    const existing = this.sessions.get(docId);
    if (existing) return existing.info;

    const path = this.options.resolveProjectPath
      ? this.options.resolveProjectPath(docId)
      : join(this.options.projectsDir, `${docId}.babel`);
    let store: ProjectStore;
    try {
      store = ProjectStore.open(path);
    } catch (error) {
      if (error instanceof ProjectBusyError) throw new CommandFailure({ code: 'busy', message: error.message });
      throw error;
    }
    try {
      const project = store.getProject();
      if (project && !project.analyzed && ![1, 2, 3, ANALYZER_VERSION].includes(project.analyzerVersion)) {
        // Known analyzers share the persisted node/cross-page state schema.
        // Continue remaining pages without replacing completed nodes or notes.
        // Unknown formats must never erase a partially translated project.
        throw new CommandFailure({ code: 'invalid', message: '工程的解析版本不兼容，已保留原工程文件；请使用兼容版本打开。' });
      }
      const source = await this.loader.load(project ? (store.getAsset(project.fileHash) ?? data) : data, name, { password });
      if (!project) {
        const tCfg = normalizeTranslationConfig(this.config.translationConfig);
        store.transaction(() =>
          store.createProject({
            docId,
            title: source.title,
            fileName: name,
            fileHash,
            data,
            pages: source.pages,
            sourceLang: tCfg.sourceLang,
            targetLang: tCfg.targetLang,
            analyzerVersion: ANALYZER_VERSION,
          }),
        );
      }
      const session = new DocumentSession({
        store,
        searchIndexPath: this.options.resolveSearchIndexPath?.(docId),
        embeddingProvider: () => this.config.embeddingProvider ?? null,
        globalGlossary: this.options.getGlobalGlossary,
        gate: this.gate,
        driver: this.getDriver,
        layoutDriver: this.getLayoutDriver,
        settings: this.settings,
        renderEvidence: this.options.renderEvidence,
        publish: this.publish,
      });
      this.sessions.set(docId, session);
      session.start(source);
      return session.info;
    } catch (error) {
      store.close();
      throw error;
    }
  }
}

