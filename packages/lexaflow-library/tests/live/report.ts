import type { AdapterUsage } from '../../src/types/adapter.js'

export interface QualityReportRow {
  key: string
  source: string
  translation: string
  reviewChange: string
  checkResult: string
}

export interface QualityReportLocale {
  locale: string
  rows: QualityReportRow[]
}

export interface QualityReport {
  provider: string
  model: string
  locales: QualityReportLocale[]
  usage: AdapterUsage
}

function cell(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replaceAll('\n', '<br>')
}

function money(value: number | null): string {
  return value === null ? 'unknown' : `$${value.toFixed(6)}`
}

export function renderQualityReport(report: QualityReport): string {
  const rows = report.locales.flatMap(locale => locale.rows)
  const changed = rows.filter(row => row.reviewChange.startsWith('changed:')).length
  const failures = rows.filter(row => row.checkResult !== 'pass').length
  const rate = rows.length === 0 ? 0 : changed / rows.length
  const lines = [
    `# Live quality report: ${report.provider}/${report.model}`,
    '',
    '## Summary',
    '',
    `- Items: ${rows.length}`,
    `- Review changes: ${changed} (${(rate * 100).toFixed(1)}%)${rate > 0.2 ? ' - weak first pass warning' : ''}`,
    `- Verification failures remaining: ${failures}`,
    `- Usage: ${report.usage.requests} requests, ${report.usage.inputTokens} input tokens, ${report.usage.outputTokens} output tokens`,
    `- Cost: ${money(report.usage.costUsd)} billed, ${money(report.usage.paidEquivalentUsd)} at list price`,
    '',
  ]

  for (const locale of report.locales) {
    lines.push(
      `## ${locale.locale}`,
      '',
      '| Key | Source | Translation | Review change | Check result |',
      '| --- | --- | --- | --- | --- |',
      ...locale.rows.map(row => `| ${cell(row.key)} | ${cell(row.source)} | ${cell(row.translation)} | ${cell(row.reviewChange)} | ${cell(row.checkResult)} |`),
      '',
    )
  }

  return `${lines.join('\n')}\n`
}
