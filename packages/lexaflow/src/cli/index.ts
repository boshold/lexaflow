import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { Command } from 'commander'
import { consola, type ConsolaReporter } from 'consola'
import { formatWithOptions } from 'node:util'
import { AI_PROVIDER_NAMES, REVIEW_CHECKS } from '@bosdev/lexaflow-library/option-values'
import type { GroupExecutionControl } from '@bosdev/lexaflow-library'
import { toLogLevel } from '../options.js'
import { exitAfterFlush, ignoreBrokenPipe } from './exit.js'
import type { createRuntimeHandlers } from './grouped-runtime.js'
import type { SignalHandlingOptions } from './grouped-runtime.js'
import type { GroupedCommandDependencies } from './grouped-commands.js'
import { createJsonReporter, rawArgumentsRequestJson, rawArgumentsRequestVerbose, runReportedCommand } from './json-reporter.js'
import type { JsonReporter } from './json-reporter.js'

export { EXIT_CODES } from './exit-codes.js'
export type { ExitCode } from './exit-codes.js'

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

export interface ProgramOptions {
  reporter?: JsonReporter
  dependencies?: Partial<GroupedCommandDependencies>
  cwd?: string
  exit?: (code: number) => Promise<void>
  executionControl?: GroupExecutionControl
  signals?: SignalHandlingOptions
}

type CommandOptions = Record<string, unknown>

export function createProgram(options: ProgramOptions = {}) {
const program = new Command()
const cwd = resolve(options.cwd ?? process.cwd())
let actionCode = 0
/**
 * Every command runs under signal handling; the handlers get the execution control.
 * `immediate`: the command never reads the abort signal, so the first signal exits at once.
 */
async function execute(commandOptions: CommandOptions, work: (handlers: ReturnType<typeof createRuntimeHandlers>) => Promise<number>, immediate = false): Promise<void> {
  const { createRuntimeHandlers, withCliExecutionControl } = await import('./grouped-runtime.js')
  const configured = options.executionControl ?? options.dependencies?.executionControl
  const json = commandOptions.json === true
  const code = await withCliExecutionControl(executionControl => work(createRuntimeHandlers({ reporter: options.reporter, json, cwd, dependencies: options.dependencies, executionControl })), configured, { ...options.signals, immediate })
  actionCode = code
  await options.exit?.(code)
}
program
  .name('lexaflow')
  .description('Translation pipeline CLI for i18n projects')
  .version(version)
  .addHelpText('after', '\nGet started:\n  lexaflow init\n  lexaflow validate\n  lexaflow translate --dry\n  lexaflow translate --check')
  .enablePositionalOptions()
  .option('--config <path>', 'Config file path; subcommand selection wins')
  .hook('preAction', async (_program, action) => {
    // The subcommand flag wins over the global one; LEXAFLOW_CONFIG is resolved by the handlers.
    const global: unknown = program.opts().config
    if (action.name() === 'import' || !action.options.some(option => option.long === '--config')) return
    if (action.opts().config === undefined && typeof global === 'string') action.setOptionValue('config', global)
  })

program
  .command('translate', { isDefault: true })
  .description('Run the translation pipeline')
  .option('--config <path>', 'Config file path override')
  .option('--mode <mode>', 'Translation mode: incremental or missing')
  .option('--human-edits <policy>', 'Human edits: preserve or replace')
  .option('--json', 'Machine-readable JSON output')
  .option('--check', 'Exit 3 when translations are pending; translates and writes nothing, needs no API key')
  .option('--non-interactive', 'Never prompt (also when stdin and stdout are terminals)')
  .option('--ci', 'Legacy: no prompts, and exit with an error when anything was translated')
  .option('--dry', 'Dry run (no writes, no API calls)')
  .option('--max-cost <usd>', 'Stop before a request that would take the estimated run cost above this amount (USD)')
  .option('--provider <name>', 'Translation adapter: ai or deepl')
  .option('--ai-provider <name>', `AI provider for this run: ${AI_PROVIDER_NAMES.join(', ')}`)
  .option('--ai-model <id>', 'AI model for this run')
  .option('--verbose', 'Verbose output')
  .option('--quiet', 'Minimal output')
  .option('--locales <locales>', 'Comma-separated locale filter')
  .option('--keys <pattern>', 'Key glob filter')
  .option('--force', 'Refresh eligible values; preserve human/baseline values and drift by default')
  .option('--include-adopted', 'With --force: also re-translate hand edits accepted with adopt')
  .option('--reset-lock', 'Ignore the existing lock file and start from an empty lock')
  .option('--prune', 'Remove orphaned keys')
  .option('--watch', 'Watch mode')
  .option('--batch', 'Anthropic: send the first pass as one Message Batch (half price, results within minutes to hours)')
  .option('--no-batch', 'Translate synchronously although ai.batch is set')
  .option('--batch-timeout <minutes>', 'Minutes to wait for the batch; it keeps running and the next run resumes it (default 1440)')
  .option('--batch-cancel', 'Cancel the recorded batch and wait until it ended; translates nothing')
  .option('--batch-discard', 'Cancel the recorded batch if it still runs, then drop its record; translates nothing')
  .option('--batch-discard-pending', 'Drop only a recorded batch whose id was lost; batches with an id and their paid results stay')
  .option('--batch-adopt <id>', 'Id of the submitted batch when a crash lost it before it was recorded')
  .action(async (opts: CommandOptions) => {
    const { setLogLevel } = await import('@bosdev/lexaflow-library')
    setLogLevel(toLogLevel(opts))
    await execute(opts, handlers => handlers.translate(opts))
  })

program
  .command('validate')
  .description('Validate config, source translation files and present output')
  .option('--strict', 'Treat unknown config keys as errors')
  .option('--config <path>', 'Config file path override')
  .option('--json', 'Machine-readable JSON output')
  .action(async (opts: CommandOptions) => {
    await execute(opts, handlers => handlers.validate(opts), true)
  })

program
  .command('status')
  .description('Show translation coverage status')
  .option('--config <path>', 'Config file path override')
  .option('--json', 'Machine-readable JSON output')
  .option('--locales <locales>', 'Comma-separated locale filter')
  .action(async (opts: CommandOptions) => {
    await execute(opts, handlers => handlers.status(opts), true)
  })

program
  .command('adopt')
  .description('Record the current output values in the lock as accepted (baseline, or machine with --origin machine); writes only the lock')
  .option('--locales <locales>', 'Comma-separated locales to adopt (required)')
  .option('--config <path>', 'Config file path override')
  .option('--dry', 'Print counts, write nothing')
  .option('--reset-lock', 'Ignore the existing lock file and start from an empty lock')
  .option('--origin <origin>', 'Origin of adopted values: baseline (protected, default) or machine (refreshed when the source changes)')
  .option('--json', 'Machine-readable JSON output')
  .action(async (opts: CommandOptions) => {
    await execute(opts, handlers => handlers.adopt(opts))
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
  .action(async (opts: CommandOptions) => {
    await execute(opts, handlers => handlers.qa(opts))
  })

program
  .command('review')
  .description('Send values with qa findings to the review model and write back verified corrections only')
  .option('--locales <locales>', 'Comma-separated target locales (default: all)')
  .option('--keys <pattern>', 'Key glob filter')
  .option('--checks <checks>', `Comma-separated checks to review (default: ${REVIEW_CHECKS.join(',')})`)
  .option('--baseline <file>', 'Skip findings in this qa baseline file')
  .option('--dry', 'Count the values and estimate the cost; send nothing, write nothing')
  .option('--max-cost <usd>', 'Stop before a request that would take the estimated run cost above this amount (USD)')
  .option('--recheck', 'Ignore the review memory and send values an earlier review accepted')
  .option('--min-severity <severity>', 'Lowest finding severity to send: info (default) or warning')
  .option('--json', 'Machine-readable JSON output')
  .option('--provider <name>', 'Translation adapter: ai or deepl')
  .option('--ai-provider <name>', `AI provider for this run: ${AI_PROVIDER_NAMES.join(', ')}`)
  .option('--ai-model <id>', 'AI model for this run')
  .option('--non-interactive', 'Never prompt (review never prompts; accepted for scripts that pass it to every command)')
  .option('--verbose', 'Verbose output')
  .option('--quiet', 'Minimal output')
  .option('--config <path>', 'Config file path override')
  .action(async (opts: CommandOptions) => {
    const { setLogLevel } = await import('@bosdev/lexaflow-library')
    setLogLevel(toLogLevel(opts))
    await execute(opts, handlers => handlers.review(opts))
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
  .option('--max-terms <n>', 'Most terms extracted from the source (default: 50)')
  .option('--wrap', 'Write { "<locale>": { ... } } also for a single locale (default: a flat term map for one locale)')
  .option('--max-cost <usd>', 'Stop before a request that would take the estimated cost above this amount (USD)')
  .option('--dry', 'Estimate only; send nothing, write nothing')
  .option('--config <path>', 'Config file path override')
  .option('--json', 'Machine-readable JSON output')
  .action(async (opts: CommandOptions) => {
    await execute(opts, handlers => handlers.glossarySuggest(opts))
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
  .option('--json', 'Machine-readable JSON output')
  .action(async (sources: string[], opts: CommandOptions) => {
    await execute(opts, handlers => handlers.merge({ ...opts, sources }))
  })

lock
  .command('merge-driver')
  .description('git merge driver for the lock file (registered by lock setup-git): merges entries of %O %A %B into %A')
  .argument('<base>', 'Common ancestor (%O)')
  .argument('<ours>', 'Current version, receives the result (%A)')
  .argument('<theirs>', 'Other branch (%B)')
  .action(async (base: string, ours: string, theirs: string) => {
    const { lockMergeDriverHandler } = await import('./commands/lock.js')
    await execute({}, () => lockMergeDriverHandler(base, ours, theirs, cwd), true)
  })

lock
  .command('setup-git')
  .description('Register the lock merge driver in .gitattributes and the local git config')
  .option('--config <path>', 'Config file path override')
  .option('--command <cmd>', 'Command that runs lexaflow in this repository (default: pnpm exec lexaflow)')
  .option('--json', 'Machine-readable JSON output')
  .action(async (opts: CommandOptions) => {
    await execute(opts, handlers => handlers.setupGit(opts), true)
  })

program
  .command('recover')
  .description('Finish or roll back a transaction an interrupted command left behind')
  .option('--config <path>', 'Config file path override')
  .option('--dry-run', 'Only show the interrupted transaction; change nothing')
  .option('--acknowledge-provider-cost', 'Allow new requests after checking possible charges from the interrupted run')
  .option('--json', 'Machine-readable JSON output')
  .action(async (opts: CommandOptions) => {
    await execute(opts, handlers => handlers.recover(opts))
  })

program
  .command('provider')
  .description('Choose the AI provider for this project or list detected providers')
  .option('--config <path>', 'Config file path override')
  .option('--list', 'Print detected providers and the current selection without prompting')
  .option('--json', 'Machine-readable JSON output (with --list)')
  .action(async (opts: CommandOptions) => {
    await execute(opts, handlers => handlers.provider(opts), true)
  })

program
  .command('init')
  .description('Initialize lexaflow config and example files')
  .option('--ci', 'CI mode (not supported for init)')
  .action(async (opts: CommandOptions) => {
    const { initHandler } = await import('./commands/init.js')
    await execute(opts, async () => initHandler({ ci: opts.ci === true }, cwd), true)
  })

program
  .command('import')
  .description('Import existing translation files')
  .requiredOption('--format <format>', 'Source format (vue-i18n, i18next, nuxt-i18n)')
  .requiredOption('--input <path>', 'Input file path')
  .requiredOption('--output <path>', 'Output file path')
  .option('--config <path>', 'Accepted for scripts that pass it to every command; import reads no project config')
  .option('--locale <locale>', 'Override locale detection')
  .option('--json', 'Machine-readable JSON output')
  .action(async (opts: CommandOptions) => {
    await execute(opts, handlers => handlers.import(opts))
  })

return { program, actionExit: () => actionCode }
}

export async function run(args = process.argv.slice(2)): Promise<void> {
  ignoreBrokenPipe(process.stdout)
  ignoreBrokenPipe(process.stderr)
  const reporter = createJsonReporter({ json: rawArgumentsRequestJson(args), verbose: rawArgumentsRequestVerbose(args), stdout: process.stdout, stderr: process.stderr, isTTY: process.stdout.isTTY })
  const pendingLogs = new Set<Promise<void>>()
  let logFailure: { error: unknown } | undefined
  const logReporter: ConsolaReporter = {
    log(log) {
      const pending = reporter.log(formatWithOptions({ colors: false }, ...log.args), log.level >= 3 ? 'stdout' : 'stderr')
      pendingLogs.add(pending)
      void pending.then(() => { pendingLogs.delete(pending) }, error => { pendingLogs.delete(pending); logFailure = { error } })
    },
  }
  for (const previous of consola.options.reporters.slice()) consola.removeReporter(previous)
  consola.addReporter(logReporter)
  const runtime = createProgram({ reporter })
  const code = await runReportedCommand(runtime.program, args, reporter, runtime.actionExit)
  await Promise.all(pendingLogs)
  if (logFailure) throw logFailure.error
  const watch = runtime.program.commands.find(command => command.name() === 'translate')?.opts().watch === true
  if (watch) process.exitCode = code
  else await exitAfterFlush(code)
}
