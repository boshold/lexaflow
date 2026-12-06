# LexaFlow CLI

Translate the messages that changed and keep translations edited by hand. LexaFlow reads JSON, JSON5, and YAML catalogs and writes locale files for Vue I18n, Nuxt I18n, and i18next.

## Get started

Run these commands from your project root.

```sh
pnpm add -D @bosdev/lexaflow
pnpm exec lexaflow init
pnpm exec lexaflow validate
pnpm exec lexaflow translate --dry
```

The starter creates a config and sample messages. The dry run shows pending translations and estimates the cost without calling a provider.

## Translate your catalog

Set up a provider and add its credentials as environment variables. Edit your source messages, run the translation, and check the output.

```sh
pnpm exec lexaflow translate
pnpm exec lexaflow qa
```

[Translation walkthrough](https://github.com/kboshold/lexaflow#translate-your-first-messages) · [Provider setup](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md) · [CLI reference](https://github.com/kboshold/lexaflow/blob/main/docs/cli.md)
