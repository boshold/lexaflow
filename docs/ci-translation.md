# CI translation

## Check translations on pull requests

Commit the scoped registry settings from [Install](../README.md#install). Grant the consumer repository read access to the GitHub packages. In your trusted workflow, grant `contents: read` and `packages: read` and set `NODE_AUTH_TOKEN: ${{ github.token }}` on the frozen install step. Use the Node and pnpm versions pinned by your project.

After installation, run these steps without provider credentials:

```sh
pnpm exec lexaflow qa
pnpm exec lexaflow translate --check
```

QA reports invalid output. The completeness check exits 3 when translations are pending and 0 when current. To generate missing translations in CI, adapt the [trusted workflow templates](../examples/ci/).

## Configure the consumer

Install a pinned Lexaflow version in your project's frozen pnpm dependency graph. Use your pinned Node and pnpm setup before the template's install step. Supported Node versions are 22.22.0+, 24.11.0+, or 26+ within the declared engine ranges. No Bun or native build is required for the Anthropic API path; optional subscription SDKs need not be installed for it.

The example script assumes `lexaflow.config.ts`, `outputDir: 'locales'`, and `lockFile: '.lexaflow-lock.json'`, all relative to the project root. Adapt both the CLI configuration and artifact paths together. Keep translation output and lock in dedicated paths that contain no credentials. Configure German source and every target, including English:

```ts
import { defineConfig } from '@bosdev/lexaflow-library'

export default defineConfig({
  sourceLocale: 'de',
  sourceFiles: ['translations/*.de.json'],
  targetLocales: ['en', 'fr', 'pl'],
  outputFormat: 'vue-i18n',
  outputDir: 'locales',
  lockFile: '.lexaflow-lock.json',
  adapter: 'ai',
  ai: { provider: 'anthropic', review: false },
  translation: { maxCost: 2 },
})
```

Inject `ANTHROPIC_API_KEY` only into the translation step. Set `LEXAFLOW_MAX_COST` explicitly for your product; the sample value of 2 USD is an admission estimate, not a guaranteed vendor invoice limit. Unknown measured usage stays unknown in reports. This setting does not create or reset any separate live-validation allowance.

Before using existing output, follow the [v8 migration and scoped adoption instructions](migration.md). Versions 1 through 7 cannot be reused or converted automatically. Snapshot output, source artifacts and lock together before explicitly rebuilding a baseline. Do not reset or adopt automatically in CI.

## Select the workflow

A trusted PR fills absent English messages:

```sh
pnpm exec lexaflow translate --provider ai --ai-provider anthropic --mode missing --locales en --human-edits preserve --non-interactive --max-cost 2 --json
```

A dedicated workflow fills absent messages in every configured target, including English:

```sh
pnpm exec lexaflow translate --provider ai --ai-provider anthropic --mode missing --human-edits preserve --non-interactive --max-cost 2 --json
```

Missing mode leaves present empty, invalid, stale, human-edited, untracked and count-incomplete groups untouched and does not accept them into the lock. A partly populated runtime group is present; missing mode does not complete it. Existing structural errors still fail with diagnostics, even if `pending` and `failed` are both zero. Locale filters scope translation work and its usage/estimate reports; structural validation still inspects configured output beyond that work scope. Presence, staleness and ownership alone do not fail a missing-only run. Deterministic source-locale runtime artifacts can regenerate separately as `sourceFilesWritten`; `--check` and `--dry` never write them.

Missing mode rejects `--force`, `--prune`, and `--reset-lock`. Even `--human-edits replace` cannot replace present values in missing mode. Do not use legacy `--ci`: it deliberately fails when translation changed output successfully.

Glossary, style and formality edits do not automatically retranslate existing output. Use QA and targeted review for flagged terminology issues. Refresh stale machine output deliberately with incremental selection:

```sh
pnpm exec lexaflow translate --mode incremental --locales en,fr --human-edits preserve --non-interactive
```

For a scoped style refresh, force selection while preserving human and adopted output:

```sh
pnpm exec lexaflow translate --mode incremental --locales en --keys 'checkout.*' --force --human-edits preserve --non-interactive
```

Replace protected output only after explicitly reviewing the scope:

```sh
pnpm exec lexaflow translate --mode incremental --locales en --keys 'checkout.*' --force --human-edits replace --non-interactive
```

## Trust and retained results

Copy the appropriate YAML template and `translate.sh` into your consumer only after adapting paths. Configure the `trusted-translation` environment with required reviewers and allowed refs. A same-repository PR condition excludes forks and Dependabot, but does not make arbitrary PR code trusted. Review the head commit before releasing the environment secret, and prevent untrusted changes to the workflow, dependencies, scripts and config from executing with it. Never use `pull_request_target` to run untrusted checkout with secrets. Dedicated dispatch must also target a reviewed ref. Grant only `contents: read`; no Git write or package write permission is needed.

The script requires a fresh `translation-artifact` directory and refuses an existing snapshot before translation. Move a retained snapshot before another run. It records the CLI exit immediately, before copying artifacts. Exit 1 means a partial failure or structural diagnostics, exit 3 only comes from `--check`, and exit 4 means a budget or quota stop. The job stays failed while an `always()` upload retains `result.json`, stderr, the exit code, output, hidden v8 lock and adjacent recovery evidence. Successful committed groups remain locally available for review and a later manual Git commit. No example commits, pushes, or triggers another workflow. Artifact upload is a GitHub operation; offline tests verify the local capture directory and YAML wiring, not a remote upload.

Keep hidden-file upload enabled only for this dedicated artifact directory. Never upload `.env`, home directories, provider credentials or the whole checkout. After a recovery diagnostic, retain the matched snapshot and inspect documented recovery actions before another mutating command; copying evidence does not perform recovery or promise cross-machine or power-loss atomicity.

## Nuxt build and freshness checks

Nuxt defaults to `translateOnBuild: false` and `watchOnDev: false`. A normal build validates configuration, source and present output structure without provider authentication. It does not enforce translation completeness or freshness. Use a separate explicit check for your desired scope:

```sh
pnpm exec lexaflow translate --check --mode missing --locales en --non-interactive --json
pnpm exec lexaflow translate --check --mode incremental --human-edits preserve --non-interactive --json
```

These checks are offline and write nothing. Missing checks test absence plus mandatory structural safety; incremental checks also expose stale or protected unresolved work. Opting into Nuxt build translation enables mutating translation and requires the selected provider's credentials.

## Run this repository's installed gates

Prepare frozen installed fixtures and browser tooling with network access, then execute the owned TestRunner gates offline:

```sh
pnpm test:consumer:prepare
pnpm test:consumer:ci
```

Preparation pins agent-browser 0.41.1 and Chrome 153.0.8010.12, verifies the browser archive hash, and installs Ubuntu Linux x64 browser dependencies. You can supply explicit absolute `LEXAFLOW_AGENT_BROWSER` and `LEXAFLOW_CHROME` paths instead. Execution downloads nothing and uses synthetic credential homes. Isolate runner hosts using TCP ports 49171, 49172 and 24678; a private daemon runtime alone does not isolate those ports.

Recipe tests run the installed CLI with the real config loader, engine, emitters, JSON reporter and persistence. A fixture-only Node hook replaces the provider factory with a deterministic adapter, so provider selection flags are exercised without authentication or API transport. Tests cover missing-only preservation, separate incremental replacement, partial stop capture and inactive workflow syntax. They do not validate hosted credential delivery or perform a remote artifact upload.
