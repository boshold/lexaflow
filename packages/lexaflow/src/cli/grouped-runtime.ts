import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createLoadedEngine, importRuntimeCatalog, inspectGroupedRecovery, inspectGroupedProviderCost, loadAiProviderStatus, recoverGroupedTransaction, loadLexaflowConfigWithSources, parseQaBaseline, serializeQaBaseline } from '@bosdev/lexaflow-library'
import type { AiProvider, GroupExecutionControl, LexaflowConfig } from '@bosdev/lexaflow-library'
import { writeFileAtomic } from './atomic-write.js'
import { commandError } from './errors.js'
import { EXIT_CODES, HANDLED_SIGNALS } from './exit-codes.js'
import type { HandledSignal } from './exit-codes.js'
import { createGroupedCommandHandlers } from './grouped-commands.js'
import type { GroupEngineFactoryRequest, GroupedCommandDependencies } from './grouped-commands.js'
import { createJsonReporter } from './json-reporter.js'
import type { JsonReporter } from './json-reporter.js'
import { setupLockMergeDriver } from './lock-merge-driver.js'
import { pickAiProvider } from './provider-picker.js'
import { ensureRunDataIgnored, ensureTransactionIgnored } from './transaction-ignore.js'

export interface SignalHandlingOptions {
  /** Ends the process at once on a second signal (default: process.exit) */
  hardExit?: (code: number) => void
  onSignal?: (signal: HandledSignal) => void
  /** The command never reads the abort signal: the first signal exits at once */
  immediate?: boolean
}

/**
 * SIGINT, SIGTERM and SIGHUP stop the command gracefully through its execution control: completed work is kept
 * and the command exits with 128 + the signal number. A second signal, or the first with `immediate`, exits at once.
 */
export async function withCliExecutionControl(work: (control: GroupExecutionControl) => Promise<number>, configured?: GroupExecutionControl, options: SignalHandlingOptions = {}): Promise<number> {
  const controller = new AbortController()
  const signal = configured?.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, configured.signal])
  let received: HandledSignal | undefined
  const listeners = HANDLED_SIGNALS.map(name => {
    const listener = () => {
      if (received !== undefined || options.immediate === true) {
        (options.hardExit ?? process.exit)(EXIT_CODES[name])
        return
      }
      received = name
      options.onSignal?.(name)
      controller.abort()
    }
    process.on(name, listener)
    return [name, listener] as const
  })
  try {
    const code = await work({ ...configured, signal })
    return received === undefined ? code : EXIT_CODES[received]
  } finally {
    for (const [name, listener] of listeners) process.removeListener(name, listener)
  }
}

function interactiveTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true
}

function configKeys(config: LexaflowConfig): Array<string | undefined> {
  return [config.deepl?.apiKey, config.ai?.apiKey, ...Object.values(config.ai?.providers ?? {}).map(settings => settings.apiKey)]
}

/** Picks the provider before any work when the command may need one and nothing selects it; the picker writes the local config. */
async function pickProviderUpfront(request: GroupEngineFactoryRequest, adapter: LexaflowConfig['adapter']): Promise<AiProvider | undefined> {
  if (!request.requireAiProvider || request.nonInteractive || !interactiveTerminal() || adapter !== 'ai' || request.aiProvider !== undefined) return undefined
  const status = await loadAiProviderStatus({ cwd: request.cwd, configFile: request.config })
  if (status.selection !== null || status.selectionError !== undefined) return undefined
  const selected = await pickAiProvider(status.detections, { cwd: status.configDir })
  if (selected === undefined) throw commandError('CANCELLED', 'Provider selection cancelled.', EXIT_CODES.SIGINT)
  return selected
}

export function createRuntimeHandlers(options: { reporter?: JsonReporter; json?: boolean; cwd?: string; dependencies?: Partial<GroupedCommandDependencies>; executionControl?: GroupExecutionControl } = {}) {
  const cwd = resolve(options.cwd ?? process.cwd())
  const reporter = options.reporter ?? createJsonReporter({ json: options.json === true, stdout: process.stdout, stderr: process.stderr, isTTY: process.stdout.isTTY })
  return createGroupedCommandHandlers({
    cwd,
    reporter,
    async engineFactory(request) {
      const load = (aiProvider: AiProvider | undefined) => loadLexaflowConfigWithSources({
        cwd: request.cwd, configFile: request.config,
        overrides: request.provider === undefined ? undefined : { adapter: request.provider },
        aiProvider, aiModel: request.aiModel, requireAiProvider: false,
      })
      let loaded = await load(request.aiProvider)
      const picked = await pickProviderUpfront(request, loaded.config.adapter)
      if (picked !== undefined) loaded = await load(picked)
      reporter.redact.add(configKeys(loaded.config))
      return { engine: createLoadedEngine(loaded), sourceLocale: loaded.config.sourceLocale, config: loaded.config, configWarnings: loaded.configWarnings }
    },
    importCatalog: importRuntimeCatalog,
    baseline: {
      async read(file) { return parseQaBaseline(await readFile(file, 'utf8')) },
      async write(file, findings) { await writeFileAtomic(file, serializeQaBaseline(findings)) },
    },
    writeFile: writeFileAtomic,
    providerStatus: request => loadAiProviderStatus(request),
    pickProvider: pickAiProvider,
    interactive: interactiveTerminal,
    recovery: { inspect: inspectGroupedRecovery, inspectCost: inspectGroupedProviderCost, recover: recoverGroupedTransaction },
    setupGit(root, lockFile, command) {
      const setup = setupLockMergeDriver(root, lockFile, command)
      if (setup) {
        ensureTransactionIgnored(root)
        ensureRunDataIgnored(root)
      }
      return setup
    },
    ...options.dependencies,
    executionControl: options.executionControl ?? options.dependencies?.executionControl,
  })
}
