import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

const packageDir = process.argv[2]
if (!packageDir) throw new Error('Pass the package directory')
const reportDir = join(packageDir, 'reports/mutation')
const Status = z.enum(['Killed', 'Survived', 'Timeout', 'NoCoverage', 'Ignored', 'CompileError', 'RuntimeError', 'Pending'])
const Mutations = z.object({ files: z.record(z.string(), z.object({ mutants: z.array(z.object({ status: Status })) })) })
const report = Mutations.parse(JSON.parse(await readFile(join(reportDir, 'mutation.json'), 'utf8')))
const coverage = await readFile(join(packageDir, 'coverage/lcov.info'), 'utf8')
const executableLines = new Map<string, number>()
for (const record of coverage.split('end_of_record')) {
  const path = /^SF:(.+)$/m.exec(record)?.[1]?.trim()
  if (path === undefined) continue
  const count = /^LF:(\d+)$/m.exec(record)?.[1]
  if (count === undefined || executableLines.has(path)) throw new Error(`Invalid line coverage for ${path}`)
  executableLines.set(path, Number(count))
}
const counts = () => ({ Killed: 0, Survived: 0, Timeout: 0, NoCoverage: 0, Ignored: 0, CompileError: 0, RuntimeError: 0, Pending: 0 })
const totals = counts()
let selected = 0
const rows = Object.entries(report.files).sort(([a], [b]) => a.localeCompare(b)).map(([file, { mutants }]) => {
  const lines = executableLines.get(file)
  if (lines === undefined) throw new Error(`No line coverage for mutation target ${file}`)
  selected += lines
  const row = counts()
  for (const { status } of mutants) {
    row[status]++
    totals[status]++
  }
  return { file, lines, ...row }
})
const total = [...executableLines.values()].reduce((sum, lines) => sum + lines, 0)
if (total === 0 || rows.length === 0) throw new Error('Empty coverage or mutation report')
const scopePercent = Number((100 * selected / total).toFixed(2))
const eligible = totals.Killed + totals.Survived + totals.NoCoverage + totals.Timeout
const percent = (count: number) => eligible === 0 ? null : Number((100 * count / eligible).toFixed(2))
const summary = { selected, total, scopePercent, eligible, killedPercent: percent(totals.Killed),
  detectedPercent: percent(totals.Killed + totals.Timeout), totals, files: rows }
await writeFile(join(reportDir, 'scope.json'), JSON.stringify(summary, null, 2) + '\n')
const statuses = Status.options
const table = [
  `## ${packageDir} mutation results`, '',
  `Files selected for mutation contain ${selected}/${total} executable lines (${scopePercent}%).`,
  `Tests killed ${totals.Killed}/${eligible} eligible mutants. ${totals.Timeout} timed out.`, '',
  ['File', 'Executable lines', ...statuses].join(' | '), ['---', '---', ...statuses.map(() => '---')].join(' | '),
  ...rows.map(row => [row.file, row.lines, ...statuses.map(status => row[status])].join(' | ')), '',
].join('\n')
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, table)
else process.stdout.write(table)
if (totals.CompileError + totals.RuntimeError + totals.Pending > 0) process.exitCode = 1
