# LexaFlow Library

Use LexaFlow from Node.js to validate catalogs, preview pending translations, and generate locale files. Install this package if your code imports the engine or uses typed configuration.

## Install

```sh
pnpm add @bosdev/lexaflow-library
```

## Preview pending translations

From a project with a LexaFlow config, load the engine and check for missing translations in the configured target languages.

```ts
import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'

const config = await loadLexaflowConfig({
  cwd: process.cwd(),
  requireAiProvider: false,
})
const engine = createEngine(config)

const plan = await engine.translate({ mode: 'missing', check: true })
console.log(plan)
```

The engine also provides validation, QA, and file watching. It uses the same catalog and lock format as the [LexaFlow CLI](https://www.npmjs.com/package/@bosdev/lexaflow).

[Library guide](https://github.com/kboshold/lexaflow/blob/main/docs/library.md) · [Configuration](https://github.com/kboshold/lexaflow/blob/main/docs/configuration.md)
