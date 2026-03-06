import { createRequire } from 'node:module'
import { Command } from 'commander'
import { translateHandler } from './commands/translate.js'
import type { TranslateCliOptions } from '../options.js'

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

export { program }

export function run(): void {
  program.parse()
}
