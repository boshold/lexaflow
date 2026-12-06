# Development

This page is for people who work on lexaflow itself: how to run the checks and test suites, and what the release tests cover.

## Running the checks

The repository is a pnpm workspace with three packages: `packages/lexaflow-library` (the engine), `packages/lexaflow` (the CLI) and `packages/lexaflow-nuxt` (the Nuxt module). Use a Node.js version that matches `engines` in `package.json` (`^24.15.0` or `^26.0.0`) and install with `pnpm install`.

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

Setting only one of them is an error. The scripts also need `bash`, `ps` and `ss`. `test:consumer:ci` writes its evidence to `tests/consumers/evidence/`.

## Mutation testing

Run `pnpm test:mutation` for all three packages. The library suite mutates the translation pipeline, message and meaning checks, lock recovery, interrupted provider requests, batch resume, usage, cost estimates, and config. It skips mutations that Stryker classifies as static. The CLI suite mutates command dispatch, option schemas, and log level selection, including static definitions. The Nuxt suite mutates the full module. Each package lists its scope in `stryker.config.mjs`.

Node 26 CI requires 90% statement, branch, function and line coverage in each package. Mutation tests run weekly, on demand, and before publication. Each suite must detect at least 90% of scorable mutants. The mutation workflow records executable lines in the selected files, explicit kills, timeouts, uncovered mutants and errors by file in `reports/mutation/scope.json`. Open `reports/mutation/index.html` inside any package to inspect surviving mutations and uncovered code.

## Release validation

| Surface | Runtime or platform | Evidence to use |
| --- | --- | --- |
| CLI and library | Linux with Node 24.15.0 and 26 | Packed consumers, ESM/CJS imports and declaration checks |
| CLI and library | Windows with Node 24.15.0 and 26 | Smoke test for package installation, starter preview and upgrade from a 0.10.1 lock |
| Nuxt | Linux with Node 24.15.0 and 26 | Build, SSR, browser hydration, lazy loading and shutdown tests |
| Anthropic API | Haiku, German source with English, Polish and Japanese targets | Candidate generation record, semantic challenge results and independent language reviews |
| OpenAI, Google, Mistral, DeepL | API adapters | Offline adapter and request-contract tests. Live output quality needs separate provider evidence. |
| Claude Code and Codex | Experimental subscription adapters on POSIX | Pinned SDK lifecycle tests and the dated Linux live checks below. Windows subscription startup is unsupported. |

Installed-package tests cover ESM/CJS exports and declarations, CLI JSON/exit behavior, Nuxt builds and SSR, browser hydration, lazy resources, watch shutdown and both missing-only CI recipes. CI tests Node 24.15.0 and 26. The Nuxt fixture pins Nuxt 4.6.4, Nuxt i18n 10.2.3, Vue 3.5.45 and Vue i18n/compiler 11.4.22; a separate Vue 3.5.46/i18n 11.4.23 profile is also tested.

An earlier Haiku release sample produced 72 translations and rendered each one on both Vue I18n profiles. An independent AI review found that one Japanese message promised a folder would stay private, while the German source asked the user to wait before sharing it. Each language needs an independent review before release. The release runner records paid requests and costs in its budget ledger. Fake-transport tests cover budget refusal and interrupted billing.

## Notes from release testing

The default Anthropic model passed a live translation and review with reasoning set to `none`. The default OpenAI model still needs that live check.

The subscription providers were run live on Linux with `@anthropic-ai/claude-agent-sdk` 0.3.330 and `@openai/codex-sdk` 0.171.0 (November 2026): 10 messages into German each, all translated, `qa` without findings. When either SDK is updated, compare `codex features list` with `CODEX_DISABLED_FEATURES` in `src/adapters/ai/agent/codex.ts`, run `lexaflow provider --list`, and translate a small project with each provider. The unit and consumer tests use stubs and do not notice a changed CLI.

Dependabot groups workspace package and GitHub Actions updates. Refresh the consumer and live test lockfiles during release prep. The fixtures need the tarballs built from the candidate.

QA runtime depends on catalog size and execution environment; the compatibility fixtures retain the performance checks separately from linguistic results.

The tested Nuxt 4.6.4 CLI uses `@nuxt/cli` 3.37.0 and Listhen 1.10.1, whose SIGINT/SIGTERM handlers exit without awaiting Nuxt close hooks. An OS stop of stock `nuxt dev` can therefore interrupt active watch work. When managing Nuxt programmatically, await `nuxt.close()` before terminating the process.

## Subscription provider isolation

Subscription runners currently require POSIX process groups on Linux or macOS; Windows fails before native startup. Both use an empty temporary working directory and exclude API keys, Node startup code and ambient proxy/CA overrides from child environments. Claude disables user/project setting sources, hooks, plugins, skills, MCP and ordinary tools, while retaining the SDK's structured-output helper. It verifies subscription account information before sending the prompt. Codex starts in the temporary directory with a temporary `HOME` and `CODEX_HOME`; only `auth.json` links to the configured vendor auth location. This requires file-backed Codex authentication; keyring-only logins are unsupported and fail authentication rather than falling back to API access. For a keyring-only setup, configure the vendor option `cli_auth_credentials_store = "file"` and sign in explicitly with `codex login` before rerunning Lexaflow. Lexaflow never extracts keyring credentials or runs login automatically. Its read-only sandbox disables tool network access and web search; the subscription service still needs network access. The login method is forced to ChatGPT. Unexpected tool events abort the batch.

Lexaflow owns the native process handles and POSIX groups. Shutdown sends SIGTERM, escalates to SIGKILL within the original shutdown interval, and awaits native exit. Codex uses the pinned SDK's public executable override through a temporary byte bridge; cleanup also observes that bridge's exit. Controlled fake executables under the actual pinned SDKs test startup settings, cancellation, failures and noncooperative children without vendor generation. These tests do not certify every vendor configuration. Managed administrator settings/hooks, processes that detach from the owned group and uninterruptible OS processes remain outside this boundary. Claude can use its vendor auth/config storage; Codex auth refresh can reach the linked auth file. Vendor diagnostics and managed state outside the working directory may persist. This is not a universal OS sandbox or a zero-persistence mode. Recheck these controls and process tests on each SDK upgrade.

## Release checks

Set the same version in all three package manifests and update the changelog. Dispatch the release workflow on `main` with `dry-run=true` to validate the tarballs. After publishing, verify all three versions on npm and run the README quick start in a clean project.

If publishing fails, rerun the `publish` job. It checks out the same commit, installs the frozen lockfile and rebuilds the tarballs.

```sh
gh run view RUN_ID --json jobs --jq '.jobs[] | {name, databaseId}'
gh run rerun RUN_ID --job PUBLISH_JOB_ID
```

### Independent translation review

Use Node 26 and the clean, versioned release checkout. Retain its commit and the exact tarballs used to prepare the consumers. Generate and score from this same checkout. Build the packages, then prepare the installed consumers and Nuxt runtime as described above. The release-quality runner uses the installed library and the frozen 24-group German corpus. It generates English, Polish and Japanese with Anthropic Haiku, with item-level source context, glossary guidance, temperature 0.2 and prompt caching off. Haiku also reviews wording and checks meaning. To test Opus instead, set `LEXAFLOW_RELEASE_MODEL=claude-opus-5-5` for generation and scoring. The score covers the selected model with the release glossary and language guidance, including Polish editing roles and Japanese sharing permissions. Both profiles use CLDR pipe plurals, both Vue runtime profiles and the same $10 ledger, which stops admitting requests at $8. Set `ANTHROPIC_API_KEY` in your shell. Set the three approval variables after the release owner approves the shared $10 allowance and frozen corpus.

```sh
export LEXAFLOW_LIVE_VALIDATION=approve-shared-20-usd
export LEXAFLOW_VALIDATION_CORPUS_SHA256=6a6ad07746d1657c621105104cd70fca9ad8977244a333ed305840a8429db1a2
export LEXAFLOW_RELEASE_BUDGET_USD=10
node tests/compat/live/release-quality.ts generate --agent
```

The shared validation flag also applies to the release runner. Its separate ledger caps this run at $10. The command prints the run directory after both runtime profiles pass. Use a separate reviewer for each language. For Japanese, provide `ja.json`, `ja-review.json` and `rubric.md`. Keep the generation metadata private.

Record the reviewer ID and the agent provider and model in each form. Confirm `independent: true` and have the reviewer rate each translation. Each row has space for three scores from 1 to 5, a short reason and any critical errors. For a critical error, record its rubric `code` and a concrete `reason`. Save the returned forms in the run directory and run the scorer.

```sh
node tests/compat/live/release-quality.ts score "$RUN_DIR" "$RUN_DIR/en-review.json" "$RUN_DIR/pl-review.json" "$RUN_DIR/ja-review.json"
```

Archive the generation record, reviewer responses, assessment history and per-language score report with the candidate commit. Each language needs all 24 independent assessments, meaning and terminology scores of at least 4, naturalness of at least 3 per group and 4 on average, and zero unresolved critical errors. The scorer checks the commit, package version and tarball hash against the prepared consumer before it imports reviews. Review item IDs are scoped to that release and candidate output. Submit partial reviews across calls. Each invocation checks all input files before saving ratings. The score report includes the verified release identity and exits nonzero until all three languages pass. The report labels agent reviews as such. The release also requires 95/100 across the 72 ratings, weighting meaning, terminology and naturalness equally. After a correction, regenerate and review the final candidate before publishing.

### Independent semantic challenge

Prepare a private JSON array using the fields in the tracked development challenge. Each pair contains two different German source decisions and one candidate translation per target language. The candidate preserves the first source's meaning and contradicts the second. Record the SHA-256 of the original file before changing the implementation. Keep the cases private until scoring finishes.

From a clean candidate checkout with the approved Haiku allowance, run the comparison against the two installed library directories:

```sh
node tests/compat/live/meaning-challenge.ts holdout "$BASELINE_LIBRARY" "$CANDIDATE_LIBRARY" "$PRIVATE_CORPUS" "$FROZEN_SHA256"
```

The runner checks the corpus hash before provider access. Give the reviewer only `blind.json`. Save and hash the per-row verdicts before opening `key.json`. The assessment JSON includes the candidate commit in `candidate`, the SHA-256 of `blind.json` in `blindSha256`, the reviewer identifier in `reviewer`, and a `rows` array. Each row contains the blind `id` and a `verdict` of `correct`, `incorrect` or `withheld`. Use `withheld` for a null output. To count the outcomes by mode and language, run the offline scorer with the previously recorded assessment hash.

```sh
node tests/compat/live/score-meaning.ts "$RUN_DIR" "$ASSESSMENT_FILE" "$SEALED_SHA256"
```

It checks the hashes, candidate commit, IDs and withheld outputs before counting each condition. Once reviewers share a holdout's results with developers, use new cases for the next independent evaluation.

## Upgrade and performance checks

The installed-consumer suite opens a v8 lock and catalogs created with the published 0.10.1 library. One German value was edited and adopted, and a machine-translated key has a newer source. The candidate must request only the changed machine value, keep the adopted wording, and preserve the output and lock bytes on the next run.

After preparing the installed consumers, measure planning and writes against 2,000 source keys and three target locales:

```sh
pnpm test:consumer:setup
cd tests/consumers/.work/api
node programs/catalog-benchmark.mjs
```

The recording adapter reports calls and values with zero provider fees. The report includes wall time per scenario and peak memory for the process. On Linux with Node 26.13.1, the published 0.10.1 baseline took 4.19 seconds for 6,000 target values, 2.38 seconds for an unchanged run, and 2.80 seconds after changing one key. The corresponding request counts were 3, 0, and 3. Compare timings on the same runner.

## Token counting

LexaFlow uses the `o200k_base` encoding for offline cost estimates. Run `pnpm --filter @bosdev/lexaflow-library exec vitest run tests/unit/adapters/ai/tokens.test.ts` to check known counts and the fallback.
