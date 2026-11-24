import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { createEngine, AiAdapter, resolveProvider, AiConfig, TranslationConfig } from '../../consumers/.work/api/node_modules/@bosdev/lexaflow-library/dist/index.js'
import type { translate, loadConfig, createDefaultRegistry, TranslateDeps } from '../workspaces/fixture/node_modules/@fixture/sdk/dist/index.js'
import type { LanguageModelV4 } from '../../../packages/lexaflow-library/node_modules/@ai-sdk/provider/dist/index.js'
import { randomUUID } from 'node:crypto'
import { invokeWithBudget, reserveInvocation, settleInvocation } from '../budget/reservations.ts'
import { type BudgetStore } from '../budget/ledger.ts'
import { repositoryRoot } from '../../consumers/helpers/process.ts'
import { type LinguisticCorpus, type LinguisticCorpusGroup } from '../assessment/corpus.ts'
import { contextAdapterRegistry, fixtureContextFormat } from './fixture-context.ts'

export const releaseGlossary = {
  en: { Mappe: 'folder', Blatt: 'sheet', Papierpilot: 'Papierpilot' },
  pl: { Mappe: 'folder', Blatt: 'arkusz', Papierpilot: 'Papierpilot' },
  ja: { Mappe: 'フォルダー', Blatt: '用紙', Papierpilot: 'Papierpilot' },
}
export const liveWorkspace = join(repositoryRoot, 'tests/compat/workspaces/live')
const fixtureRequire = createRequire(join(repositoryRoot, 'tests/compat/workspaces/fixture/package.json'))
const LexaflowModuleSchema = z.object({ createEngine: z.custom<typeof createEngine>(value => typeof value === 'function'), setLogLevel: z.custom<(level: number) => void>(value => typeof value === 'function'), AiAdapter: z.custom<typeof AiAdapter>(value => typeof value === 'function'), resolveProvider: z.custom<typeof resolveProvider>(value => typeof value === 'function') })
const fixtureModuleSchema = z.object({ translate: z.custom<typeof translate>(value => typeof value === 'function'), loadConfig: z.custom<typeof loadConfig>(value => typeof value === 'function'), createDefaultRegistry: z.custom<typeof createDefaultRegistry>(value => typeof value === 'function') })
export const ProductReportSchema = z.object({ failed: z.number().optional(), pending: z.number().optional(), diagnostics: z.array(z.object({ severity: z.string() }).passthrough()).optional() }).passthrough()
export function sourceCatalog(groups: LinguisticCorpusGroup[], metadata: boolean): Record<string, unknown> {
  return Object.fromEntries(groups.map(group => [group.fixtureId, metadata ? { $context: `${group.context}\n${Object.entries(group.glossary).map(([term, note]) => `${term}: ${note}`).join('\n')}`, ...group.source } : group.source]))
}
export function containsArray(value: unknown): boolean {
  return Array.isArray(value) || (typeof value === 'object' && value !== null && Object.values(value).some(containsArray))
}
export interface NativeBudget { store: BudgetStore; cellId: string; runId: string }
export function budgetClaudeModel(model: LanguageModelV4, nativeBudget: NativeBudget): LanguageModelV4 {
  return { specificationVersion: 'v4', provider: model.provider, modelId: model.modelId, supportedUrls: model.supportedUrls,
      async doGenerate(options) {
        const cell = await nativeBudget.store.readCell(nativeBudget.cellId)
        if (cell.tool !== 'lexaflow' || cell.provider !== 'claude-code' || cell.model !== model.modelId) throw new Error('LIVE_NATIVE_CELL_MISMATCH')
        const invocationId = `claude-${randomUUID()}`
        const plan = { invocationId, runId: nativeBudget.runId, cellId: nativeBudget.cellId, tool: 'lexaflow', purpose: 'generation', provider: 'claude-code', model: model.modelId, billing: 'subscription', liveCallsAllowed: true, sdkRetries: 0, outputBoundSupported: false, pricing: null } satisfies import('../live-policy.ts').InvocationPlan
        const secondTurnId = `${invocationId}-potential-turn-2`
        await reserveInvocation(nativeBudget.store, { ...plan, invocationId: secondTurnId })
        try { return await invokeWithBudget(nativeBudget.store, plan, async control => ({ value: await model.doGenerate({ ...options, abortSignal: options.abortSignal === undefined ? control.signal : AbortSignal.any([options.abortSignal, control.signal]) }), chargedUsd: 0, knownChargedUsd: 0 })) }
        finally { await settleInvocation(nativeBudget.store, secondTurnId, 0) }
      },
      async doStream() { throw new Error('LIVE_NATIVE_STREAM_UNSUPPORTED') },
    }
}
export async function runLexaflow(directory: string, corpus: LinguisticCorpus, provider: 'anthropic' | 'claude-code' | 'codex', model: string, key: string | undefined, signal: AbortSignal, deadlineAt: number, nativeBudget?: NativeBudget, probe = false, workspace = liveWorkspace, pipePlurals: 'source' | 'cldr' = 'source', targetLocale?: LinguisticCorpus['targetLocales'][number]): Promise<unknown> {
  const library = LexaflowModuleSchema.parse(await import(pathToFileURL(createRequire(join(workspace, 'package.json')).resolve('@bosdev/lexaflow-library')).href))
  library.setLogLevel(-999)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const groups = probe ? corpus.groups.slice(0, 1) : corpus.groups
  await writeFile(join(directory, 'source.json'), JSON.stringify(sourceCatalog(groups, false), null, 2))
  await writeFile(join(directory, 'guidance.json'), JSON.stringify(groups.map(group => ({ fixtureId: group.fixtureId, context: group.context, glossary: group.glossary })), null, 2))
  const guidance = groups.map(group => `${group.fixtureId}: ${group.context}\n${Object.entries(group.glossary).map(([term, note]) => `${term}: ${note}`).join('\n')}`).join('\n\n')
  const instructions = [`Frozen ID-keyed guidance (apply only to each named source group):\n${guidance}`]
  if (pipePlurals === 'cldr') instructions.push('Check action labels, negation and whether each boundary is inclusive or exclusive. Express grammatical gender naturally without adding gender labels to the visible text.')
  const ai: AiConfig = { provider, model, ...(key === undefined ? {} : { apiKey: key }), tier: 'paid', promptCache: workspace === liveWorkspace, review: pipePlurals === 'cldr', reviewModel: model, reviewReasoning: 'none', temperature: 0.2, formality: 'default', formalityPerLocale: {}, glossary: pipePlurals === 'cldr' ? releaseGlossary : {}, termNotes: {}, includeKeyContext: true, customInstructions: instructions, batchSize: 100, adaptiveBatch: false, reasoning: 'none', echoThreshold: 1 }
  const translation: TranslationConfig = { mode: 'missing', retries: pipePlurals === 'cldr' ? 2 : 0, concurrency: 1, humanEdits: 'preserve', failureMode: pipePlurals === 'cldr' ? 'continue' : 'abort' }
  let adapter: 'ai' | InstanceType<typeof AiAdapter> = 'ai'
  if (provider !== 'anthropic') {
    if (provider !== 'claude-code' || nativeBudget === undefined) throw new Error('LIVE_NATIVE_ADMISSION_DENIED')
    const resolved = library.resolveProvider(ai)
    const model = z.custom<LanguageModelV4>(value => typeof value === 'object' && value !== null && 'specificationVersion' in value && value.specificationVersion === 'v4' && 'doGenerate' in value && typeof value.doGenerate === 'function').parse(resolved.model)
    const guarded = budgetClaudeModel(model, nativeBudget)
    adapter = new library.AiAdapter(ai, translation, { ...resolved, model: guarded, reviewModel: guarded, interpolation: { prefix: '{', suffix: '}' }, protectVueI18nSyntax: true, pipePlurals: true })
  }
  const engine = library.createEngine({
    sourceLocale: corpus.sourceLocale, sourceFiles: ['source.json'], targetLocales: probe ? ['en'] : targetLocale ? [targetLocale] : [...corpus.targetLocales], outputDir: 'output', outputFormat: 'vue-i18n',
    adapter, output: { pipePlurals }, interpolation: { prefix: '{', suffix: '}' },
    ai, translation,
  }, { cwd: directory })
  return engine.translate({ mode: 'missing', signal, deadlineAt, shutdownTimeoutMs: 3000 })
}
export async function runfixture(directory: string, corpus: LinguisticCorpus, model: string, signal: AbortSignal, probe = false, dependencies?: Pick<TranslateDeps, 'createProvider'>): Promise<unknown> {
  const supported = (probe ? corpus.groups.slice(0, 1) : corpus.groups).filter(group => !containsArray(group.source))
  const sdk = fixtureModuleSchema.parse(await import(pathToFileURL(fixtureRequire.resolve('@fixture/sdk')).href))
  await mkdir(join(directory, 'locales'), { recursive: true, mode: 0o700 })
  await writeFile(join(directory, 'locales/de.json'), JSON.stringify(sourceCatalog(supported, false), null, 2))
  await writeFile(join(directory, 'guidance.json'), JSON.stringify(supported.map(group => ({ fixtureId: group.fixtureId, context: group.context, glossary: group.glossary })), null, 2))
  await writeFile(join(directory, 'adapter-mode.json'), JSON.stringify({ boundary: 'sdk-format-adapter', format: fixtureContextFormat, delegates: 'vue-i18n-json', guidance: 'entry-description-and-meaning', unsupportedFixtureIds: (probe ? corpus.groups.slice(0, 1) : corpus.groups).filter(group => containsArray(group.source)).map(group => group.fixtureId), nativeVueCliParity: false }, null, 2))
  const adapterRegistry = contextAdapterRegistry(sdk.createDefaultRegistry, supported, corpus.sourceLocale)
  const config = await sdk.loadConfig({ cwd: directory, configOverride: { sourceLocale: corpus.sourceLocale, targetLocales: probe ? ['en'] : [...corpus.targetLocales], format: fixtureContextFormat, files: { pattern: 'locales/{locale}.json' }, provider: { id: 'anthropic', options: { model, maxTokens: 8192, requestTimeoutMs: 120_000 } }, maxBatchSize: 100, humanEdits: 'protect' } })
  return sdk.translate({ config, cwd: directory, cache: false, signal }, { ...dependencies, adapterRegistry })
}
export async function readTarget(directory: string, tool: 'lexaflow' | 'fixture', locale: string): Promise<Record<string, unknown> | null> {
  try { return z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(directory, tool === 'lexaflow' ? 'output' : 'locales', `${locale}.json`), 'utf8'))) }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null; throw error }
}
