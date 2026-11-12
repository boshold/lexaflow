import { createLogger, loadAiProviderStatus } from '@bosdev/lexaflow-library'
import type { ProviderDetection, ProviderSelection } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'
import { EXIT_CANCELLED, pickAiProvider } from '../provider-picker.js'

const logger = createLogger('cli')

export interface ProviderCliOptions extends Pick<GlobalOptions, 'config'> {
  list?: boolean
  json?: boolean
}

function isInteractive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true
}

export function renderProviderTable(detections: ProviderDetection[], selection: ProviderSelection | null): string[] {
  const rows = [
    ['Provider', 'Kind', 'State', 'Hint'],
    ...detections.map(detection => [detection.provider, detection.kind, detection.state, detection.hint ?? '']),
  ]
  const widths = [0, 1, 2].map(column => Math.max(...rows.map(row => row[column]!.length)))
  const lines = rows.map(row => row
    .map((cell, column) => (column < widths.length ? cell.padEnd(widths[column]!) : cell))
    .join('  ')
    .trimEnd())
  lines.push('', selection ? `Current: ${selection.provider} (${selection.source})` : 'Current: none')
  return lines
}

export async function providerHandler(opts: ProviderCliOptions): Promise<number> {
  const list = opts.list === true || opts.json === true
  if (!list && !isInteractive()) {
    logger.error('AI_PICKER_NOT_TTY: the provider picker needs a terminal. Use "lexaflow provider --list" to see detections.')
    return 2
  }

  try {
    const status = await loadAiProviderStatus({ configFile: opts.config })
    const { detections, selectionError } = status

    if (list) {
      if (opts.json) {
        const output = {
          detections,
          selection: status.selection,
          ...(selectionError === undefined ? {} : { error: selectionError }),
        }
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
      } else {
        for (const line of renderProviderTable(detections, status.selection)) logger.log(line)
        if (selectionError !== undefined) logger.error(selectionError)
      }
      return selectionError === undefined ? 0 : 2
    }

    if (selectionError !== undefined) logger.warn(selectionError)

    const picked = await pickAiProvider(detections, {
      cwd: status.configDir,
      ...(status.selection ? { current: status.selection.provider } : {}),
    })
    if (picked === undefined) return EXIT_CANCELLED
    if (status.selection?.source === 'env' && status.selection.provider !== picked) {
      logger.warn(`LEXAFLOW_AI_PROVIDER=${status.selection.provider} still overrides this choice in the current shell.`)
    }
    return 0
  } catch (error) {
    if (error instanceof Error && error.name === 'ConfigError') {
      logger.error(error.message)
      return 2
    }
    logger.error('Provider command failed:', error)
    return 3
  }
}
