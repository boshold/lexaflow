# Changelog

## Unreleased

### Added

- Added the `ai` adapter with Google Gemini and Mistral providers.
- Added `translation.maxCost`, `--max-cost`, usage reports, and offline estimates with `--dry`.
- Added exit code 4 for runs stopped by quota or budget limits.
- Added `$note` and `$maxLength` source metadata.
- Added optional target-locale plural generation.
- Added the `anthropic` and `openai` API providers. The `ai` adapter now supports six providers: `google`, `mistral`, `anthropic`, `openai`, `claude-code`, and `codex`.
- Added the experimental `claude-code` and `codex` providers. They run your own logged-in Claude Code / Codex CLI through the vendor's agent SDK with all tools disabled. Install `@anthropic-ai/claude-agent-sdk` (`~0.3.322`) or `@openai/codex-sdk` (`~0.167.2`) to use them; both are optional peer dependencies.
- Added `ai.providers` for settings per provider, and `lexaflow.config.local.json` (or any `lexaflow.config.local.*`) for settings per developer.
- Added `--ai-provider` and `--ai-model` to `translate`, and the `LEXAFLOW_AI_PROVIDER` and `LEXAFLOW_AI_MODEL` environment variables.
- Added an interactive provider picker for `translate` in a terminal when no provider is set. It can save the choice to the local config and git-ignore that file.
- Added the `lexaflow provider` command to rerun the picker, with `--list` and `--json` to show detected providers.
- Added the error codes `AI_PROVIDER_UNRESOLVED`, `AI_PROVIDER_UNKNOWN`, `AI_KEY_MISSING`, `AI_SDK_MISSING`, `AI_CLI_MISSING`, `AI_NOT_LOGGED_IN`, `AI_AGENT_TOOL_USE`, and `AI_PICKER_NOT_TTY`. A cancelled picker exits with code 130.
- Added library exports `resolveAiProvider`, `selectAiProvider`, `detectAiProviders`, `loadAiProviderStatus`, `normalizeAiFileConfig`, `PROVIDER_INFO`, `effectiveTier`, `isAiProvider`, `getProviderDefinition`, `AI_PROVIDER_NAMES`, `AiProviderSettingsSchema`, `AiFileConfigSchema`, and the related types.
- Added `loadLexaflowConfig` options `aiProvider`, `aiModel`, `requireAiProvider`, and `onUnresolvedAiProvider`. Without `onUnresolvedAiProvider`, an unresolved provider throws `AI_PROVIDER_UNRESOLVED`; library users are never prompted.

### Changed

- Type change for readers of `QaConfig`: `unchangedAllowlist` and `leftover.ignore` are now `LocaleList`; use `localeListFor(list, locale)`. Configs that pass a plain list keep working.
- Node.js 22 now requires 22.22 or newer (chokidar 6). Node.js 24.11+ and 26 are unchanged.
- Updated all dependencies, including chokidar 6 and @pydantic/genai-prices 0.2.
- The packages are now `@bosdev/lexaflow`, `@bosdev/lexaflow-library` and `@bosdev/lexaflow-nuxt`, published to the npm registry. Update imports and the Nuxt `modules` entry. The CLI command is still `lexaflow`.
- Adapter results now join request items by `id`. Custom adapters should return `id`; a unique runtime `key` still works for one minor release and logs a deprecation warning.
- Lock files migrate from version 2 to version 3. Plural and variant keys are translated once after migration, then tracked per form.
- Only identifier-shaped strings such as `$API_KEY` are environment references. Other strings beginning with `$` stay literal. Start a literal identifier-shaped value with `$$`, for example `$$HOME` becomes `$HOME`.
- An unset environment reference now exits with code 2 instead of code 3.
- `createEngine` now resolves environment references and validates its merged config.
- `--verbose` and `--quiet` now set the library log level.
- DeepL now honors `batchSize` and `translation.retries`.
- `ai.provider` and `ai.apiKey` are now optional. The provider can come from a flag, an environment variable, the local config, or the picker. A missing `apiKey` falls back to the provider's environment variable. The flat `ai` shape still works.
- `createEngine` and the Nuxt module resolve `ai.providers`, `LEXAFLOW_AI_PROVIDER` and the key fallback like the CLI, without the picker. Without a provider, creating the AI adapter throws `AI_PROVIDER_UNRESOLVED`. Unset `$VAR` references in unused provider entries, and in the `deepl` section when another adapter is used, no longer fail.
- `LexaflowConfig.ai` is now typed `AiFileConfig`, with `provider` optional and a `providers` field, also after loading. Code that needs the resolved shape should parse it with `AiConfigSchema`.
- `ai.tier` no longer defaults to `free`. The default comes from the provider: `free` for Google and Mistral, `paid` for Anthropic and OpenAI. Subscription runs report `subscription`.
- `ProviderMeta.statusRequest` is now optional.
- `lexaflow init` now writes commented examples for all six providers and adds `lexaflow.config.local.*` to `.gitignore` in a git repo.
- `--max-cost` applies to subscription runs at list price when a price is known. Without a price, the run warns once and continues without the cap.
- `ai`, `@ai-sdk/google`, and `@ai-sdk/mistral` were updated, `@ai-sdk/anthropic`, `@ai-sdk/openai`, and `defu` were added as dependencies.

### Fixed

- `lexaflow init` now writes `{{name}}` in the example source. The old `{name}` was treated as literal text instead of a placeholder.
