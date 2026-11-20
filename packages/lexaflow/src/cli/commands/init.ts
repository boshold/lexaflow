import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { DEFAULT_LOCK_FILE, DEFAULT_OUTPUT_DIR, DEFAULT_SOURCE_LOCALE, LOCAL_CONFIG_EXTENSIONS, createLogger, detectFramework } from '@bosdev/lexaflow-library'
import { ensureLocalConfigIgnored } from '../provider-picker.js'
import { ensureRunDataIgnored, ensureTransactionIgnored } from '../transaction-ignore.js'
import { setupLockMergeDriver } from '../lock-merge-driver.js'
import { EXIT_CODES } from '../exit-codes.js'

const logger = createLogger('cli')

export async function initHandler(opts: { ci?: boolean }, cwd = process.cwd()): Promise<number> {
  if (opts.ci) {
    logger.error('init command is not available in CI mode')
    return EXIT_CODES.USAGE
  }

  const configPath = resolve(cwd, 'lexaflow.config.ts')

  const existing = LOCAL_CONFIG_EXTENSIONS.map(extension => `lexaflow.config${extension}`).find(name => existsSync(resolve(cwd, name)))
  if (existing !== undefined) {
    logger.error(`Config file already exists: ${existing}`)
    return EXIT_CODES.USAGE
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
          'app.welcome': 'Welcome to {{name}}',
        },
        null,
        2,
      ) + '\n',
    )
    logger.info(`Created example source: locales/source/common.json`)
  }

  const configContent = `import { defineConfig } from '@bosdev/lexaflow-library'

export default defineConfig({
  sourceLocale: '${DEFAULT_SOURCE_LOCALE}',
  targetLocales: ['de', 'fr'],
  sourceFiles: ['locales/source/**/*.json'],
  outputFormat: '${framework}',
  outputDir: '${DEFAULT_OUTPUT_DIR}',
  adapter: 'deepl',
  deepl: {
    apiKey: '$DEEPL_API_KEY',
  },
  // To translate with an AI model, change adapter above to 'ai' (the deepl block can stay) and uncomment:
  // ai: {
  //   // provider may be omitted so each developer chooses (picker, --ai-provider,
  //   // LEXAFLOW_AI_PROVIDER or lexaflow.config.local.json); or set a team default:
  //   // provider: 'google',
  //   providers: {
  //     'google': { model: 'gemini-3.6-flash', apiKey: '$GOOGLE_AI_TOKEN', tier: 'free' },
  //     'mistral': { model: 'mistral-small-latest', apiKey: '$MISTRAL_AI_TOKEN' },
  //     'anthropic': { model: 'claude-haiku-5-5', apiKey: '$ANTHROPIC_API_KEY' },
  //     'openai': { model: 'gpt-6-luna', apiKey: '$OPENAI_API_KEY' },
  //     // Experimental: runs your own logged-in Claude Code / Codex CLI
  //     'claude-code': { model: 'claude-haiku-5-5' },
  //     'codex': { model: 'gpt-6-luna' },
  //   },
  //   review: true,
  //   formality: 'prefer_more',
  // },
})
`

  writeFileSync(configPath, configContent)
  logger.info('Created config: lexaflow.config.ts')
  ensureLocalConfigIgnored(cwd)
  ensureTransactionIgnored(cwd)
  if (ensureRunDataIgnored(cwd)) logger.info('Git-ignored .lexaflow-calibration.json (local estimate calibration data, written next to the lock file)')
  const mergeDriver = setupLockMergeDriver(cwd, DEFAULT_LOCK_FILE)
  if (mergeDriver) logger.info(`Registered the lock merge driver for ${mergeDriver.pattern} (.gitattributes and local git config)`)
  logger.info('Run `lexaflow translate` to start translating')

  return EXIT_CODES.OK
}
