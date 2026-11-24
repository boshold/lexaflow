# DeepL

This page covers the DeepL adapter.

Put the key in `.env`:

```dotenv
DEEPL_API_KEY=your-key
```

Configure the adapter:

```ts
import { defineConfig } from '@bosdev/lexaflow-library'

export default defineConfig({
  sourceLocale: 'en',
  targetLocales: ['de', 'fr'],
  sourceFiles: ['locales/source/**/*.json'],
  outputFormat: 'i18next',
  outputDir: 'locales',
  adapter: 'deepl',
  deepl: {
    apiKey: '$DEEPL_API_KEY',
  },
})
```

The DeepL adapter also supports `freeApi`, `modelType`, `formality`, `formalityPerLocale`, `splitSentences`, `glossaryIds`, `customInstructions`, `batchSize`, and `includeKeyContext`. Set `batchSize` to an integer from 1 to 50.
