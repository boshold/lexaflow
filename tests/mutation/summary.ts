import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { mutationShards, mutationThreshold } from '../../packages/lexaflow-library/mutation-scope.mjs'

const packageDir = process.argv[2]
if (!packageDir) throw new Error('Pass the package directory')
const reportDir = join(packageDir, 'reports/mutation')
const shardDir = process.argv[3]
const Status = z.enum(['Killed', 'Survived', 'Timeout', 'NoCoverage', 'Ignored', 'CompileError', 'RuntimeError', 'Pending'])
const Mutations = z.object({ files: z.record(z.string(), z.object({ mutants: z.array(z.object({ status: Status })) })) })

async function readMutations(dir: string) {
  return Mutations.parse(JSON.parse(await readFile(join(dir, 'mutation.json'), 'utf8'))).files
}

const files = new Map<string, z.infer<typeof Mutations>['files'][string]>()
if (shardDir) {
  for (const [shard, expected] of Object.entries(mutationShards)) {
    const entries = Object.entries(await readMutations(join(shardDir, `mutation-report-lexaflow-library-${shard}`)))
    if (entries.length !== expected.length) throw new Error(`Incomplete mutation report for ${shard}`)
    for (const [file, data] of entries) {
      if (!expected.includes(file) || files.has(file) || data.mutants.length === 0) throw new Error(`Invalid mutation report for ${shard}: ${file}`)
      files.set(file, data)
    }
  }
} else {
  for (const [file, data] of Object.entries(await readMutations(reportDir))) files.set(file, data)
}

const coveragePath = shardDir
  ? join(shardDir, 'mutation-report-lexaflow-library-checks', 'lcov.info')
  : join(packageDir, 'coverage/lcov.info')
const coverage = await readFile(coveragePath, 'utf8')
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
const rows = [...files].sort(([a], [b]) => a.localeCompare(b)).map(([file, { mutants }]) => {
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
const detected = totals.Killed + totals.Timeout
const percent = (count: number) => eligible === 0 ? null : Number((100 * count / eligible).toFixed(2))
const summary = { selected, total, scopePercent, eligible, killedPercent: percent(totals.Killed),
  detectedPercent: percent(detected), totals, files: rows }
await mkdir(reportDir, { recursive: true })
await writeFile(join(reportDir, 'scope.json'), JSON.stringify(summary, null, 2) + '\n')
const statuses = Status.options
const table = [
  `## ${packageDir} mutation results`, '',
  `Files selected for mutation contain ${selected}/${total} executable lines (${scopePercent}%).`,
  `Tests killed ${totals.Killed}/${eligible} eligible mutants. ${totals.Timeout} timed out.`, '',
  ...(shardDir ? [`Aggregate detection rate is ${percent(detected)}% (minimum ${mutationThreshold}%).`, ''] : []),
  ['File', 'Executable lines', ...statuses].join(' | '), ['---', '---', ...statuses.map(() => '---')].join(' | '),
  ...rows.map(row => [row.file, row.lines, ...statuses.map(status => row[status])].join(' | ')), '',
].join('\n')
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, table)
else process.stdout.write(table)
const incomplete = totals.CompileError + totals.RuntimeError + totals.Pending
if (incomplete > 0) {
  console.error(`${incomplete} mutants ended with an error or were left pending.`)
  process.exitCode = 1
}
if (shardDir && (eligible === 0 || 100 * detected < mutationThreshold * eligible)) {
  console.error(eligible === 0 ? 'No eligible library mutants.' : `Library mutation score ${percent(detected)}% is below ${mutationThreshold}%.`)
  process.exitCode = 1
}
