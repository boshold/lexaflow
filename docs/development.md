# Development

This page is for people who work on lexaflow itself: how to run the checks and test suites, and what the release tests cover.

## Running the checks

The repository is a pnpm workspace with three packages: `packages/lexaflow-library` (the engine), `packages/lexaflow` (the CLI) and `packages/lexaflow-nuxt` (the Nuxt module). Use a Node.js version that matches `engines` in `package.json` (`^22.22.0`, `^24.11.0`, or `>=26.0.0`) and install with `pnpm install`.

```sh
pnpm lint        # oxlint in every package
pnpm build       # build every package (tsdown)
pnpm typecheck   # packages, tests, consumer and compat suites
pnpm test:ci     # unit and integration tests plus the compat suite
```

`pnpm test:ci` loads `tests/setup/offline.mjs`. It refuses live tests and blocks TCP connections except to loopback ports a test declares in `LEXAFLOW_TEST_LOOPBACK_PORTS`, so the suite makes no provider calls. CI runs `pnpm build` before the tests.

### Installed consumer suite

The consumer suite installs the current package tarballs into separate workspaces and tests them there, including Nuxt builds and a browser. See [tests/consumers/README.md](../tests/consumers/README.md) for what it covers.

```sh
pnpm test:consumer:prepare
pnpm test:consumer:ci
```

`test:consumer:prepare` builds the packages, sets up the fixtures and prepares the browser. Without browser variables it supports only Linux x64: it installs system libraries with `sudo apt-get` and downloads pinned agent-browser and Chrome builds. To skip that, set both variables to browser executables you already have:

```sh
export LEXAFLOW_AGENT_BROWSER=/path/to/agent-browser
export LEXAFLOW_CHROME=/path/to/chrome
```

Setting only one of them is an error. The scripts also need `bash`, `ps` and `ss`. The repository root must not contain a `.env` file: the Nuxt service tests stop when one exists. `test:consumer:ci` writes its evidence to `tests/consumers/evidence/`.

## Mutation testing

`pnpm test:mutation` runs [Stryker](https://stryker-mutator.io) over the library core: the checks, the message gate, `qa`, the lock coordinator, transactions and recovery, the cost model and the config defaults (the list is in `packages/lexaflow-library/stryker.config.mjs`). It changes the code in small ways and reports the changes no test notices. A full run takes about 30 minutes and writes `packages/lexaflow-library/reports/mutation/index.html`.

The run is not part of pull request CI. The `Mutation` workflow runs it every Monday and on demand, uploads the report, and fails when the score drops below 70% (74.6% in November 2026). If a run crashes, delete `.stryker-tmp` in the repo root before running the tests again.

## Release validation

Installed-package tests cover ESM/CJS exports and declarations, CLI JSON/exit behavior, Nuxt builds and SSR, browser hydration, lazy resources, watch shutdown and both missing-only CI recipes. Exact minimum checks use Node 22.22.0 and 24.11.0 alongside Node 26. The pinned Nuxt consumer uses Nuxt 4.5.1, Nuxt i18n 10.2.3, Vue 3.5.40 and Vue i18n/compiler 11.1.11; a separate Vue 3.5.45/i18n 11.4.23 profile is also tested.

An actual Anthropic API run produced 72 sample candidates across EN, PL and JA, all passing both runtime profiles. Runtime validity does not establish language quality. Independent linguistic judging and complete Claude/Codex live validation remain incomplete, so subscription providers remain experimental. Controlled SDK/native tests establish specific startup and cleanup behavior, not compatibility with every vendor setting or quota.

The corrected live-validation pricing guards have fake-transport coverage but have not been rerun with paid traffic. There is no complete live competitor comparison or general translation-quality guarantee in this release.

## Notes from release testing

For `anthropic` and `openai`, the assumption that the default models accept no reasoning has not been tested against the live APIs yet.

The subscription providers were run live on Linux with `@anthropic-ai/claude-agent-sdk` 0.3.330 and `@openai/codex-sdk` 0.171.0 (November 2026): 10 messages into German each, all translated, `qa` without findings. When either SDK is updated, compare `codex features list` with `CODEX_DISABLED_FEATURES` in `src/adapters/ai/agent/codex.ts`, run `lexaflow provider --list`, and translate a small project with each provider. The unit and consumer tests use stubs and do not notice a changed CLI.

The workspace `tests/compat/workspaces/live` and its `provenance.json` are a record of the 0.7.0 validation run and keep the versions of that run.

QA runtime depends on catalog size and execution environment; the compatibility fixtures retain the performance checks separately from linguistic results.

The tested Nuxt 4.5.1 CLI uses `@nuxt/cli` 3.37.0 and Listhen 1.10.1, whose SIGINT/SIGTERM handlers exit without awaiting Nuxt close hooks. An OS stop of stock `nuxt dev` can therefore interrupt active watch work. When managing Nuxt programmatically, await `nuxt.close()` before terminating the process.

## Subscription provider isolation

Subscription runners currently require POSIX process groups on Linux or macOS; Windows fails before native startup. Both use an empty temporary working directory and exclude API keys, Node startup code and ambient proxy/CA overrides from child environments. Claude disables user/project setting sources, hooks, plugins, skills, MCP and ordinary tools, while retaining the SDK's structured-output helper. It verifies subscription account information before sending the prompt. Codex starts in the temporary directory with a temporary `HOME` and `CODEX_HOME`; only `auth.json` links to the configured vendor auth location. This requires file-backed Codex authentication; keyring-only logins are unsupported and fail authentication rather than falling back to API access. For a keyring-only setup, configure the vendor option `cli_auth_credentials_store = "file"` and sign in explicitly with `codex login` before rerunning Lexaflow. Lexaflow never extracts keyring credentials or runs login automatically. Its read-only sandbox disables tool network access and web search; the subscription service still needs network access. The login method is forced to ChatGPT. Unexpected tool events abort the batch.

Lexaflow owns the native process handles and POSIX groups. Shutdown sends SIGTERM, escalates to SIGKILL within the original shutdown interval, and awaits native exit. Codex uses the pinned SDK's public executable override through a temporary byte bridge; cleanup also observes that bridge's exit. Controlled fake executables under the actual pinned SDKs test startup settings, cancellation, failures and noncooperative children without vendor generation. These tests do not certify every vendor configuration. Managed administrator settings/hooks, processes that detach from the owned group and uninterruptible OS processes remain outside this boundary. Claude can use its vendor auth/config storage; Codex auth refresh can reach the linked auth file. Vendor diagnostics and managed state outside the working directory may persist. This is not a universal OS sandbox or a zero-persistence mode. Recheck these controls and process tests on each SDK upgrade.
