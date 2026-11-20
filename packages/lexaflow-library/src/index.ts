// Types
export type {
  TranslationEntry,
  TranslatedEntry,
  PluralForm,
  ContextVariant,
  LexaflowConfig,
  AdapterConfig,
  DeepLConfig,
  AiConfig,
  CustomInstructions,
  AiFileConfig,
  AiProviderSettings,
  AiProvider,
  ProviderSelection,
  ProviderDetection,
  AiTier,
  ReasoningLevel,
  ValidationConfig,
  InterpolationConfig,
  OutputConfig,
  WatchConfig,
  TranslationConfig,
  TranslationAdapter,
  TranslateBatchRequest,
  TranslateBatchResult,
  ReviewRequest,
  ReviewResult,
  ReviewOptions,
  ReviewLocaleResult,
  ReviewRunResult,
  AdapterCapabilities,
  AdapterEstimate,
  EstimateRange,
  AdapterStatus,
  AdapterUsage,
  AdapterUsageAttempt,
  UsageObservationEvidence,
  BatchSizeChange,
  AdapterBatchSupport,
  BatchPrepareRequest,
  BatchPrepareResult,
  BatchControlRequest,
  UsageBilling,
  OutputEmitter,
  OutputInterpolationConfig,
  LexaflowEngine,
  TranslateOptions,
  TranslateResult,
  StatusOptions,
  StatusResult,
  LocaleStatus,
  PendingGroup,
  PendingReason,
  AdoptOptions,
  AdoptResult,
  AdoptLocaleResult,
  MergeLocksOptions,
  MergeLocksResult,
  ValidationResult,
  ValidationIssue,
} from './types/index.js'

export type {
  GroupTranslationMode, GroupHumanEdits, GroupConfig, GroupConfigInput, GroupDiagnostic,
  GroupGatePolicy, GroupCommandError, GroupExecutionControl, GroupEngineOptions,
  GroupTranslateOptions, GroupWatchOptions, GroupTranslateResult, GroupStatusResult, GroupQaResult,
  GroupQaReport, GroupReviewOptions, GroupReviewResult, GroupAdoptResult,
  GroupImportOptions, GroupImportResult, GroupImportCatalog, GroupMergeLocksResult, GroupEngineServices, GroupEngine, WatchSession,
} from './types/group-engine.js'

// Schemas
export { PendingReasonSchema } from './types/work-planner.js'
export {
  LexaflowConfigSchema,
  DeepLConfigSchema,
  AiConfigSchema,
  AiFileConfigSchema,
  TranslationLockSchema,
  LOCK_END_KEY,
  LOCK_VERSION,
  ReservedDollarKeys,
} from './config/schema.js'

// Config defaults
export {
  DEFAULT_SOURCE_LOCALE,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_LOCK_FILE,
  DEFAULT_CONTEXT_SEPARATOR,
  DEFAULT_INTERPOLATION,
  DEFAULT_OUTPUT,
  DEFAULT_WATCH,
  DEFAULT_TRANSLATION,
  DEFAULT_VALIDATION,
  DEFAULT_AI,
} from './config/defaults.js'

// API
export { defineConfig } from './api/define-config.js'
export type { LexaflowConfigInput } from './api/define-config.js'
export { createEngine, createLoadedEngine } from './api/engine.js'
export { ConfigError, LockFileError, RunStoppedError, UsageError } from './core/errors.js'
export { BatchStateError, batchStatePath } from './core/batch-state.js'
export { createExecutionControl, ExecutionCleanupError, ExecutionStoppedError } from './core/execution-control.js'
export type { ExecutionControl } from './core/execution-control.js'
export type { ExecutionControlOptions } from './core/execution-control.js'
export { resolveConfig } from './config/resolve.js'
export { normalizeAiFileConfig } from './config/ai-normalize.js'
export { resolveAiProvider, selectAiProvider } from './config/ai-provider.js'
export type { AiProviderResolution, AiProviderSelectionInput } from './config/ai-provider.js'
export { detectAiProviders } from './adapters/ai/detect.js'
export type { DetectAiProvidersOptions } from './adapters/ai/detect.js'

// Parsers
export { parseJson, parseJson5, parseYaml, parseSourceFile, serializeSourceFile } from './parsers/index.js'

// Core
export { normalizeSource } from './core/normalizer.js'
export { resolveContexts } from './core/context-resolver.js'
export { checkValue, checkLocale, consistencyIndexForLocale, flagTranslation, leftoverIndexForLocale, leftoverWordCounts, DEFAULT_SEVERITY, DEFAULT_LENGTH_RATIO } from './core/qa.js'
export type { FlagSignals, LeftoverFlagContext } from './core/qa.js'
export { admitCandidate, restoreMemberAnswer } from './core/checks/admission.js'
export type { AdmissionFailure, AdmissionInput, AdmissionResult } from './core/checks/admission.js'
export type { Certainty, CheckDefinition, CheckDisposition, CheckHit, CheckInput, CheckStage, PreparedText, StageHit } from './core/checks/registry.js'
export { ConsistencyIndex } from './core/consistency.js'
export { newQaFindings, parseQaBaseline, qaFindingFingerprint, serializeQaBaseline } from './core/qa-baseline.js'
export { FLAGGED_REVIEW_SHARE } from './adapters/ai/estimate.js'
export { QA_CHECKS } from './types/qa.js'
export type { LeftoverWordCount, LocaleList, QaCheck, QaConfig, QaFinding, QaOptions, QaResult, QaSeverity, QaSeverityLevel } from './types/qa.js'
export { localeListFor } from './core/locale-list.js'
export { copiedReferenceLocales, extractGlossaryTerms, suggestGlossary, DEFAULT_MAX_TERMS, GLOSSARY_REFERENCE_MODES } from './core/glossary.js'
export type { Glossary, GlossaryReferenceMode, SuggestGlossaryOptions, SuggestGlossaryResult, SuggestGlossaryContext } from './core/glossary.js'
export { validate } from './core/validator.js'
export { tokenize, tokenizeWithSourceIds, detokenize, detectLinkedMessages } from './core/tokenizer.js'
export type { TokenizedValue, TokenizeOptions, SourceIdOptions, LinkedMessage } from './core/tokenizer.js'
export { merge } from './core/merger.js'
export { runPipeline } from './core/engine.js'
export { runReview, REVIEW_CHECKS } from './core/review.js'
export type { ReviewContext } from './core/review.js'
export { LeftoverIndex } from './core/leftover.js'
export type { LeftoverContext, LeftoverOptions } from './core/leftover.js'
export { requiredPluralForms, expectedForms, pipePluralForms, pluralRulesFor } from './core/plurals.js'
export type { PluralDecimals, PluralRule } from './core/plurals.js'
export { sumUsage, totalEstimate } from './core/usage.js'
export { UsageMeter, priceLookup } from './adapters/ai/usage.js'
export type { PriceLookup, UsageProvider, UsageTokens } from './adapters/ai/usage.js'
export type { EngineContext } from './core/engine.js'

// Adapters
export {
  AiAdapter,
  DeepLAdapter,
  groupByContext,
  createBatches,
  adapterCapabilities,
  resolveAdapter,
  resolveProvider,
  getProviderDefinition,
  PROVIDER_INFO,
  effectiveTier,
  isAiProvider,
  AiProviderSettingsSchema,
  AI_PROVIDER_NAMES,
} from './adapters/index.js'
export type { ProviderMeta, ProviderLimits, FatalProviderError, ProviderDefinition, ProviderInfo } from './adapters/index.js'

// Emitters
export { VueI18nEmitter, I18nextEmitter, NuxtI18nEmitter, resolveEmitter } from './emitters/index.js'

// Lock
export { emptyLock, hash, parseLock, serializeLock } from './lock/index.js'
export { mergeLockVersions } from './lock/three-way.js'
export type { LockMergeResult } from './lock/three-way.js'
export type { TranslationLock } from './lock/index.js'

// Config loader
export { loadLexaflowConfig, loadLexaflowConfigWithSources, loadAiProviderStatus, detectFramework, LOCAL_CONFIG_EXTENSIONS } from './config/loader.js'
export type { LoadConfigOptions, LoadedLexaflowConfig, AiProviderStatus } from './config/loader.js'
export { ConfigLoadError } from './config/loader.js'

// Watch
export { createWatcher, createDebounce } from './watch/index.js'
export type { WatcherOptions } from './watch/index.js'

// Utils
export { createLogger, setLogLevel } from './utils/logger.js'
export { resolveSourceFiles, matchKeys } from './utils/glob.js'
export { resolveEnvVars } from './utils/env.js'

export { importRuntimeCatalog } from './core/source-import.js'
export { mergeGroupedGitArtifacts } from './lock/group-merge-service.js'
export { composeGroupEngine, GroupEngineError } from './api/group-engine.js'
export { GroupConfigSchema, GroupTranslationModeSchema, GroupHumanEditsSchema } from './types/group-engine.js'

export type { GroupLock, TargetState, LockGroup } from './lock/v8-schema.js'
export { parseGroupLock, serializeGroupLock, emptyGroupLock } from './lock/v8-codec.js'
export { createEntryId, parseEntryId, createGroupId, parseGroupId } from './utils/identity.js'
export { reviewPolicyHash, acceptedGroupChecks, withAcceptedGroupChecks } from './lock/review-policy.js'
export { GroupLockError } from './lock/v8-errors.js'
export { inspectGroupedRecovery, recoverGroupedTransaction } from './core/grouped-recovery.js'
export type { GroupedRecoveryContext } from './core/grouped-recovery.js'
export type { RecoveryResult, TransactionInspection } from './lock/recovery.js'
export type { WriteControl } from './lock/coordinator.js'

export { getErrorUsage as getAdapterErrorUsage, withUsage as withAdapterUsage } from './core/usage.js'
