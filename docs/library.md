# Library use

This page covers using `@bosdev/lexaflow-library` from code.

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
