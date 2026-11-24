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
  GroupTranslationMode,
  GroupHumanEdits,
  GroupConfig,
  GroupConfigInput,
  GroupDiagnostic,
  GroupGatePolicy,
  GroupCommandError,
  GroupExecutionControl,
  GroupEngineOptions,
  GroupWatchOptions,
  GroupQaReport,
  GroupImportOptions,
  GroupImportResult,
  GroupImportCatalog,
  GroupMergeLocksResult,
  GroupEngineServices,
  WatchSession,
} from './types/group-engine.js'

// Schemas
export { PendingReasonSchema } from './types/work-planner.js'
export {
  LexaflowConfigSchema,
  AiConfigSchema,
  TranslationLockSchema,
  LOCK_VERSION,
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
export { BatchStateError } from './core/batch-state.js'
export { createExecutionControl, ExecutionCleanupError, ExecutionStoppedError } from './core/execution-control.js'
export type { ExecutionControl } from './core/execution-control.js'
export type { ExecutionControlOptions } from './core/execution-control.js'
export { resolveConfig } from './config/resolve.js'

// Parsers
export { parseJson, parseJson5, parseYaml, parseSourceFile, serializeSourceFile } from './parsers/index.js'

// Core
export { normalizeSource } from './core/normalizer.js'
export { checkValue, leftoverWordCounts, DEFAULT_SEVERITY, DEFAULT_LENGTH_RATIO } from './core/qa.js'
export type { Certainty } from './core/checks/registry.js'
export { newQaFindings, qaFindingFingerprint, parseQaBaseline, serializeQaBaseline } from './core/qa-baseline.js'
export { FLAGGED_REVIEW_SHARE } from './adapters/ai/estimate.js'
export { QA_CHECKS } from './types/qa.js'
export type { LeftoverWordCount, LocaleList, QaCheck, QaConfig, QaFinding, QaOptions, QaResult, QaSeverity, QaSeverityLevel } from './types/qa.js'
export { suggestGlossary, DEFAULT_MAX_TERMS, GLOSSARY_REFERENCE_MODES } from './core/glossary.js'
export type { Glossary, GlossaryReferenceMode, SuggestGlossaryOptions, SuggestGlossaryResult, SuggestGlossaryContext } from './core/glossary.js'
export { validate } from './core/validator.js'
export { merge } from './core/merger.js'
export { REVIEW_CHECKS } from './core/review.js'
export { pipePluralForms, pluralRulesFor } from './core/plurals.js'
export type { PluralDecimals, PluralRule } from './core/plurals.js'
export type { UsageProvider, UsageTokens } from './adapters/ai/usage.js'

// Adapters
export {
  AiAdapter,
  DeepLAdapter,
  resolveAdapter,
  resolveProvider,
  PROVIDER_INFO,
  effectiveTier,
  isAiProvider,
  AI_PROVIDER_NAMES,
} from './adapters/index.js'
export type { ProviderMeta, ProviderLimits, FatalProviderError, ProviderInfo } from './adapters/index.js'

// Emitters
export { VueI18nEmitter, I18nextEmitter, NuxtI18nEmitter, resolveEmitter } from './emitters/index.js'

// Lock
export { emptyLock, hash, parseLock, serializeLock } from './lock/index.js'
export type { LockMergeResult } from './lock/three-way.js'
export type { TranslationLock } from './lock/index.js'

// Config loader
export { loadLexaflowConfig, loadLexaflowConfigWithSources, loadAiProviderStatus, detectFramework, LOCAL_CONFIG_EXTENSIONS } from './config/loader.js'
export type { LoadConfigOptions, LoadedLexaflowConfig, AiProviderStatus } from './config/loader.js'
export { ConfigLoadError } from './config/loader.js'

// Utils
export { createLogger, setLogLevel } from './utils/logger.js'

export { importRuntimeCatalog } from './core/source-import.js'
export { mergeGroupedGitArtifacts } from './lock/group-merge-service.js'
export { GroupEngineError } from './api/group-engine.js'

export type { TargetState, LockGroup } from './lock/v8-schema.js'
export { createGroupId, parseGroupId } from './utils/identity.js'
export { GroupLockError } from './lock/v8-errors.js'
export { inspectGroupedRecovery, inspectGroupedProviderCost, recoverGroupedTransaction, type GroupedRecoveryResult } from './core/grouped-recovery.js'
export type { RecoveryResult, TransactionInspection } from './lock/recovery.js'

export { getErrorUsage as getAdapterErrorUsage, withUsage as withAdapterUsage, totalEstimate } from './core/usage.js'
export type { MergeOptions } from './core/merger.js'
export type { GroupedGitMergeOptions, GroupedGitMergeResult } from './lock/group-merge-service.js'
export type { MessageDiagnostic } from './types/message-gate.js'
export type { UsageRequestKind } from './types/adapter.js'
export type { BatchStateErrorCode } from './core/batch-state.js'
export type { GroupLockErrorCode } from './lock/v8-errors.js'
export type { DailyQuotaStop } from './adapters/ai/providers/shared.js'
export type { RecoveryResourceInspection, RecoveryGuardInspection } from './lock/recovery.js'
export type { TransactionJournal } from './lock/transaction.js'
export type { QaValueContext } from './core/qa.js'
export type { SourceImportContext } from './core/source-import.js'
export type { VueI18nEmitterOptions } from './emitters/vue-i18n.js'
export type { NuxtI18nEmitterOptions } from './emitters/nuxt-i18n.js'
export type { I18nextEmitterOptions } from './emitters/i18next.js'
export { mergeLockVersions } from './lock/three-way.js'
export { sumUsage } from './core/usage.js'
export type { ResolvedPluralProfile, PipePluralMode } from './core/plural-profile.js'
export type { AdmissionResult } from './core/checks/admission.js'
export type { ConsistencyIndex } from './core/consistency.js'
export type { LeftoverIndex } from './core/leftover.js'
export type { GroupIdentity } from './utils/identity.js'
export type { TransactionResource, GroupTransactionPlan } from './lock/transaction.js'
export type { GroupedMergeContext } from './lock/group-merge-service.js'
export type { GroupedRecoveryContext } from './core/grouped-recovery.js'
export type { WriteControl } from './lock/coordinator.js'
