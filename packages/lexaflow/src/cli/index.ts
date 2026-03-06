import { createRequire } from 'node:module'
import { Command } from 'commander'
import { translateHandler } from './commands/translate.js'
import { validateHandler } from './commands/validate.js'
import { statusHandler } from './commands/status.js'
import type { StatusCliOptions } from './commands/status.js'
import { initHandler } from './commands/init.js'
import { importHandler } from './commands/import.js'
import type { ImportCliOptions } from './commands/import.js'
import type { TranslateCliOptions } from '../options.js'
import type { GlobalOptions } from '../options.js'

const require = createRequire(import.meta.url)
const { version } = require('../../package.json') as { version: string }

const program = new Command()

program
  .name('lexaflow')
  .description('Translation pipeline CLI for i18n projects')
  .version(version)

program
  .command('translate', { isDefault: true })
  .description('Run the translation pipeline')
  .option('--config <path>', 'Config file path override')
  .option('--ci', 'CI mode (strict, no prompts)')
  .option('--dry', 'Dry run (no writes, no API calls)')
  .option('--provider <name>', 'Adapter override')
  .option('--verbose', 'Verbose output')
  .option('--quiet', 'Minimal output')
  .option('--locales <locales>', 'Comma-separated locale filter')
  .option('--keys <pattern>', 'Key glob filter')
  .option('--force', 'Re-translate everything')
  .option('--prune', 'Remove orphaned keys')
  .option('--watch', 'Watch mode')
  .action(async (opts: TranslateCliOptions) => {
    const code = await translateHandler(opts)
    process.exitCode = code
  })

program
  .command('validate')
  .description('Validate source translation files')
  .option('--config <path>', 'Config file path override')
  .action(async (opts: GlobalOptions) => {
    const code = await validateHandler(opts)
    process.exitCode = code
  })

program
  .command('status')
  .description('Show translation coverage status')
  .option('--config <path>', 'Config file path override')
  .option('--json', 'Machine-readable JSON output')
  .action(async (opts: StatusCliOptions) => {
    const code = await statusHandler(opts)
    process.exitCode = code
  })

program
  .command('init')
  .description('Initialize lexaflow config and example files')
  .option('--ci', 'CI mode (not supported for init)')
  .action(async (opts: GlobalOptions) => {
    const code = await initHandler(opts)
    process.exitCode = code
  })

program
  .command('import')
  .description('Import existing translation files')
  .requiredOption('--format <format>', 'Source format (vue-i18n, i18next, nuxt-i18n)')
  .requiredOption('--input <path>', 'Input file path')
  .requiredOption('--output <path>', 'Output file path')
  .option('--config <path>', 'Config file path override')
  .option('--locale <locale>', 'Override locale detection')
  .action(async (opts: ImportCliOptions) => {
    const code = await importHandler(opts)
    process.exitCode = code
  })

export { program }

export function run(): void {
  program.parse()
}
