import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { repositoryRoot, runProcess } from '../../consumers/helpers/process.ts'
import { sourceContextHash, type LinguisticCorpus } from '../assessment/corpus.ts'
import { CandidateSchema, type Candidate } from '../assessment/schema.ts'
import { liveWorkspace, readTarget } from './product.ts'

export const liveArtifactRoot = join(repositoryRoot, 'tests/compat/artifacts/live')
const RuntimeSchema = z.object({ version: z.enum(['11.4.22', '11.4.23']), values: z.array(z.string()), warnings: z.array(z.string()) }).strict()
export function productSucceeded(input: unknown): boolean {
  const report = z.record(z.string(), z.unknown()).parse(input)
  return report.failed === 0 && report.pending === 0 && !(Array.isArray(report.diagnostics) && report.diagnostics.some(row => typeof row === 'object' && row !== null && 'severity' in row && row.severity === 'error'))
}
const SafeUsageSchema = z.object({ requests: z.number().int().nonnegative(), inputTokens: z.number().nonnegative().nullable(), outputTokens: z.number().nonnegative().nullable(), costUsd: z.number().nonnegative().nullable(), paidEquivalentUsd: z.number().nonnegative().nullable(), model: z.string(), billing: z.enum(['free', 'paid', 'subscription']).optional() })
const PublicFailureCodeSchema = z.enum(['AI_SDK_MISSING', 'AI_CLI_MISSING', 'AI_NOT_LOGGED_IN', 'AI_PROVIDER_ERROR', 'AI_RESPONSE_INVALID', 'SOURCE_INVALID', 'SOURCE_COLLISION', 'OUTPUT_INVALID', 'CONFIG_INVALID', 'REQUEST_CANCELLED', 'DEADLINE_EXCEEDED', 'CLEANUP_TIMEOUT', 'INTERNAL_ERROR', 'MEANING_UNRESOLVED', 'PROVIDER_COST_UNKNOWN', 'LIVE_NATIVE_CELL_MISMATCH'])
export function safeProductReport(input: unknown): unknown {
  const report = z.record(z.string(), z.unknown()).parse(input)
  const output: Record<string, unknown> = {}
  for (const key of ['translated', 'failed', 'pending', 'protected', 'cancelled']) {
    const value = report[key]
    if (typeof value === 'number' || typeof value === 'boolean') output[key] = value
  }
  if (Array.isArray(report.failed)) output.failedCount = report.failed.length
  if (Array.isArray(report.partial)) output.partialCount = report.partial.length
  if (Array.isArray(report.completed)) output.completedCount = report.completed.length
  const usage = z.object({ total: SafeUsageSchema, perLocale: z.record(z.string(), SafeUsageSchema) }).safeParse(report.usage)
  if (usage.success) output.usage = usage.data
  const failures = [report.errors, report.diagnostics, report.failed].flatMap(value => Array.isArray(value) ? value.slice(0, 32) : [])
  const codes = new Set<string>()
  const statuses = new Set<number>()
  for (const failure of failures) {
    const row = z.record(z.string(), z.unknown()).safeParse(failure)
    const value = row.success ? row.data.code ?? row.data.error : failure
    const code = PublicFailureCodeSchema.safeParse(typeof value === 'string' ? value.split(':', 1)[0] : value)
    if (code.success) codes.add(code.data)
    const status = z.number().int().min(100).max(599).safeParse(row.success ? row.data.status : undefined)
    if (status.success) statuses.add(status.data)
  }
  if (Array.isArray(report.errors)) output.errorCount = report.errors.length
  if (codes.size !== 0) output.failureCodes = [...codes].sort()
  if (statuses.size !== 0) output.failureStatuses = [...statuses].sort((a, b) => a - b)
  const aborted = z.object({ reason: z.enum(['quota', 'budget']) }).safeParse(report.aborted)
  if (aborted.success) output.aborted = aborted.data
  return output
}
export async function releaseDispatch(generate: () => Promise<unknown>) {
  try {
    const report = await generate()
    return { succeeded: productSucceeded(report), result: safeProductReport(report), interrupted: false }
  } catch (error) {
    const failure = z.object({ code: z.string().optional(), status: z.number().optional() }).safeParse(error)
    const publicFailure = failure.success ? failure.data : {}
    return { succeeded: false, result: safeProductReport({ failed: 1, errors: [publicFailure] }), interrupted: true }
  }
}
export function sameTreeShape(source: unknown, target: unknown): boolean {
  if (typeof source === 'string') return typeof target === 'string' && target.trim().length > 0
  if (Array.isArray(source)) return Array.isArray(target) && source.length === target.length && source.every((value, index) => sameTreeShape(value, target[index]))
  if (source === null || typeof source !== 'object' || target === null || typeof target !== 'object' || Array.isArray(target)) return false
  const expected = Object.keys(source).sort()
  const actual = Object.keys(target).sort()
  const sourceRecord = z.record(z.string(), z.unknown()).parse(source)
  const targetRecord = z.record(z.string(), z.unknown()).parse(target)
  return JSON.stringify(expected) === JSON.stringify(actual) && expected.every(key => sameTreeShape(sourceRecord[key], targetRecord[key]))
}
export async function runtimeCheck(directory: string, locale: string, group: LinguisticCorpus['groups'][number], messages: unknown, workspace = liveWorkspace, pipePlurals: 'source' | 'cldr' = 'source'): Promise<{ pass: boolean; profiles: unknown[] }> {
  const checkFew = pipePlurals === 'cldr' && locale === 'pl' && group.fixtureId === 'L13-available-sheets'
  const cases = checkFew ? [...group.runtimeCases, ...[2, 22].map(count => ({ api: 't', key: 'message', arguments: { count }, count }))] : group.runtimeCases
  const profiles: unknown[] = []
  for (const [version, manifest] of [['11.4.23', join(repositoryRoot, 'packages/lexaflow-library/package.json')], ['11.4.22', join(repositoryRoot, 'tests/consumers/.work/nuxt/package.json')]]) {
    const path = join(directory, `${group.fixtureId}-${locale}-${version}.runtime.json`)
    await writeFile(path, JSON.stringify({ manifest, libraryManifest: join(workspace, 'package.json'), locale, messages, cases, pipePlurals }))
    const result = await runProcess(process.execPath, [join(repositoryRoot, 'tests/compat/live/runtime.mjs'), path], { cwd: directory, env: { PATH: process.env.PATH, HOME: directory, NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')}` } })
    if (result.code !== 0) { profiles.push({ version, passed: false }); return { pass: false, profiles } }
    const observed = RuntimeSchema.parse(JSON.parse(result.stdout))
    const fewPass = !checkFew || observed.values.slice(-2).every((value, index) =>
      value.includes(String([2, 22][index])) && !/(?:^|\s)(?:2|22)\s+arkuszy\b/iu.test(value))
    const pass = fewPass && observed.version === version && observed.values.length === cases.length && observed.values.every(value => value.trim().length > 0) && observed.warnings.length === 0
    profiles.push({ ...observed, passed: pass })
    if (!pass) return { pass: false, profiles }
  }
  return { pass: true, profiles }
}
export async function collectCandidates(context: { directory: string; tool: 'lexaflow'; provider: string; model: string; corpus: LinguisticCorpus }, version: string, reason: string | null, workspace = liveWorkspace, pipePlurals: 'source' | 'cldr' = 'source', targetLocale?: LinguisticCorpus['targetLocales'][number]): Promise<{ candidates: Candidate[]; runtime: unknown[] }> {
  const candidates: Candidate[] = []
  const runtime: unknown[] = []
  for (const locale of targetLocale ? [targetLocale] : context.corpus.targetLocales) {
    const catalog = await readTarget(context.directory, locale)
    for (const group of context.corpus.groups) {
      const value = catalog?.[group.fixtureId]
      const structuralPass = sameTreeShape(group.source, value)
      const rendering = structuralPass ? await runtimeCheck(context.directory, locale, group, value, workspace, pipePlurals) : { pass: false, profiles: [] }
      runtime.push({ fixtureId: group.fixtureId, locale, profiles: rendering.profiles })
      candidates.push(CandidateSchema.parse({ fixtureId: group.fixtureId, tool: context.tool, version, locale, generator: { provider: context.provider, model: context.model }, reviewer: pipePlurals === 'cldr' ? { provider: context.provider, model: context.model } : null, sourceContextHash: sourceContextHash(group), candidate: JSON.stringify(value ?? null), support: 'supported', reason: !structuralPass || !rendering.pass ? reason ?? 'Missing or invalid generated/runtime output' : null, structuralPass, runtimePass: rendering.pass }))
    }
  }
  return { candidates, runtime }
}
