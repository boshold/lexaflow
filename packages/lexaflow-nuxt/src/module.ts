import { defineNuxtModule, useLogger } from '@nuxt/kit'
import type { NuxtModule } from '@nuxt/schema'
import { createEngine } from '@bosdev/lexaflow-library'
import type { LexaflowConfig, WatchSession } from '@bosdev/lexaflow-library'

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
      const logger = useLogger('lexaflow')
      let watchSession: WatchSession | undefined

      nuxt.hook('ready', async () => {
        const session = await engine.watch()
        if (session === watchSession) return
        watchSession = session
        void session.closed.catch(() => {
          logger.error('Translation watcher stopped after an error. Restart the development server to resume watching.')
        })
      })
      nuxt.hook('close', async () => {
        await engine.stopWatch()
      })
    }

    if (!nuxt.options.dev) {
      nuxt.hook('build:before', async () => {
        await engine.translate({ ci: true })
      })
    }
  },
})

export default module
