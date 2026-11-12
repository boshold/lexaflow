# Changelog

## Unreleased

### Added

- Added the `ai` adapter with Google Gemini and Mistral providers.
- Added `translation.maxCost`, `--max-cost`, usage reports, and offline estimates with `--dry`.
- Added exit code 4 for runs stopped by quota or budget limits.
- Added `$note` and `$maxLength` source metadata.
- Added optional target-locale plural generation.

### Changed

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
