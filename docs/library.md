# Library use

Install the library directly if your project imports the SDK or uses `defineConfig` for typed configuration.

```sh
pnpm add @bosdev/lexaflow-library
```

## Compatibility surface

Import the library root for the engine, configuration, adapters, result types, and lock utilities. Import `@bosdev/lexaflow-library/plural-rules` for the runtime plural helpers. Import `@bosdev/lexaflow-library/option-values` for the AI provider names and review check names used in CLI help. This entry point exports `AI_PROVIDER_NAMES` and `REVIEW_CHECKS` and loads no translation engine. All three entry points ship ESM, CommonJS, and type declarations. Consumers that import files under `src` or `dist` depend on the build layout.

The public runtime export snapshot and installed type tests track these entry points. A change to the root export list, command exit codes, JSON result fields, or lock format needs an upgrade test and migration notes before a stable release. When consuming diagnostics, branch on their codes and allow additional result fields. Read lock state through the library parser.

The library exposes the same selection and ownership policy as the CLI:

```ts
import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'

const projectRoot = process.cwd()
const config = await loadLexaflowConfig({ cwd: projectRoot, requireAiProvider: false })
const engine = createEngine(config)
const plan = await engine.translate({ locales: ['en'], mode: 'missing', check: true })
```

An explicit `createEngine(config, { cwd: projectRoot })` wins over the loader's project root. Otherwise a config retaining loader provenance uses that root; other input resolves from the process working directory. The loader-to-engine chain preserves provider-specific defaults and deferred credentials while honoring explicit config edits. Offline/no-work operations do not construct a provider. `validate`, `status`, `qa`, `adopt`, `review`, `suggestGlossary`, `mergeLocks`, `watch`, and `stopWatch` remain engine methods.

`await engine.watch(options)` returns a `WatchSession` once the filesystem watcher is ready. Await `session.closed` to observe its lifetime and background errors. Both `await session.stop()` and `await engine.stopWatch()` wait for cleanup; stopping an inactive watcher is safe. Normal stop resolves `closed`, while a fatal background error or deadline rejects it. Watch starts without translating existing files; source add, change and unlink events trigger serialized, debounced cycles with the original options, signal and deadline. Repeated starts reuse the active session and its original options.

Translation and review accept `signal`, an absolute epoch-millisecond `deadlineAt`, and a positive `shutdownTimeoutMs` with a 10000 ms default. The same deadline applies to readiness, queues, requests and retries. Stops preserve completed work and leave unfinished work pending. The CLI handles SIGINT, SIGTERM and SIGHUP (see [Exit codes](cli.md#exit-codes)). The library's `watch()` installs no signal handlers unless you pass `handleSignals: true`. Watch commands remain active until the session closes. DeepL's SDK has no native abort option; cancellation stops waiting and prevents further requests, but cannot retract an HTTP request already sent.

## Inspect interrupted provider calls

Call `await inspectGroupedProviderCost({ config, cwd })` to check for a receipt left by an interrupted translation. A `true` result means the provider may have billed a request. `await recoverGroupedTransaction({ config, cwd })` repairs any file transaction first and returns `providerCost: 'unknown'` while the receipt exists. After checking provider usage, pass `{ acknowledgeProviderCost: true }` as the second argument to permit another translation.
