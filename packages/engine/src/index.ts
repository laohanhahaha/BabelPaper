export { DocumentHarness, type EngineConfig, type HarnessClient, type HarnessOptions } from './harness/DocumentHarness';
export { DocumentSession } from './harness/DocumentSession';
export { RequestGate } from './harness/scheduling';
export { ProjectStore, ProjectBusyError } from './store/ProjectStore';
export { pdfLoader, ANALYZER_VERSION, type DocumentLoader, type NativeOutlineItem, type OpenedSource } from './pdf/source';
export { FakeModelDriver, fakeTranslation, type FakeModelOptions, type FakeResponse } from './providers/FakeModelDriver';
export { PiModelDriver, type ModelProfile, type PiDriverOptions, type ProviderKind } from './providers/PiModelDriver';
export { fetchProviderModels, type DiscoveredModel, type FetchModelsRequest } from './providers/fetchModels';
export {
  classifyError,
  ModelUnavailableError,
  type ModelCall,
  type ModelCallResult,
  type ModelDriver,
  type ModelError,
  type NativeWebSearchCapability,
  type WebSourceCitation,
} from './providers/ModelDriver';
export {
  lookupPaper,
  searchArxiv,
  searchCrossref,
  searchLiterature,
  searchOpenAlex,
  searchPubMed,
  searchSemanticScholar,
  type LiteratureClientOptions,
} from './search/literatureSearch';
export { runWebSearch, type WebSearchCallOptions } from './search/webSearch';
export {
  DEFAULT_LITERATURE_SOURCES,
  type LiteraturePaper,
  type LiteratureSearchResponse,
  type LiteratureSourceId,
  type PaperLookupResponse,
  type SearchRuntimeConfig,
  type WebSearchProviderId,
  type WebSearchResponse,
  type WebSearchResultItem,
} from './search/types';
export { AgentStore, type AgentStoreOptions } from './agent/AgentStore';
export {
  DocumentAgent,
  normalizeAndValidatePaperPdfUrl,
  type DocumentAgentOptions,
} from './agent/DocumentAgent';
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
export {
  buildPinnedDocumentSkeleton,
  compactConversationHistory,
  computeAdaptiveBudgets,
  estimateMessageTokens,
  pruneStaleToolResults,
  type AdaptiveContextBudgets,
} from './agent/contextManager';
export {
  CALCULATE_EXPRESSION_TOOL,
  MULTI_AGENT_TOOLS,
  detectCounterHypothesisRisk,
  dispatchParallelSubagents,
  evaluateMathExpression,
  filterToolsForSubagentRole,
  parseSubagentEvidencePacket,
  parseVerifierAuditResult,
  runAdversarialVerifier,
  type DispatchSubagentTaskInput,
  type MathEvaluationResult,
  type SubagentEvidencePacket,
  type SubagentRuntimeBridge,
  type VerifierAlternativeInterpretation,
  type VerifierAuditResult,
} from './agent/multiAgent';
export {
  convertUnitValue,
  normalizeNumericUnit,
  parsePageTables,
  resolveTableCellBinding,
  type NumericUnit,
  type ParsedPageTable,
  type ParsedTableCell,
  type ParsedTableRow,
  type ResolvedTableCellBinding,
  type SiblingRowCandidate,
  type TableCellBindingInput,
} from './agent/tableGrounding';
export {
  ObservationStore,
  type ObservationReadResult,
  type ObservationStoreOptions,
  type ObservationSummaryEntry,
  type OffloadOutcome,
} from './agent/observationStore';
export {
  MemoryRepository,
  buildCjkAwareFtsText,
  type ListMemoriesFilter,
  type RecallMemoryOptions,
  type TurnMemoryContext,
  type UpdateMemoryPatch,
  type UpsertMemoryInput,
} from './agent/memoryStore';
export {
  SkillRegistry,
  formatSkillMarkdown,
  parseSkillMarkdown,
  type SaveCustomSkillInput,
} from './agent/skillEngine';
export {
  buildPrintablePagesFromBlocks,
  buildPrintableTranslationHtml,
  type PdfExportMode,
  type PrintableBlock,
  type PrintablePage,
  type PrintableTranslationInput,
} from './export/bilingualPrintHtml';
export {
  exportAnnotatedPdfBytes,
  resolveSourceHighlightBoxes,
  type AnnotatedPdfExportInput,
} from './export/pdfAnnotationWriter';
export {
  buildPresentationSpecFromWalkthrough,
  generatePptxBuffer,
  parsePresentationArtifact,
  parseWalkthroughArtifact,
  renderPresentationAndBuildPptx,
  serializePresentationArtifact,
  serializeWalkthroughArtifact,
  writeZipArchive,
  type SlideImageAsset,
} from './export/pptxGenerator';
export {
  SearchIndex,
  detectRepeatingPageHeaders,
  extractInferredPageHeading,
  extractTechnicalSymbols,
  healPdfKerning,
  normalizeHeaderTemplate,
  type ExtractedSymbol,
  type SearchHit,
  type SearchOptions,
  type SymbolHit,
  type VectorChunkInput,
  type VectorSearchHit,
} from './index/SearchIndex';
export {
  HttpEmbeddingProvider,
  LocalOnnxEmbeddingProvider,
  decodeFloat32Vector,
  dotProduct,
  encodeFloat32Vector,
  l2Normalize,
  type EmbeddingProvider,
  type HttpEmbeddingConfig,
  type LocalOnnxEmbeddingOptions,
} from './index/embeddingProvider';
export {
  chunkPageForEmbedding,
  cleanRetrievalQuery,
  ensureEmbeddingsIndexed,
  extractContentKeywords,
  extractEvidenceFacets,
  extractQuerySymbols,
  hybridSearch,
  isDetailNoteQuery,
  type EvidenceFacet,
  type HybridSearchHit,
  type HybridSearchOptions,
  type HybridSearchResult,
  type OutlineSpanEntry,
} from './index/hybridSearch';
export { ManagedLibrary, type ManagedLibraryOptions } from './library/ManagedLibrary';
export {
  citationToAcademicMetadata,
  docToCitationRecord,
  formatBibTeX,
  formatRIS,
  generateCitationKey,
  parseBibFileField,
  parseBibTeX,
  parseCitationRecords,
  parseEndNoteXml,
  parseRIS,
  type CitationRecord,
} from './library/citationFormats';
export {
  importCitationLibrary,
  importLocalPdfFolder,
  inspectLocalPdfFolder,
  resolveCitationPdfPath,
  type CitationLibraryImportResult,
  type LocalFolderImportSummary,
  type LocalFolderInspectResult,
  type LocalFolderPdfItem,
} from './library/externalImport';
export {
  enrichAcademicMetadata,
  extractIdentifiersFromText,
  type MetadataEnrichmentResult,
} from './library/metadataLookup';
export {
  detectDefaultZoteroDirs,
  importFromZotero,
  inspectZoteroLibrary,
  type ZoteroCollectionInfo,
  type ZoteroImportSummary,
  type ZoteroInspectResult,
  type ZoteroPdfItem,
} from './library/zoteroImport';
export {
  exportGlossaryToCsv,
  exportGlossaryToJson,
  mergeGlossaries,
  parseGlossaryImport,
  type GlossaryImportResult,
  type ParsedGlossaryItem,
} from './library/glossaryCodec';
export { buildSystemPrompt, buildUserPrompt, PROMPT_VERSION, SYSTEM_PROMPT } from './translation/prompt';
export {
  inspectPageGlyphHealth,
  inspectTextGlyphHealth,
  normalizePdfGlyphText,
  type GlyphHealthReport,
} from './analysis/glyphHealth';
export {
  VLM_TRANSCRIBE_SYSTEM,
  buildVlmTranscribeUserPrompt,
  parseVlmTranscribedBlocks,
} from './layout/vlmTranscribe';
export type {
  AcademicMetadata,
  AgentArtifact,
  AgentArtifactKind,
  AgentAttachment,
  AgentContextStats,
  AgentEvent,
  AgentMessage,
  AgentRunRequest,
  AgentSession,
  AgentSubagentRun,
  AgentToolTrace,
  AgentUiAction,
  MultiAgentMode,
  SubagentRole,
  SubagentVerifiedFact,
  AttachmentColumnSchema,
  AttachmentKind,
  AttachmentSummary,
  EvidenceMethod,
  FigureCropSpec,
  LibraryDocumentStats,
  LibrarySearchHit,
  LibrarySearchResult,
  LibraryStats,
  VectorIndexStatus,
  MemoryLayer,
  MemoryRecallResult,
  MemoryRecord,
  MemoryScope,
  MemorySource,
  PageEvidenceRecord,
  PresentationSlide,
  PresentationSpec,
  PresentationTheme,
  ResearchWorkspace,
  SkillCategory,
  SkillDefinition,
  SkillSummary,
  SourceEvidenceMethod,
  SourceEvidenceRecord,
  WalkthroughSpec,
  WalkthroughStep,
  WorkspaceCollection,
  WorkspaceDocument,
} from './agent/types';
