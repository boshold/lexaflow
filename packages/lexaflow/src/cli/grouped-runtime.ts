import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createLoadedEngine, importRuntimeCatalog, loadLexaflowConfigWithSources, parseQaBaseline, serializeQaBaseline } from '@bosdev/lexaflow-library'
import type { GroupExecutionControl } from '@bosdev/lexaflow-library'
import { createGroupedCommandHandlers } from './grouped-commands.js'
import type { GroupedCommandDependencies } from './grouped-commands.js'
import { createJsonReporter } from './json-reporter.js'
import type { JsonReporter } from './json-reporter.js'
import { pickAiProvider } from './provider-picker.js'

export async function withCliExecutionControl(work: (control: GroupExecutionControl) => Promise<number>, configured?: GroupExecutionControl): Promise<number> {
  const controller = new AbortController()
  const signal = configured?.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, configured.signal])
  const cancel = () => controller.abort()
  process.on('SIGINT', cancel)
  try { return await work({ ...configured, signal }) }
  finally { process.removeListener('SIGINT', cancel) }
}

export function createRuntimeHandlers(options: { reporter?: JsonReporter; json?: boolean; cwd?: string; dependencies?: Partial<GroupedCommandDependencies>; executionControl?: GroupExecutionControl } = {}) {
  const cwd = resolve(options.cwd ?? process.cwd())
  return createGroupedCommandHandlers({
    cwd,
    reporter: options.reporter ?? createJsonReporter({ json: options.json === true, stdout: process.stdout, stderr: process.stderr, isTTY: process.stdout.isTTY }),
    async engineFactory(request) {
      if (request.config !== undefined && !existsSync(resolve(request.cwd, request.config))) {
        throw { name: 'GroupCommandError', code: 'CONFIG_INVALID', message: 'Configuration file does not exist.', exitCode: 2, file: resolve(request.cwd, request.config) }
      }
      const loaded = await loadLexaflowConfigWithSources({
        cwd: request.cwd, configFile: request.config,
        overrides: request.provider === undefined ? undefined : { adapter: request.provider },
        aiProvider: request.aiProvider, aiModel: request.aiModel, requireAiProvider: false,
        ...(!request.nonInteractive && process.stdin.isTTY === true && process.stdout.isTTY === true ? {
          async onUnresolvedAiProvider(detections, context) {
            const selected = await pickAiProvider(detections, { cwd: context.configDir })
            if (selected === undefined) throw { name: 'GroupCommandError', code: 'CANCELLED', message: 'Provider selection cancelled.', exitCode: 130 }
            return selected
          },
        } : {}),
      })
      return { engine: createLoadedEngine(loaded), sourceLocale: loaded.config.sourceLocale, config: loaded.config }
    },
    importCatalog: importRuntimeCatalog,
    baseline: {
      async read(file) { return parseQaBaseline(await readFile(file, 'utf8')) },
      async write(file, findings) { await writeFile(file, serializeQaBaseline(findings)) },
    },
    ...options.dependencies,
    executionControl: options.executionControl ?? options.dependencies?.executionControl,
  })
}
