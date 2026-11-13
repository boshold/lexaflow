import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, basename, extname } from 'node:path'
import { createLogger, resolveEmitter, serializeSourceFile } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'

const logger = createLogger('cli')

export interface ImportCliOptions extends GlobalOptions {
  format: string
  input: string
  output: string
  locale?: string
}

export async function importHandler(opts: ImportCliOptions): Promise<number> {
  try {
    if (!opts.format || !opts.input || !opts.output) {
      logger.error('Required: --format, --input, --output')
      return 2
    }

    const emitter = resolveEmitter(opts.format)
    const inputPath = resolve(opts.input)
    const outputPath = resolve(opts.output)

    const content = readFileSync(inputPath, 'utf-8')
    const locale = opts.locale ?? basename(inputPath, extname(inputPath))
    const entries = emitter.parse(content, locale)

    if (entries.length === 0) {
      logger.warn('No entries found in input file')
      return 0
    }

    const sourceData: Record<string, string> = {}
    for (const entry of entries) {
      sourceData[entry.key] = entry.value
    }

    writeFileSync(outputPath, serializeSourceFile(outputPath, sourceData))
    logger.info(`Imported ${entries.length} keys from ${opts.format} format`)

    return 0
  } catch (error) {
    if (error instanceof Error && error.message.includes('Unknown output format')) {
      logger.error(error.message)
      return 2
    }
    logger.error('Import failed:', error)
    return 3
  }
}
