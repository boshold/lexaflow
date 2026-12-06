<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kboshold/lexaflow/main/lexaflow.svg">
    <img src="https://raw.githubusercontent.com/kboshold/lexaflow/main/lexaflow-light.svg" alt="LexaFlow" width="600">
  </picture>
</p>

# LexaFlow for Nuxt

Validate translation catalogs when Nuxt builds. LexaFlow can also generate updated locale files when source messages change in development or before a production build.

[Install](#install) · [Quick start](#quick-start) · [Generate translations](#generate-translations) · [Module guide](https://github.com/kboshold/lexaflow/blob/main/docs/nuxt.md)

## Install

Add the module to a Nuxt 4 project.

```sh
pnpm add -D @bosdev/lexaflow-nuxt
```

The Nuxt module installs the translation engine automatically. It generates and validates locale files. The example uses `@nuxtjs/i18n` to load those files in the app, so add it if your app does not already use it.

```sh
pnpm add @nuxtjs/i18n
```

### Nuxt dependency audit

Nuxt 4.7.1 can pull vulnerable versions of `tar` and `minimatch` through Nitro. If your audit reports these paths, merge the following into the root `pnpm-workspace.yaml` of your app and reinstall.

```yaml
overrides:
  '@mapbox/node-pre-gyp>tar': '8.0.2'
  'readdir-glob>minimatch': '^11.0.10'
```

```sh
pnpm install
pnpm audit --prod
```

The overrides apply to your app's dependency tree. Remove them once your Nuxt dependencies resolve patched versions on their own.

## Quick start

1. Create `locales/source/common.json` with these messages.

   ```json
   {
     "greeting": "Hello {{name}}",
     "save": "Save changes"
   }
   ```

2. Create `lexaflow.config.ts` in the project root. Both the CLI and the Nuxt module read this file.

   ```ts
   export default {
     sourceLocale: 'en',
     targetLocales: ['de', 'fr'],
     sourceFiles: ['locales/source/**/*.json'],
     outputFormat: 'nuxt-i18n',
     outputDir: 'i18n/locales',
     adapter: 'ai',
     ai: {
       provider: 'anthropic',
       apiKey: '$ANTHROPIC_API_KEY',
     },
   }
   ```

3. Register both modules and point Nuxt I18n to the generated locale files. Merge these options into your existing `nuxt.config.ts`.

   ```ts
   export default defineNuxtConfig({
     modules: ['@nuxtjs/i18n', '@bosdev/lexaflow-nuxt'],
     i18n: {
       defaultLocale: 'en',
       langDir: 'locales',
       locales: [
         { code: 'en', file: 'en.json' },
         { code: 'de', file: 'de.json' },
         { code: 'fr', file: 'fr.json' },
       ],
     },
   })
   ```

## Generate translations

Generate the initial locale files with the CLI before starting the Nuxt app. Run the preview first. When you're ready to translate, put `ANTHROPIC_API_KEY` in your shell or project `.env` and keep `.env` out of Git.

```sh
pnpm add -D @bosdev/lexaflow
pnpm exec lexaflow translate --dry
pnpm exec lexaflow translate
pnpm exec nuxt dev
```

LexaFlow writes the source and target files to `i18n/locales`. Use the generated messages in a page or component. With German selected, this greeting might render as `Hallo Ada`.

```vue
<p>{{ $t('greeting', { name: 'Ada' }) }}</p>
```

Commit the generated catalogs and `.lexaflow-lock.json` with the source messages. If you already have translations, adopt them before the first run. [Adopt existing catalogs](https://github.com/kboshold/lexaflow/blob/main/docs/adopting.md)

## Choose when to translate

| Setting | Behavior |
| --- | --- |
| Both options off (default) | Production builds validate config, source, and existing output offline. |
| `watchOnDev: true` | Development sessions translate when source files change. |
| `translateOnBuild: true` | Production builds translate pending messages and fail if the translation cannot complete. |

Use `lexaflow.config.ts` to share settings with the CLI. Keep the Nuxt-specific options in `nuxt.config.ts`. The module loads the shared file automatically, and inline options override it. Use `configFile` for a different path. [Module configuration](https://github.com/kboshold/lexaflow/blob/main/docs/nuxt.md) · [CLI and CI recipes](https://github.com/kboshold/lexaflow/blob/main/docs/ci-translation.md) · [Provider setup](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md)

## License

MIT. [License](https://github.com/kboshold/lexaflow/blob/main/LICENSE)
