# Development

This page is for people who work on lexaflow itself: how to run the checks and test suites, and what the release tests cover.

## Running the checks

The repository is a pnpm workspace with three packages: `packages/lexaflow-library` (the engine), `packages/lexaflow` (the CLI) and `packages/lexaflow-nuxt` (the Nuxt module). Use a Node.js version that matches `engines` in `package.json` (`^22.22.0`, `^24.11.0`, or `>=26.0.0`) and install with `pnpm install`.

```sh
pnpm lint        # oxlint in every package
pnpm build       # build every package (tsdown)
pnpm typecheck   # packages, tests, consumer and compat suites
pnpm test:ci     # unit and integration tests plus the compat suite
pnpm test:coverage  # statements, branches, functions and lines for each package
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

Run `pnpm test:mutation` for all three packages. The library suite mutates translation checks, message validation, lock recovery, AI planning, cost estimates, and config. It skips mutations that Stryker classifies as static. The CLI suite mutates command option schemas and log level selection, including static definitions. The Nuxt suite mutates the full module. Each package lists its scope in `stryker.config.mjs`.

Node 26 CI requires 90% statement, branch, function and line coverage in each package. Mutation tests run weekly, on demand, and before publication. Each suite must detect at least 90% of scorable mutants. Open `reports/mutation/index.html` inside any package to inspect surviving mutations and uncovered code.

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

## Release checks for 0.10.1

Run the release workflow with `bump=patch` and `dry-run=true` on the candidate commit. Check the proposed version is 0.10.1. The installed consumer suite exercises the README against local tarballs. After publishing, repeat the install and credential-free quick start in a clean consumer repository with read access to all three packages before announcing the release.

### Human translation review

Use Node 26 and the clean, versioned patch release checkout. Retain its commit and the exact tarballs used to prepare the consumers. Generate and score from this same checkout. Build the packages, then prepare the installed consumers and Nuxt runtime as described above. The release-quality runner uses the installed library and the frozen 24-group German corpus. It generates English, Polish and Japanese with Anthropic Haiku, with glossary guidance, temperature 0.2, prompt caching off and a second Haiku pass to review wording. The release run uses CLDR pipe plurals, both Vue runtime profiles and a separate $10 Haiku ledger that stops admitting requests at $8. Set `ANTHROPIC_API_KEY` and set `LEXAFLOW_RELEASE_BUDGET_USD=10` only after the release owner approves that allowance.

```sh
node tests/compat/live/release-quality.ts generate
```

The command prints the run directory after both runtime profiles pass. Give each independent reviewer their target language file and the [scoring rubric](../tests/compat/assessment/prompts/lexaflow-linguistic-v1.md). Keep generation metadata with the release owner. Each reviewer returns one JSON object with their identifier in `reviewer`, `independent: true`, and an `assessments` array. Each row carries the supplied `opaqueId`, integer scores from 1 to 5 for `meaning`, `terminology`, and `naturalness` under `scores`, a short `rationale`, and `criticalErrors` (an empty array or objects with a rubric `code` and `reason`).

```sh
node tests/compat/live/release-quality.ts score "$RUN_DIR" en-review.json pl-review.json ja-review.json
```

Archive the generation record, reviewer responses, assessment history and per-language score report with the candidate commit. Each language needs all 24 human assessments, meaning and terminology scores of at least 4, naturalness of at least 3 per group and 4 on average, and zero unresolved critical errors. The scorer checks the commit, package version and tarball hash against the prepared consumer before it imports reviews. Review item IDs are scoped to that release and candidate output. Submit partial reviews across calls. Each invocation checks all input files before saving ratings. The score report includes the verified release identity and exits nonzero until all three languages pass. The release also requires 95/100 across the 72 human ratings, weighting meaning, terminology and naturalness equally. After a correction, regenerate and assess the final candidate bytes before publishing.
