# Migrating to 0.10

0.10 changes the CLI and the config in no way. It removes names from the exports of `@bosdev/lexaflow-library`. Projects that only use the CLI, the Nuxt module, `defineConfig` or `createEngine` need no source changes. If you use Claude Code or Codex, update the [optional subscription SDK](#subscription-sdks) alongside lexaflow.

## Renamed exports

Each of these had two names. The name on the left is gone.

| Removed | Use |
| --- | --- |
| `GroupEngine` | `LexaflowEngine` |
| `GroupTranslateOptions` | `TranslateOptions` |
| `GroupTranslateResult` | `TranslateResult` |
| `GroupStatusResult` | `StatusResult` |
| `GroupQaResult` | `QaResult` |
| `GroupReviewOptions` | `ReviewOptions` |
| `GroupReviewResult` | `ReviewRunResult` |
| `GroupAdoptResult` | `AdoptResult` |
| `GroupLock` | `TranslationLock` |
| `emptyGroupLock`, `parseGroupLock`, `serializeGroupLock` | `emptyLock`, `parseLock`, `serializeLock` |
| `GroupConfigSchema` | `LexaflowConfigSchema` |

## Removed exports

These were parts of the engine that the package exported but did not document. They have no replacement; use the engine from `createEngine` instead.

| Area | Removed |
| --- | --- |
| Pipeline | `runPipeline`, `runReview`, `composeGroupEngine`, `createWatcher`, `createDebounce`, `createBatches`, `groupByContext`, `resolveContexts`, `resolveSourceFiles`, `matchKeys`, and the types `EngineContext`, `ReviewContext`, `WatcherOptions` |
| Admission and checks | `admitCandidate`, `restoreMemberAnswer`, `acceptedGroupChecks`, `withAcceptedGroupChecks`, `reviewPolicyHash`, `flagTranslation`, `checkLocale`, `expectedForms`, `requiredPluralForms`, `detectLinkedMessages`, and the types `AdmissionFailure`, `AdmissionInput`, `CheckDefinition`, `CheckDisposition`, `CheckHit`, `CheckInput`, `CheckStage`, `StageHit`, `PreparedText`, `FlagSignals`, `LinkedMessage` |
| QA indexes | `consistencyIndexForLocale`, `leftoverIndexForLocale`, `copiedReferenceLocales`, `localeListFor`, and the types `LeftoverContext`, `LeftoverFlagContext`, `LeftoverOptions` |
| Placeholders and ids | `tokenize`, `tokenizeWithSourceIds`, `detokenize`, `createEntryId`, `parseEntryId`, and the types `TokenizeOptions`, `TokenizedValue`, `SourceIdOptions` |
| Providers and cost | `detectAiProviders`, `selectAiProvider`, `resolveAiProvider`, `getProviderDefinition`, `normalizeAiFileConfig`, `resolveEnvVars`, `adapterCapabilities`, `priceLookup`, `UsageMeter`, `extractGlossaryTerms`, and the types `AiProviderResolution`, `AiProviderSelectionInput`, `DetectAiProvidersOptions`, `ProviderDefinition`, `PriceLookup` |
| Lock | `batchStatePath`, `LOCK_END_KEY` |
| Schemas | `AiFileConfigSchema`, `AiProviderSettingsSchema`, `DeepLConfigSchema`, `GroupHumanEditsSchema`, `GroupTranslationModeSchema`, `ReservedDollarKeys` |

`loadAiProviderStatus` still reports which providers are ready, and `PROVIDER_INFO` still lists their defaults.

## New exports

Types that exported functions already used can now be imported by name: `MergeOptions`, `GroupedGitMergeOptions`, `GroupedGitMergeResult`, `MessageDiagnostic`, `UsageRequestKind`, `BatchStateErrorCode`, `GroupLockErrorCode`, `DailyQuotaStop`, `RecoveryResourceInspection`, `RecoveryGuardInspection`, `TransactionJournal`, `QaValueContext`, `SourceImportContext`, `GroupedMergeContext`, `GroupIdentity`, `TransactionResource`, `GroupTransactionPlan`, `ResolvedPluralProfile`, `PipePluralMode`, `VueI18nEmitterOptions`, `NuxtI18nEmitterOptions`, `I18nextEmitterOptions`.

`ConsistencyIndex` and `LeftoverIndex` are exported as types only: an adapter receives them in its request, but the classes can no longer be constructed from outside.

## Subscription SDKs

The optional peers moved to `@anthropic-ai/claude-agent-sdk` `~0.3.330` and `@openai/codex-sdk` `~0.171.0`. Projects that use `claude-code` or `codex` update the SDK together with lexaflow.

## Nuxt module

`@bosdev/lexaflow-nuxt` now depends on `@nuxt/schema`, which its type declarations import. No action is needed.
