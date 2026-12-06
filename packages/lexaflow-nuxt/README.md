# LexaFlow for Nuxt

Validate translation files during Nuxt builds. You can also generate updated translations on source changes in development or before production builds.

## Install

```sh
pnpm add -D @bosdev/lexaflow-nuxt
```

Add the module to `nuxt.config.ts` and point it to your LexaFlow config.

```ts
export default defineNuxtConfig({
  modules: ['@bosdev/lexaflow-nuxt'],
  lexaflow: {
    configFile: 'lexaflow.config.ts',
  },
})
```

The build validates your config and catalog files offline by default. Set `watchOnDev: true` to translate source changes in development, or `translateOnBuild: true` to generate translations before a build.

[Nuxt module guide](https://github.com/kboshold/lexaflow/blob/main/docs/nuxt.md) · [Provider setup](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md)
