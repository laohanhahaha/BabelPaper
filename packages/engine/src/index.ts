export { DocumentHarness, type EngineConfig, type HarnessClient, type HarnessOptions } from './harness/DocumentHarness';
export { DocumentSession } from './harness/DocumentSession';
export { RequestGate } from './harness/scheduling';
export { ProjectStore, ProjectBusyError } from './store/ProjectStore';
export { pdfLoader, ANALYZER_VERSION, type DocumentLoader, type NativeOutlineItem, type OpenedSource } from './pdf/source';
export { FakeModelDriver, fakeTranslation, type FakeModelOptions, type FakeResponse } from './providers/FakeModelDriver';
export { PiModelDriver, type ModelProfile, type PiDriverOptions, type ProviderKind } from './providers/PiModelDriver';
export { fetchProviderModels, type DiscoveredModel, type FetchModelsRequest } from './providers/fetchModels';
export { classifyError, ModelUnavailableError, type ModelCall, type ModelCallResult, type ModelDriver, type ModelError } from './providers/ModelDriver';
export { AgentStore, type AgentStoreOptions } from './agent/AgentStore';
export { DocumentAgent, type DocumentAgentOptions } from './agent/DocumentAgent';
export {
  classifyAttachment,
  extractAttachmentText,
  extractDocxContent,
  extractPptxSlides,
  parseDelimitedTable,
  parseTabularAttachment,
  parseXlsxSheets,
  queryJsonPath,
  queryTabularAttachment,
  readTextLineRange,
  readZipEntries,
  searchTextLines,
  sniffImageDimensions,
  summarizeAttachmentBytes,
  type ParsedSheet,
  type TabularQueryResult,
} from './agent/attachmentParser';
export { compactConversationHistory, estimateMessageTokens, pruneStaleToolResults } from './agent/contextManager';
export {
  SearchIndex,
  extractTechnicalSymbols,
  type ExtractedSymbol,
  type SearchHit,
  type SearchOptions,
  type SymbolHit,
} from './index/SearchIndex';
export { ManagedLibrary, type ManagedLibraryOptions } from './library/ManagedLibrary';
export type {
  AgentArtifact,
  AgentArtifactKind,
  AgentAttachment,
  AgentEvent,
  AgentMessage,
  AgentRunRequest,
  AgentSession,
  AgentToolTrace,
  AttachmentColumnSchema,
  AttachmentKind,
  AttachmentSummary,
  EvidenceMethod,
  LibraryDocumentStats,
  LibraryStats,
  PageEvidenceRecord,
  SourceEvidenceMethod,
  SourceEvidenceRecord,
  WorkspaceDocument,
} from './agent/types';
