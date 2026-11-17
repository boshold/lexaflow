import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogle } from '@ai-sdk/google'
import { createMistral } from '@ai-sdk/mistral'
import { createOpenAI } from '@ai-sdk/openai'
import { loadDotenv } from 'c12'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type LanguageModel, type LanguageModelMiddleware, wrapLanguageModel } from 'ai'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { verifyItem } from '../../src/adapters/ai/verify.js'
import { runPipeline } from '../../src/core/engine.js'
import { buildSourceCatalog } from '../../src/core/source-catalog.js'
import { expectedForms } from '../../src/core/plurals.js'
import { detokenize, tokenize } from '../../src/core/tokenizer.js'
import type { AiConfig, LexaflowConfig } from '../../src/types/config.js'
import type { TranslationEntry } from '../../src/types/entry.js'
import { renderQualityReport, type QualityReportLocale } from './report.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const repoRoot = resolve(packageRoot, '../..')
const fixturePath = join(packageRoot, 'tests/live/fixture.json')
const outputDir = join(packageRoot, 'tests/live/output')
const dotenv = await loadDotenv({ cwd: repoRoot })

const ReviewPayloadSchema = z.object({
  targetLanguage: z.object({ code: z.string() }),
  items: z.array(z.object({
    source: z.string(),
    translation: z.string(),
    plural: z.enum(['zero', 'one', 'two', 'few', 'many', 'other']).optional(),
  })),
})

interface ModelCase {
  provider: 'google' | 'mistral' | 'anthropic' | 'openai'
  model: string
  tokenName: 'GOOGLE_AI_TOKEN' | 'MISTRAL_AI_TOKEN' | 'ANTHROPIC_API_KEY' | 'OPENAI_API_KEY'
}

const modelCases: ModelCase[] = [
  { provider: 'google', model: 'gemini-3.6-flash', tokenName: 'GOOGLE_AI_TOKEN' },
  { provider: 'google', model: 'gemini-3.7-flash', tokenName: 'GOOGLE_AI_TOKEN' },
  { provider: 'mistral', model: 'mistral-small-latest', tokenName: 'MISTRAL_AI_TOKEN' },
  { provider: 'anthropic', model: 'claude-haiku-5-5', tokenName: 'ANTHROPIC_API_KEY' },
  { provider: 'openai', model: 'gpt-6-luna', tokenName: 'OPENAI_API_KEY' },
]

const locales = ['de', 'pl', 'ja']
const interpolation = { prefix: '{{', suffix: '}}' }

function signature(source: string, plural?: string): string {
  return `${source}\u0000${plural ?? ''}`
}

function outputKey(entry: TranslationEntry): string {
  return [entry.baseKey, entry.contextVariant, entry.pluralForm].filter(Boolean).join('_')
}

function userText(prompt: Parameters<NonNullable<LanguageModelMiddleware['transformParams']>>[0]['params']['prompt']): string | undefined {
  for (const message of prompt) {
    if (message.role !== 'user') continue
    const text = message.content.find(part => part.type === 'text')
    if (text?.type === 'text') return text.text
  }
}

function reviewRecorder(initials: Map<string, Map<string, string>>): LanguageModelMiddleware {
  return {
    transformParams: async ({ params }) => {
      const text = userText(params.prompt)
      if (text !== undefined) {
        const parsed = ReviewPayloadSchema.safeParse(JSON.parse(text))
        if (parsed.success) {
          const localeInitials = initials.get(parsed.data.targetLanguage.code) ?? new Map<string, string>()
          for (const item of parsed.data.items) {
            localeInitials.set(signature(item.source, item.plural), item.translation)
          }
          initials.set(parsed.data.targetLanguage.code, localeInitials)
        }
      }
      return params
    },
  }
}

function models(provider: ModelCase['provider'], model: string, apiKey: string, initials: Map<string, Map<string, string>>): { model: LanguageModel; reviewModel: LanguageModel } {
  const factories = { google: createGoogle, mistral: createMistral, anthropic: createAnthropic, openai: createOpenAI }
  const base = factories[provider]({ apiKey })(model)
  return {
    model: base,
    reviewModel: wrapLanguageModel({ model: base, middleware: reviewRecorder(initials) }),
  }
}

function aiConfig(testCase: ModelCase, apiKey: string): AiConfig {
  return AiConfigSchema.parse({
    provider: testCase.provider,
    model: testCase.model,
    apiKey,
    review: true,
    batchSize: 40,
    glossary: {
      de: { Workspace: 'Arbeitsbereich', archive: 'Archiv' },
      pl: { Workspace: 'Obszar roboczy', archive: 'archiwum' },
      ja: { Workspace: 'ワークスペース', archive: 'アーカイブ' },
    },
    ...(testCase.provider === 'mistral' && { rateLimit: { rpm: 60, tpm: 20_000 } }),
  })
}

function config(dir: string, ai: AiConfig): LexaflowConfig {
  return {
    sourceLocale: 'en',
    targetLocales: locales,
    sourceFiles: ['fixture.json'],
    outputFormat: 'i18next',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    interpolation,
    contextSeparator: ' > ',
    output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false },
    watch: { debounce: 500 },
    translation: { concurrency: 1, retries: 3, failureMode: 'continue', fillPluralForms: true },
    validation: {
      keyCollisions: true,
      crossFileCollisions: true,
      requiredSuffixes: [],
      orphanedKeys: 'ignore',
      dollarCheck: true,
      consistentInterpolation: true,
    },
    adapter: 'ai',
    ai,
  }
}

async function localeReport(dir: string, locale: string, sourceEntries: TranslationEntry[], initials: Map<string, Map<string, string>>): Promise<QualityReportLocale> {
  const output = await readFile(join(dir, 'output', `${locale}.json`), 'utf8')
  const outputEntries = new I18nextEmitter().parse(output, locale)
  const translations = new Map(outputEntries.map(entry => [entry.key, entry.value]))
  const rows = expectedForms(sourceEntries, locale).map((entry) => {
    const key = outputKey(entry)
    const translation = translations.get(key) ?? ''
    const tokenizedSource = tokenize(entry.value, interpolation).tokenized
    const tokenizedTranslation = tokenize(translation, interpolation).tokenized
    const checked = verifyItem({
      source: tokenizedSource,
      translation: tokenizedTranslation,
      maxLength: entry.maxLength,
      interpolation,
    })
    const initial = initials.get(locale)?.get(signature(tokenizedSource, entry.pluralForm))
    const initialText = initial === undefined ? undefined : detokenize(initial, interpolation)
    const reviewChange = initialText === undefined
      ? 'not recorded'
      : initialText === translation ? 'unchanged' : `changed: ${initialText}`
    return {
      key,
      source: entry.value,
      translation,
      reviewChange,
      checkResult: checked.ok ? 'pass' : checked.failures.map(failure => failure.reason).join('; '),
    }
  })
  return { locale, rows }
}

describe('live translation quality', () => {
  for (const testCase of modelCases) {
    const apiKey = process.env[testCase.tokenName] ?? dotenv[testCase.tokenName]
    const title = apiKey
      ? `${testCase.provider}/${testCase.model}`
      : `${testCase.provider}/${testCase.model} skipped: ${testCase.tokenName} missing`
    const liveTest = apiKey ? it : it.skip

    liveTest(title, async () => {
      if (!apiKey) throw new Error(`${testCase.tokenName} missing`)
      const dir = await mkdtemp(join(tmpdir(), `lexaflow-live-${testCase.provider}-`))
      try {
        await copyFile(fixturePath, join(dir, 'fixture.json'))
        const initials = new Map<string, Map<string, string>>()
        const ai = aiConfig(testCase, apiKey)
        const lexaflowConfig = config(dir, ai)
        const adapter = new AiAdapter(ai, lexaflowConfig.translation, {
          ...models(testCase.provider, testCase.model, apiKey, initials),
          interpolation,
        })
        const result = await runPipeline({
          config: lexaflowConfig,
          adapter,
          sources: [{ file: 'fixture.json', namespace: 'fixture' }],
          cwd: dir,
        })

        expect(result.stopped, result.stopped?.message).toBeUndefined()
        expect(result.errors).toEqual([])
        expect(result.failed).toBe(0)
        expect(result.usage).toBeDefined()
        if (!result.usage) throw new Error('Live run returned no usage')

        const { entries } = buildSourceCatalog(JSON.parse(await readFile(join(dir, 'fixture.json'), 'utf8')), { file: join(dir, 'fixture.json'), namespace: 'fixture' })
        const reportLocales = await Promise.all(
          locales.map(locale => localeReport(dir, locale, entries, initials)),
        )
        const rows = reportLocales.flatMap(locale => locale.rows)
        await mkdir(outputDir, { recursive: true })
        const report = renderQualityReport({
          provider: testCase.provider,
          model: testCase.model,
          locales: reportLocales,
          usage: result.usage.total,
        })
        await writeFile(join(outputDir, `${testCase.provider}-${testCase.model}.md`), report)

        expect(rows.length).toBeGreaterThan(0)
        expect(rows.every(row => row.translation.trim().length > 0)).toBe(true)
        expect(rows.filter(row => row.checkResult !== 'pass')).toEqual([])
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }
})
