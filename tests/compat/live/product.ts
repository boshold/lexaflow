import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { createEngine, AiAdapter, resolveProvider, AiConfig, TranslationConfig } from '../../consumers/.work/api/node_modules/@bosdev/lexaflow-library/dist/index.js'
import type { LanguageModelV4 } from '../../../packages/lexaflow-library/node_modules/@ai-sdk/provider/dist/index.js'
import { randomUUID } from 'node:crypto'
import { invokeWithBudget, reserveInvocation, settleInvocation } from '../budget/reservations.ts'
import { type BudgetStore } from '../budget/ledger.ts'
import { repositoryRoot } from '../../consumers/helpers/process.ts'
import { type LinguisticCorpus, type LinguisticCorpusGroup } from '../assessment/corpus.ts'

export const releaseGlossary = {
  en: { Mappe: 'folder', Blatt: 'sheet', Papierpilot: 'Papierpilot' },
  pl: {
    Mappe: 'folder',
    Blatt: 'arkusz',
    Papierpilot: 'Papierpilot',
    Bearbeiter: 'użytkownik edytujący folder',
    Bearbeiterin: 'użytkowniczka edytująca folder',
  },
  ja: { Mappe: 'フォルダー', Blatt: '用紙', Papierpilot: 'Papierpilot', Freigabe: '共有許可' },
}
export const releaseInstructions = {
  '*': [
    'Check action labels, negation and whether each boundary is inclusive or exclusive. Use context to resolve what an action targets. A search may find items or look within their contents. Use a description of a role when a job title would imply different work.',
    'Preserve who each count refers to. When a gendered variant counts a group marked for gender in the source, make that group explicit in the target wording. Add a natural qualifier if the target role noun is gender-neutral. Keep the neutral variant inclusive. For variants that differ only in grammatical agreement, use natural target wording.',
  ],
  ja: ['Use 承認する or 同意する when the user grants permission or opts in. Use 確認する when the user checks an existing state.'],
}
export const releaseReview = { review: true, reviewMeaning: true }
export const liveWorkspace = join(repositoryRoot, 'tests/compat/workspaces/live')
const LexaflowModuleSchema = z.object({ createEngine: z.custom<typeof createEngine>(value => typeof value === 'function'), setLogLevel: z.custom<(level: number) => void>(value => typeof value === 'function'), AiAdapter: z.custom<typeof AiAdapter>(value => typeof value === 'function'), resolveProvider: z.custom<typeof resolveProvider>(value => typeof value === 'function') })
export const ProductReportSchema = z.object({ failed: z.number().optional(), pending: z.number().optional(), diagnostics: z.array(z.object({ severity: z.string() }).passthrough()).optional() }).passthrough()
const genderKeys = new Set(['female', 'male', 'neutral'])

function nativeVariants(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(nativeVariants)
  if (typeof value !== 'object' || value === null) return value
  const entries: [string, unknown][] = Object.entries(value)
  const isVariantGroup = entries.length === genderKeys.size && entries.every(([key, text]) => genderKeys.has(key) && typeof text === 'string')
  return Object.fromEntries(entries.map(([key, child]) => [isVariantGroup ? '$' + key : key, nativeVariants(child)]))
}

export function sourceCatalog(groups: LinguisticCorpusGroup[], metadata: boolean): Record<string, unknown> {
  return Object.fromEntries(groups.map(group => [
    group.fixtureId,
    metadata ? {
      $context: `${group.context}\n${Object.entries(group.glossary).map(([term, note]) => `${term}: ${note}`).join('\n')}`,
      ...Object.fromEntries(Object.entries(group.source).map(([key, value]) => [key, nativeVariants(value)])),
    } : group.source,
  ]))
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
  const cldr = pipePlurals === 'cldr'
  await writeFile(join(directory, 'source.json'), JSON.stringify(sourceCatalog(groups, cldr), null, 2))
  await writeFile(join(directory, 'guidance.json'), JSON.stringify(groups.map(group => ({ fixtureId: group.fixtureId, context: group.context, glossary: group.glossary })), null, 2))
  const guidance = groups.map(group => `${group.fixtureId}: ${group.context}\n${Object.entries(group.glossary).map(([term, note]) => `${term}: ${note}`).join('\n')}`).join('\n\n')
  const instructions = cldr
    ? releaseInstructions
    : [`Frozen ID-keyed guidance (apply only to each named source group):\n${guidance}`]
  const ai: AiConfig = { provider, model, ...(key === undefined ? {} : { apiKey: key }), tier: 'paid', promptCache: workspace === liveWorkspace, ...(cldr ? releaseReview : { review: false }), reviewModel: model, reviewReasoning: 'none', temperature: 0.2, formality: 'default', formalityPerLocale: {}, glossary: cldr ? releaseGlossary : {}, termNotes: {}, includeKeyContext: true, customInstructions: instructions, batchSize: 100, adaptiveBatch: false, reasoning: 'none', echoThreshold: 1 }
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
export async function readTarget(directory: string, locale: string): Promise<Record<string, unknown> | null> {
  try { return z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(directory, 'output', `${locale}.json`), 'utf8'))) }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null; throw error }
}
