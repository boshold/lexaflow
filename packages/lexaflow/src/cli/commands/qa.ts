import { createEngine, createLogger, loadLexaflowConfig, QA_CHECKS } from '@bosdev/lexaflow-library'
import type { QaFinding } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'
import { isUserError } from '../user-error.js'

const logger = createLogger('cli')

export interface QaCliOptions extends GlobalOptions {
  locales?: string
  keys?: string
  json?: boolean
}

function location(finding: QaFinding): string {
  const variant = [finding.pluralForm, finding.contextVariant].filter(Boolean).join(', ')
  const key = finding.namespace ? `${finding.namespace}::${finding.key}` : finding.key
  return `[${finding.locale}] ${key}${variant ? ` (${variant})` : ''}`
}

export async function qaHandler(opts: QaCliOptions): Promise<number> {
  try {
    const config = await loadLexaflowConfig({ configFile: opts.config, requireAiProvider: false })
    const locales = opts.locales?.split(',').map(locale => locale.trim()).filter(Boolean)
    const result = await createEngine(config).qa({
      ...(locales && locales.length > 0 ? { locales } : {}),
      ...(opts.keys ? { keys: opts.keys } : {}),
    })

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return result.errors > 0 ? 1 : 0
    }

    for (const check of QA_CHECKS) {
      const findings = result.findings.filter(finding => finding.check === check)
      if (findings.length === 0) continue
      logger.log(`${check} (${findings[0]!.severity}, ${findings.length})`)
      for (const finding of findings) {
        logger.log(`  ${location(finding)}: ${finding.message}`)
        logger.log(`    source: ${finding.source}`)
        logger.log(`    target: ${finding.target}`)
      }
    }
    const checked = Object.values(result.checked).reduce((total, count) => total + count, 0)
    const missing = Object.values(result.missing).reduce((total, count) => total + count, 0)
    logger.log(`QA: ${checked} value(s) checked, ${missing} without output, ${result.errors} error(s), ${result.warnings} warning(s)`)
    return result.errors > 0 ? 1 : 0
  }
  catch (error) {
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    logger.error('QA failed:', error)
    return 3
  }
}
