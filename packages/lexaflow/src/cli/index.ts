import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { Command } from 'commander'
import { setLogLevel } from '@bosdev/lexaflow-library'
import { translateHandler } from './commands/translate.js'
import { validateHandler } from './commands/validate.js'
import { statusHandler } from './commands/status.js'
import type { StatusCliOptions } from './commands/status.js'
import { qaHandler } from './commands/qa.js'
import type { QaCliOptions } from './commands/qa.js'
import { reviewHandler } from './commands/review.js'
import type { ReviewCliOptions } from './commands/review.js'
import { glossarySuggestHandler } from './commands/glossary.js'
import type { GlossarySuggestCliOptions } from './commands/glossary.js'
import { adoptHandler } from './commands/adopt.js'
import type { AdoptCliOptions } from './commands/adopt.js'
import { lockMergeDriverHandler, lockMergeHandler, lockSetupGitHandler } from './commands/lock.js'
import type { LockSetupGitCliOptions } from './commands/lock.js'
import { initHandler } from './commands/init.js'
import { providerHandler } from './commands/provider.js'
import type { ProviderCliOptions } from './commands/provider.js'
import { importHandler } from './commands/import.js'
import type { ImportCliOptions } from './commands/import.js'
import type { TranslateCliOptions } from '../options.js'
import type { GlobalOptions } from '../options.js'
import { toLogLevel } from '../options.js'
import { exitAfterFlush, ignoreBrokenPipe } from './exit.js'

function loadVersion(): string {
  try {
    const dir = dirname(fileURLToPath(import.meta.url))
    // Walk up until we find package.json
    for (let d = dir; d !== dirname(d); d = dirname(d)) {
      try {
        const pkg = JSON.parse(readFileSync(resolve(d, 'package.json'), 'utf-8'))
        if (pkg.name === '@bosdev/lexaflow') return pkg.version
      } catch { /* keep walking */ }
    }
  } catch { /* fallback */ }
  return '0.0.0-dev'
}
const version = loadVersion()

/** Subcommand flag, then the global flag, then `LEXAFLOW_CONFIG`; undefined falls back to the default lookup. */
export function resolveConfigOption(...candidates: unknown[]): string | undefined {
  return candidates.find((value): value is string => typeof value === 'string' && value.length > 0)
}

const program = new Command()

program
  .name('lexaflow')
  .description('Translation pipeline CLI for i18n projects')
  .version(version)
  // Program options only before the subcommand, so `lexaflow qa --config x` reaches the subcommand
  .enablePositionalOptions()
  .option('--config <path>', 'Config file path for every command (env LEXAFLOW_CONFIG); a subcommand --config wins')
  .hook('preAction', async (_program, action) => {
    // Commands without --config (init, lock merge-driver) ignore the global flag and LEXAFLOW_CONFIG
    if (!action.options.some(option => option.long === '--config')) return
    const config = resolveConfigOption(action.opts().config, program.opts().config, process.env.LEXAFLOW_CONFIG)
    if (config === undefined) return
    if (!existsSync(resolve(config))) {
      console.error(`Config file not found: ${config}`)
      await exitAfterFlush(2)
    }
    action.setOptionValue('config', config)
  })

program
  .command('translate', { isDefault: true })
  .description('Run the translation pipeline')
  .option('--config <path>', 'Config file path override')
  .option('--check', 'Exit 3 when translations are pending; translates and writes nothing, needs no API key')
  .option('--non-interactive', 'Never prompt (also when stdin and stdout are terminals)')
  .option('--ci', 'Legacy: no prompts, and exit with an error when anything was translated')
  .option('--dry', 'Dry run (no writes, no API calls)')
  .option('--max-cost <usd>', 'Maximum run cost in USD')
  .option('--provider <name>', 'Adapter override')
  .option('--ai-provider <name>', 'AI provider for this run')
  .option('--ai-model <id>', 'AI model for this run')
  .option('--verbose', 'Verbose output')
  .option('--quiet', 'Minimal output')
  .option('--locales <locales>', 'Comma-separated locale filter')
  .option('--keys <pattern>', 'Key glob filter')
  .option('--force', 'Re-translate everything except hand edits accepted with adopt')
  .option('--include-adopted', 'With --force: also re-translate hand edits accepted with adopt')
  .option('--reset-lock', 'Ignore the existing lock file and start from an empty lock')
  .option('--prune', 'Remove orphaned keys')
  .option('--watch', 'Watch mode')
  .action(async (opts: TranslateCliOptions) => {
    setLogLevel(toLogLevel(opts))
    const code = await translateHandler(opts)
    if (!opts.watch || code !== 0) await exitAfterFlush(code)
  })

program
  .command('validate')
  .description('Validate source translation files')
  .option('--config <path>', 'Config file path override')
  .action(async (opts: GlobalOptions) => {
    const code = await validateHandler(opts)
    await exitAfterFlush(code)
  })

program
  .command('status')
  .description('Show translation coverage status')
  .option('--config <path>', 'Config file path override')
  .option('--json', 'Machine-readable JSON output')
  .option('--locales <locales>', 'Comma-separated locale filter')
  .action(async (opts: StatusCliOptions) => {
    const code = await statusHandler(opts)
    await exitAfterFlush(code)
  })

program
  .command('adopt')
  .description('Accept the current output values as the lock baseline (writes only the lock)')
  .option('--locales <locales>', 'Comma-separated locales to adopt (required)')
  .option('--config <path>', 'Config file path override')
  .option('--dry', 'Print counts, write nothing')
  .option('--reset-lock', 'Ignore the existing lock file and start from an empty lock')
  .action(async (opts: AdoptCliOptions) => {
    const code = await adoptHandler(opts)
    await exitAfterFlush(code)
  })

program
  .command('qa')
  .description('Check the output against the source offline (placeholders, plurals, glossary, encoding, ...)')
  .option('--locales <locales>', 'Comma-separated target locales (default: all)')
  .option('--keys <pattern>', 'Key glob filter')
  .option('--json', 'Machine-readable JSON output')
  .option('--limit <n>', 'Findings listed per check (default: 20)')
  .option('--all', 'List every finding')
  .option('--baseline <file>', 'Report and fail only on findings not in this baseline file')
  .option('--write-baseline <file>', 'Write the current findings to a baseline file')
  .option('--since <ref>', 'Report and fail only on findings for values that are new or changed since this git ref')
  .option('--include-reviewed', 'Also list findings accepted by review (review memory); they never fail qa')
  .option('--config <path>', 'Config file path override')
  .action(async (opts: QaCliOptions) => {
    const code = await qaHandler(opts)
    await exitAfterFlush(code)
  })

program
  .command('review')
  .description('Send values with qa findings to the review model and write back verified corrections only')
  .option('--locales <locales>', 'Comma-separated target locales (default: all)')
  .option('--keys <pattern>', 'Key glob filter')
  .option('--checks <checks>', 'Comma-separated checks to review (default: glossary,unchanged,length,capitalization,encoding,leftover,inconsistent)')
  .option('--baseline <file>', 'Skip findings in this qa baseline file')
  .option('--dry', 'Count the values and estimate the cost; send nothing, write nothing')
  .option('--max-cost <usd>', 'Maximum run cost in USD')
  .option('--recheck', 'Ignore the review memory and send values an earlier review accepted')
  .option('--min-severity <severity>', 'Lowest finding severity to send: info (default) or warning')
  .option('--json', 'Machine-readable JSON output')
  .option('--non-interactive', 'Never prompt (review never prompts; accepted for scripts that pass it to every command)')
  .option('--verbose', 'Verbose output')
  .option('--quiet', 'Minimal output')
  .option('--config <path>', 'Config file path override')
  .action(async (opts: ReviewCliOptions) => {
    setLogLevel(toLogLevel(opts))
    const code = await reviewHandler(opts)
    await exitAfterFlush(code)
  })

const glossary = program
  .command('glossary')
  .description('Draft and maintain AI glossaries')

glossary
  .command('suggest')
  .description('Draft glossary entries for target locales into a reviewable file (keeps existing entries)')
  .option('--locales <locales>', 'Comma-separated target locales (required)')
  .option('--out <file>', 'Glossary file to create or extend (.json, .json5, .yaml) (required)')
  .option('--from-glossary <locale>', 'Use the terms of this locale\'s ai.glossary instead of extracting them from the source')
  .option('--reference-mode <mode>', 'How the --from-glossary translation is sent: hint (meaning only), pivot (plus the en glossary entry), none (default: pivot with an en glossary, else hint)')
  .option('--max-terms <n>', 'Most terms extracted from the source', '50')
  .option('--wrap', 'Write { "<locale>": { ... } } also for a single locale (default: a flat term map for one locale)')
  .option('--max-cost <usd>', 'Maximum cost in USD')
  .option('--dry', 'Estimate only; send nothing, write nothing')
  .option('--config <path>', 'Config file path override')
  .action(async (opts: GlossarySuggestCliOptions) => {
    const code = await glossarySuggestHandler(opts)
    await exitAfterFlush(code)
  })

const lock = program
  .command('lock')
  .description('Maintain the lock file')

lock
  .command('merge')
  .description('Copy entries of older lock files into this config\'s lock under a new namespace')
  .argument('<sources...>', 'Older lock files as <file>=<namespace> (empty namespace for the root)')
  .option('--config <path>', 'Config file path override')
  .option('--dry', 'Print counts, write nothing')
  .action(async (sources: string[], opts: GlobalOptions) => {
    const code = await lockMergeHandler({ ...opts, sources })
    await exitAfterFlush(code)
  })

lock
  .command('merge-driver')
  .description('git merge driver for the lock file (registered by lock setup-git): merges entries of %O %A %B into %A')
  .argument('<base>', 'Common ancestor (%O)')
  .argument('<ours>', 'Current version, receives the result (%A)')
  .argument('<theirs>', 'Other branch (%B)')
  .action(async (base: string, ours: string, theirs: string) => {
    await exitAfterFlush(lockMergeDriverHandler(base, ours, theirs))
  })

lock
  .command('setup-git')
  .description('Register the lock merge driver in .gitattributes and the local git config')
  .option('--config <path>', 'Config file path override')
  .option('--command <cmd>', 'Command that runs lexaflow in this repository (default: npx --no-install lexaflow)')
  .action(async (opts: LockSetupGitCliOptions) => {
    await exitAfterFlush(await lockSetupGitHandler(opts))
  })

program
  .command('provider')
  .description('Choose the AI provider for this project or list detected providers')
  .option('--config <path>', 'Config file path override')
  .option('--list', 'Print detected providers and the current selection without prompting')
  .option('--json', 'Machine-readable JSON output (with --list)')
  .action(async (opts: ProviderCliOptions) => {
    const code = await providerHandler(opts)
    await exitAfterFlush(code)
  })

program
  .command('init')
  .description('Initialize lexaflow config and example files')
  .option('--ci', 'CI mode (not supported for init)')
  .action(async (opts: GlobalOptions) => {
    const code = await initHandler(opts)
    await exitAfterFlush(code)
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
    await exitAfterFlush(code)
  })

export { program }

export function run(): void {
  ignoreBrokenPipe(process.stdout)
  ignoreBrokenPipe(process.stderr)
  program.parse()
}
