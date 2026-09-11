import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createLogger, defineConfig, detectFramework } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'

const logger = createLogger('cli')

export async function initHandler(opts: GlobalOptions): Promise<number> {
  if (opts.ci) {
    logger.error('init command is not available in CI mode')
    return 2
  }

  const cwd = process.cwd()
  const configPath = resolve(cwd, 'lexaflow.config.ts')

  if (existsSync(configPath)) {
    logger.error('Config file already exists: lexaflow.config.ts')
    return 2
  }

  const framework = detectFramework(cwd) ?? 'vue-i18n'
  logger.info(`Detected framework: ${framework}`)

  const sourceDir = resolve(cwd, 'locales/source')

  mkdirSync(sourceDir, { recursive: true })

  const exampleSource = resolve(sourceDir, 'common.json')
  if (!existsSync(exampleSource)) {
    writeFileSync(
      exampleSource,
      JSON.stringify(
        {
          'app.title': 'My Application',
          'app.welcome': 'Welcome to {name}',
        },
        null,
        2,
      ) + '\n',
    )
    logger.info(`Created example source: locales/source/common.json`)
  }

  const configContent = `import { defineConfig } from '@bosdev/lexaflow-library'

export default defineConfig({
  sourceLocale: 'en',
  targetLocales: ['de', 'fr'],
  sourceFiles: ['locales/source/**/*.json'],
  outputFormat: '${framework}',
  outputDir: 'locales',
  adapter: 'deepl',
  deepl: {
    apiKey: '$DEEPL_API_KEY',
  },
  // To use Google Gemini, change adapter above to 'ai' and uncomment:
  // ai: {
  //   provider: 'google',
  //   apiKey: '$GOOGLE_AI_TOKEN',
  // },
  // For Mistral, use provider: 'mistral' and apiKey: '$MISTRAL_AI_TOKEN'.
})
`

  writeFileSync(configPath, configContent)
  logger.info('Created config: lexaflow.config.ts')
  logger.info('Run `lexaflow translate` to start translating')

  return 0
}
