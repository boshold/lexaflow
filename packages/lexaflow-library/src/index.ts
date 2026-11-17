// Types
export type {
  TranslationEntry,
  TranslatedEntry,
  PluralForm,
  ContextVariant,
  LexaflowConfig,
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
  AdapterStatus,
  AdapterUsage,
  BatchSizeChange,
  UsageBilling,
  OutputEmitter,
  OutputInterpolationConfig,
  LexaflowEngine,
  TranslateOptions,
  TranslateResult,
  StatusOptions,
  StatusResult,
  LocaleStatus,
  AdoptOptions,
  AdoptResult,
  AdoptLocaleResult,
  MergeLocksOptions,
  MergeLocksResult,
  DiffResult,
  ValidationResult,
  ValidationIssue,
} from './types/index.js'

export type {
  GroupTranslationMode, GroupHumanEdits, GroupConfig, GroupConfigInput, GroupDiagnostic,
  GroupGatePolicy, GroupCommandError, GroupExecutionControl, GroupEngineOptions,
  GroupTranslateOptions, GroupTranslateResult, GroupStatusResult, GroupQaResult,
  GroupQaReport, GroupReviewOptions, GroupReviewResult, GroupAdoptResult,
  GroupImportOptions, GroupImportResult, GroupImportCatalog, GroupMergeLocksResult, GroupEngineServices, GroupEngine,
} from './types/group-engine.js'

// Schemas
export {
  LexaflowConfigSchema,
  DeepLConfigSchema,
  AiConfigSchema,
  AiFileConfigSchema,
  TranslationLockSchema,
  TranslationLockV1Schema,
  TranslationLockV2Schema,
  TranslationLockV3Schema,
  TranslationLockV4Schema,
  TranslationLockV5Schema,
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
export { createEngine } from './api/engine.js'
export { ConfigError, LockFileError, RunStoppedError, UsageError } from './core/errors.js'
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
export { diff } from './core/differ.js'
export { adoptLock } from './core/adopt.js'
export { checkValue, checkLocale, consistencyIndexForLocale, flagTranslation, leftoverIndexForLocale, leftoverWordCounts, DEFAULT_SEVERITY, DEFAULT_LENGTH_RATIO } from './core/qa.js'
export type { FlagSignals, LeftoverFlagContext } from './core/qa.js'
export { ConsistencyIndex } from './core/consistency.js'
export { newQaFindings, parseQaBaseline, qaFindingFingerprint, serializeQaBaseline } from './core/qa-baseline.js'
export { FLAGGED_REVIEW_SHARE } from './adapters/ai/estimate.js'
export { QA_CHECKS } from './types/qa.js'
export type { LeftoverWordCount, LocaleList, QaCheck, QaConfig, QaFinding, QaOptions, QaResult, QaSeverity } from './types/qa.js'
export { localeListFor } from './core/locale-list.js'
export { copiedReferenceLocales, extractGlossaryTerms, suggestGlossary, DEFAULT_MAX_TERMS, GLOSSARY_REFERENCE_MODES } from './core/glossary.js'
export type { Glossary, GlossaryReferenceMode, SuggestGlossaryOptions, SuggestGlossaryResult, SuggestGlossaryContext } from './core/glossary.js'
export type { AdoptLockResult } from './core/adopt.js'
export { validate } from './core/validator.js'
export { tokenize, tokenizeWithSourceIds, detokenize, detectLinkedMessages } from './core/tokenizer.js'
export type { TokenizedValue, TokenizeOptions, SourceIdOptions, LinkedMessage } from './core/tokenizer.js'
export { merge } from './core/merger.js'
export { runPipeline } from './core/engine.js'
export { runReview, REVIEW_CHECKS } from './core/review.js'
export { acceptedChecks, withAcceptedChecks } from './lock/review-memory.js'
export type { ReviewContext } from './core/review.js'
export { LeftoverIndex } from './core/leftover.js'
export type { LeftoverContext, LeftoverOptions } from './core/leftover.js'
export { requiredPluralForms, expectedForms, pipePluralForms, pluralRulesFor } from './core/plurals.js'
export type { PluralDecimals, PluralRule } from './core/plurals.js'
export { sumUsage } from './core/usage.js'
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
export { emptyLock, hash, LockManager, parseLock, serializeLock } from './lock/index.js'
export { mergeLockVersions } from './lock/three-way.js'
export type { LockMergeResult } from './lock/three-way.js'
export type { TranslationLock } from './lock/index.js'

// Config loader
export { loadLexaflowConfig, loadAiProviderStatus, detectFramework, LOCAL_CONFIG_EXTENSIONS } from './config/loader.js'
export type { LoadConfigOptions, AiProviderStatus } from './config/loader.js'

// Watch
export { createWatcher, createDebounce } from './watch/index.js'
export type { WatcherOptions } from './watch/index.js'

// Utils
export { createLogger, setLogLevel } from './utils/logger.js'
export { resolveSourceFiles, matchKeys } from './utils/glob.js'
export { resolveEnvVars } from './utils/env.js'
