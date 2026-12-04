import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { repositoryRoot } from '../consumers/helpers/process.ts'
import { BenchmarkFixtureSchema, RuntimeCaseSchema, ScenarioSchema, type BenchmarkFixture, type Scenario } from './schemas.ts'

export interface CorrectnessCase { fixture: BenchmarkFixture; scenario: Scenario; expectedOutput: unknown; expectedStatus: 'completed' | 'refused'; expectedCliStatus?: 'completed' | 'refused'; corpusFiles: string[] }
const root = join(repositoryRoot, 'tests/compat/fixtures')
const record = z.record(z.string(), z.unknown())
async function json(path: string): Promise<unknown> { return JSON.parse(await readFile(join(root, path), 'utf8')) }

export async function correctnessCorpus(): Promise<CorrectnessCase[]> {
  const runtime = record.parse(await json('runtime/vue.de.json'))
  const runtimeExpected = z.object({ cases: z.array(z.object({ key: z.string(), named: z.record(z.string(), z.string()).optional(), list: z.array(z.string()).optional(), count: z.number().optional(), expected: z.string() })) }).parse(await json('runtime/expected.json'))
  const runtimeCases = runtimeExpected.cases.map(item => RuntimeCaseSchema.parse({ api: 't', key: item.key, arguments: item.named ?? Object.fromEntries((item.list ?? []).map((value, index) => [String(index), value])), ...(item.count === undefined ? {} : { count: item.count }), expected: item.expected }))
  const arrays = z.object({ initial: record }).parse(await json('scenarios/arrays.json')).initial
  const catalog = record.parse(await json('catalog/expected-source-v2.de.json'))
  const genders = record.parse(catalog['workshop.members.message'])
  const selection = z.object({ initialOutputs: z.object({ en: z.object({ panel: record }) }) }).parse(await json('scenarios/selection.json'))
  const present = selection.initialOutputs.en.panel
  const sourcePanel = Object.fromEntries(Object.keys(present).filter(key => key !== 'unknown').map(key => [key, `Quelltext ${key}`]))
  sourcePanel.missing = 'Fehlender Text'
  const invalid = z.object({ cases: z.array(z.object({ id: z.string(), source: record })) }).parse(await json('scenarios/invalid-source.json')).cases.find(item => item.id === 'null-leaf')
  if (invalid === undefined) throw new Error('Missing shared invalid-source case')
  const formatSource = record.parse(await json('formats/equivalent.de.json'))
  const formatEntries = z.array(z.object({ key: z.string(), value: z.string() })).parse(await json('formats/expected.entries.json'))
  const pluralCase = z.object({ cases: z.array(z.object({ id: z.string(), source: z.string().optional() })) }).parse(await json('scenarios/plurals.json')).cases.find(item => item.id === 'leading-zero')
  if (pluralCase?.source === undefined) throw new Error('Missing shared leading-zero case')
  const plural = pluralCase.source.split('|').map(form => form.trim()).join(' | ')
  const raw = z.object({ cases: z.array(z.object({ id: z.string(), source: record })) }).parse(await json('scenarios/runtime-policy.json')).cases.find(item => item.id === 'invalid-raw')
  if (raw === undefined) throw new Error('Missing shared raw syntax case')
  const make = (id: string, category: BenchmarkFixture['category'], source: Record<string, unknown>, expectedOutput: unknown, options: { runtime?: unknown[]; initial?: Record<string, unknown>; mode?: Scenario['mode']; fault?: Scenario['fault']; status?: CorrectnessCase['expectedStatus']; cliStatus?: CorrectnessCase['expectedStatus']; files: string[]; unsupported?: boolean }) => ({
    fixture: BenchmarkFixtureSchema.parse({ fixtureId: id, category, sourceLocale: 'de', targetLocale: 'en', expectedRuntimeCases: options.runtime ?? [], compatibility: options.unsupported ? 'unsupported' : 'adapter', liveCallsAllowed: false }),
    scenario: ScenarioSchema.parse({ source, initialTarget: options.initial ?? null, mode: options.mode ?? 'incremental', fault: options.fault ?? 'none', humanEdits: 'preserve' }),
    expectedOutput, expectedStatus: options.status ?? 'completed', expectedCliStatus: options.cliStatus, corpusFiles: options.files,
  })
  return [
    make('C03-vue-syntax', 'syntax', runtime, runtime, { runtime: runtimeCases, files: ['runtime/vue.de.json', 'runtime/expected.json'] }),
    make('C02-metadata-json-projection', 'metadata', formatSource, Object.fromEntries(formatEntries.map(entry => [entry.key, entry.value])), { files: ['formats/equivalent.de.json', 'formats/expected.entries.json'] }),
    make('C04-leading-zero', 'plural', { message: plural }, { message: plural }, { runtime: [0, 1, 5].map(count => ({ api: 't', key: 'message', arguments: { count }, count, expected: count === 0 ? 'none' : count === 1 ? 'one' : '5 many' })), files: ['scenarios/plurals.json'] }),
    make('C07-dense-arrays', 'layout', arrays, arrays, { runtime: [
      { api: 'tm-rt', key: 'steps', resourcePath: [1, 'title'], arguments: {}, expected: 'Fold' },
      { api: 'tm-rt', key: 'steps', resourcePath: [1, 'tips', 0], arguments: {}, expected: 'Press' },
      { api: 'tm-rt', key: 'numericKeys', resourcePath: ['0'], arguments: {}, expected: 'Zero' },
    ], files: ['scenarios/arrays.json'] }),
    make('C01-gender-plural-runtime', 'plural', { members: genders }, { members: genders }, { runtime: Object.entries(genders).flatMap(([gender, value]) => {
      const forms = z.string().parse(value).split(' | ')
      return [1, 5].map(count => ({ api: 't', key: `members.${gender}`, arguments: { count }, count, expected: (forms[count === 1 ? 0 : 1] ?? '').replace('{count}', String(count)) }))
    }), files: ['catalog/expected-source-v2.de.json'] }),
    make('C06-missing-preservation', 'workflow', { panel: sourcePanel }, { panel: { ...present, missing: sourcePanel.missing } }, { initial: { panel: present }, mode: 'missing', status: 'refused', files: ['scenarios/selection.json'] }),
    make('C13-incremental-human-preservation', 'workflow', { panel: { human: 'Menschlicher Text', missing: 'Fehlender Text' } }, { panel: { human: 'My paper tray', missing: 'Fehlender Text' } }, { initial: { panel: { human: 'My paper tray' } }, cliStatus: 'refused', files: ['scenarios/hand-written-locales.json', 'scenarios/selection.json'] }),
    make('C05-null-refusal', 'failure', invalid.source, {}, { initial: {}, status: 'refused', files: ['scenarios/invalid-source.json'] }),
    ...(['refusal', 'invalid-response', 'abort'] as const).map(fault => make(`C09-${fault}`, 'provider', { label: 'Papierfach' }, {}, { initial: {}, fault, status: 'refused', files: ['scenarios/provider-failures.json', 'runtime/vue.de.json'] })),
    make('C08-tool-specific-recovery', 'failure', {}, null, { unsupported: true, files: ['scenarios/recovery.json'] }),
    make('C10-tool-specific-review-policy', 'workflow', {}, null, { unsupported: true, files: ['scenarios/policy.json'] }),
    make('C11-raw-syntax-refusal', 'runtime', raw.source, {}, { initial: {}, status: 'refused', files: ['scenarios/runtime-policy.json'] }),
    make('C12-historical-internals', 'failure', {}, null, { unsupported: true, files: ['scenarios/baseline-observations.json'] }),
  ]
}
