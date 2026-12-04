# DeepL

Use the DeepL adapter with a Free or Pro API key. The key determines the endpoint.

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

Set `batchSize` to an integer from 1 to 50. Other settings include `modelType`, `formality`, `formalityPerLocale`, `splitSentences`, `glossaryIds`, `customInstructions`, and `includeKeyContext`.

LexaFlow reports the billed characters DeepL confirms. If you set `--max-cost` or `translation.maxCost` and the run needs DeepL, LexaFlow stops before calling the API.
