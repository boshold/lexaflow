import { defineNuxtModule } from '@nuxt/kit'
import type { NuxtModule } from '@nuxt/schema'
import { createEngine } from '@bosdev/lexaflow-library'
import type { LexaflowConfig } from '@bosdev/lexaflow-library'

export interface NuxtLexaflowOptions extends Partial<LexaflowConfig> {
  watchOnDev?: boolean
}

const module: NuxtModule<NuxtLexaflowOptions> = defineNuxtModule<NuxtLexaflowOptions>({
  meta: {
    name: '@bosdev/lexaflow-nuxt',
    configKey: 'lexaflow',
  },
  defaults: {
    watchOnDev: true,
  },
  async setup(options, nuxt) {
    const { watchOnDev, ...configOverrides } = options
    const engine = createEngine(configOverrides)

    if (nuxt.options.dev && watchOnDev) {
      nuxt.hook('ready', () => engine.watch())
      nuxt.hook('close', () => engine.stopWatch())
    }

    if (!nuxt.options.dev) {
      nuxt.hook('build:before', async () => {
        await engine.translate({ ci: true })
      })
    }
  },
})

export default module
