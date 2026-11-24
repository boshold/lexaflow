import { QaConfigSchema } from './qa-schema.js'
import { ReviewTermNotesSchema } from './term-notes-schema.js'
import { z } from 'zod'
import { isCustomAdapter } from '../utils/env.js'
import type { TranslationAdapter } from '../types/adapter.js'
import { AiConfigSchema, AiFileConfigSchema } from '../adapters/ai/schema.js'
import { DEFAULT_ADAPTER, DEFAULT_CONTEXT_SEPARATOR, DEFAULT_INTERPOLATION, DEFAULT_LOCK_FILE, DEFAULT_OUTPUT, DEFAULT_OUTPUT_DIR, DEFAULT_SOURCE_LOCALE, DEFAULT_TRANSLATION, DEFAULT_VALIDATION, DEFAULT_WATCH } from './defaults.js'

function pathPattern(allowed: string[]) {
  return z.string().min(1).superRefine((value, ctx) => {
    for (const match of value.matchAll(/\{([^{}]*)\}|[{}]/g)) {
      const name = match[1]
      if (name === undefined) {
        ctx.addIssue({ code: 'custom', message: 'unmatched brace in path pattern' })
      } else if (!allowed.includes(name)) {
        ctx.addIssue({ code: 'custom', message: `unknown placeholder {${name}}; allowed: ${allowed.map(item => `{${item}}`).join(', ')}` })
      }
    }
  })
}


export const DeepLConfigSchema = z.object({
  apiKey: z.string(),
  freeApi: z.boolean().default(false),
  modelType: z.enum(['quality_optimized', 'latency_optimized', 'prefer_quality_optimized']).default('quality_optimized'),
  formality: z.enum(['default', 'more', 'less', 'prefer_more', 'prefer_less']).default('prefer_more'),
  formalityPerLocale: z.record(z.string(), z.string()).default({}),
  splitSentences: z.enum(['0', '1', 'nonewlines']).default('0'),
  glossaryIds: z.record(z.string(), z.string()).default({}),
  customInstructions: z.array(z.string()).default([]),
  batchSize: z.number().int().min(1).max(50).default(50),
  includeKeyContext: z.boolean().default(true),
})

export const GroupTranslationModeSchema = z.enum(['incremental', 'missing'])
export const GroupHumanEditsSchema = z.enum(['preserve', 'replace'])

const BaseConfigSchema = z.object({
  sourceLocale: z.string().default(DEFAULT_SOURCE_LOCALE),
  targetLocales: z.array(z.string()).transform(locales => [...new Set(locales)]),
  /** Target locales written by people: only missing and source-changed values are translated, nothing is reviewed */
  handWrittenLocales: z.array(z.string()).default([]),
  sourceFiles: z.array(z.string()),
  source: z.object({
    /** Source path pattern with `{namespace}` and `{locale}`; names namespaces by folder instead of file basename */
    path: pathPattern(['namespace', 'locale']).optional(),
  }).optional(),
  outputFormat: z.enum(['vue-i18n', 'i18next', 'nuxt-i18n']),
  outputDir: z.string().default(DEFAULT_OUTPUT_DIR),
  lockFile: z.string().default(DEFAULT_LOCK_FILE),
  interpolation: z.object({
    prefix: z.string().default(DEFAULT_INTERPOLATION.prefix),
    suffix: z.string().default(DEFAULT_INTERPOLATION.suffix),
  }).prefault({}),
  contextSeparator: z.string().default(DEFAULT_CONTEXT_SEPARATOR),
  output: z.object({
    namespaceMode: z.enum(['merge', 'separate']).default(DEFAULT_OUTPUT.namespaceMode),
    /** Output path pattern with `{outputDir}`, `{namespace}`, `{locale}`; overrides the `namespaceMode` preset */
    path: pathPattern(['outputDir', 'namespace', 'locale']).refine(
      value => value.includes('{locale}'),
      'must contain {locale}',
    ).optional(),
    /** vue-i18n pipe plurals: `'source'` keeps the source form count, `'cldr'` uses the target locale's integer plural categories */
    pipePlurals: z.enum(['source', 'cldr']).optional(),
    /** With `pipePlurals: 'cldr'`: `'last'` (default) maps decimal-only categories to the last form, `'cldr'` gives them their own form */
    pluralDecimals: z.enum(['last', 'cldr']).optional(),
    /** Per-locale plural categories for `pipePlurals: 'cldr'`, replacing the derived ones */
    pluralForms: z.record(z.string(), z.array(z.enum(['zero', 'one', 'two', 'few', 'many', 'other'])).min(1)
      .refine(forms => new Set(forms).size === forms.length, 'plural categories must be unique')).optional(),
    /** With `pipePlurals: 'cldr'`: placeholder names that make a one-form source a count message. Default `['count', 'n']` */
    countVariables: z.array(z.string()).optional(),
    indent: z.number().int().min(0).default(DEFAULT_OUTPUT.indent),
    sortKeys: z.boolean().default(DEFAULT_OUTPUT.sortKeys),
    flatKeys: z.boolean().default(DEFAULT_OUTPUT.flatKeys),
  }).prefault({}),
  watch: z.object({
    debounce: z.number().min(100).default(DEFAULT_WATCH.debounce),
  }).prefault({}),
  translation: z.object({
    mode: GroupTranslationModeSchema.default(DEFAULT_TRANSLATION.mode),
    humanEdits: GroupHumanEditsSchema.default(DEFAULT_TRANSLATION.humanEdits),
    concurrency: z.number().int().min(1).max(10).default(DEFAULT_TRANSLATION.concurrency),
    retries: z.number().int().min(0).default(DEFAULT_TRANSLATION.retries),
    failureMode: z.enum(['continue', 'abort']).default(DEFAULT_TRANSLATION.failureMode),
    maxCost: z.number().positive().optional(),
    fillPluralForms: z.boolean().optional(),
  }).prefault({}),
  validation: z.object({
    linkFallbackLocales: z.record(z.string(), z.array(z.string()).transform(locales => [...new Set(locales)])).default({}),
    htmlMessages: z.enum(['reject', 'allow']).optional(),
    keyCollisions: z.boolean().default(DEFAULT_VALIDATION.keyCollisions),
    crossFileCollisions: z.boolean().default(DEFAULT_VALIDATION.crossFileCollisions),
    requiredSuffixes: z.array(z.string()).default([]),
    orphanedKeys: z.enum(['warn', 'error', 'ignore']).default(DEFAULT_VALIDATION.orphanedKeys),
    dollarCheck: z.boolean().default(DEFAULT_VALIDATION.dollarCheck),
    consistentInterpolation: z.boolean().default(DEFAULT_VALIDATION.consistentInterpolation),
  }).prefault({}),
  qa: QaConfigSchema,
  adapter: z.union([z.string(), z.custom<TranslationAdapter>(isCustomAdapter,
    'Expected a translation adapter with name, translateBatch, checkStatus and validateConfig')]).default(DEFAULT_ADAPTER),
  deepl: DeepLConfigSchema.partial({ apiKey: true }).optional(),
  ai: AiConfigSchema.extend({ provider: AiFileConfigSchema.shape.provider, providers: AiFileConfigSchema.shape.providers, tier: AiFileConfigSchema.shape.tier, termNotes: ReviewTermNotesSchema }).optional(),
}).superRefine((config, ctx) => {
  for (const [index, locale] of config.handWrittenLocales.entries()) {
    if (!config.targetLocales.includes(locale)) {
      ctx.addIssue({
        code: 'custom',
        path: ['handWrittenLocales', index],
        message: `"${locale}" is not in targetLocales`,
      })
    }
  }
})

export const LexaflowConfigSchema = BaseConfigSchema.transform(config => ({
  ...config,
  validation: { ...config.validation, htmlMessages: config.validation.htmlMessages ?? (config.outputFormat === 'nuxt-i18n' ? 'reject' : 'allow') },
}))

export { AiConfigSchema, AiFileConfigSchema }

export const ReservedDollarKeys = z.enum([
  '$value', '$context', '$contextOverride', '$example', '$raw',
  '$one', '$other', '$zero', '$two', '$few', '$many',
  '$male', '$female', '$neutral',
  '$note', '$maxLength', '$countMessage',
])

export { GroupLockSchema as TranslationLockSchema } from '../lock/v8-schema.js'
export const LOCK_END_KEY = '~'
export const LOCK_VERSION = 8
