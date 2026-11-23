# lexaflow documentation

This is the index of the lexaflow reference pages. Start with the [README](../README.md) for install and a quick start.

## Using lexaflow

| Page | Covers |
| --- | --- |
| [CLI reference](cli.md) | Commands, config file lookup, translation modes, CI flags, exit codes, JSON output |
| [Configuration](configuration.md) | Top-level config fields and their defaults |
| [Existing and hand-written translations](adopting.md) | `adopt`, machine-made locales, `handWrittenLocales` |
| [Lock file](lock-file.md) | Lock format, Git merge driver, recovery files |
| [Namespaces and file layout](namespaces.md) | Source files, namespaces, output paths, merging locks |
| [Source hints and plurals](source-hints-and-plurals.md) | `$note`, `$maxLength`, `$countMessage`, plural generation, vue-i18n plural rules |
| [Translating in CI](ci-translation.md) | CI recipes, secrets, budgets, workflow templates in [examples/ci](../examples/ci/) |

## Translation providers

| Page | Covers |
| --- | --- |
| [AI providers](ai-providers.md) | Providers, provider selection, settings, estimates, budgets, prompt caching, Message Batches |
| [Glossary, term notes and instructions](glossary-and-notes.md) | `customInstructions`, `termNotes`, `glossary`, `glossary suggest` |
| [DeepL](deepl.md) | DeepL adapter |

## Quality

| Page | Covers |
| --- | --- |
| [Checking the output](qa-checks.md) | `qa` checks, baselines, `--since`, configuration |
| [Repairing flagged values](review.md) | `review`, review memory, `review: 'flagged'` |

## Integrations

| Page | Covers |
| --- | --- |
| [Library use](library.md) | `createEngine`, `loadLexaflowConfig`, watch, cancellation |
| [Nuxt module](nuxt.md) | `@bosdev/lexaflow-nuxt` |
| [Agent setup prompt](../packages/lexaflow/AGENTS.md) | Instructions for a coding agent that sets up lexaflow |

## Project

| Page | Covers |
| --- | --- |
| [Development](development.md) | Running the checks and test suites, release validation |
| [Changelog](../CHANGELOG.md) | Changes per release |
| [Migrate to grouped lock v8](migration.md) | Upgrade from 0.7 to 0.8 |
| [Migrating to 0.9](migration-0.9.md) | Upgrade from 0.8 to 0.9 |
| [Migrating to 0.10](migration-0.10.md) | Upgrade from 0.9 to 0.10 |
