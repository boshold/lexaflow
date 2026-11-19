import { QaConfigSchema } from './qa-schema.js'
import { ReviewTermNotesSchema } from './term-notes-schema.js'
import { z } from 'zod'
import type { TranslationAdapter } from '../types/adapter.js'
import { AiConfigSchema, AiFileConfigSchema } from '../adapters/ai/schema.js'

function pathPattern(allowed: string[]) {
  return z.string().min(1).superRefine((value, ctx) => {
    for (const match of value.matchAll(/\{(\w*)\}/g)) {
      const name = match[1] ?? ''
      if (!allowed.includes(name)) {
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
  batchSize: z.number().min(1).max(50).default(50),
  includeKeyContext: z.boolean().default(true),
})

export const GroupTranslationModeSchema = z.enum(['incremental', 'missing'])
export const GroupHumanEditsSchema = z.enum(['preserve', 'replace'])

const BaseConfigSchema = z.object({
  sourceLocale: z.string().default('en'),
  targetLocales: z.array(z.string()),
  handWrittenLocales: z.array(z.string()).default([]),
  sourceFiles: z.array(z.string()),
  source: z.object({
    path: pathPattern(['namespace', 'locale']).optional(),
  }).optional(),
  outputFormat: z.enum(['vue-i18n', 'i18next', 'nuxt-i18n']),
  outputDir: z.string().default('locales'),
  lockFile: z.string().default('.lexaflow-lock.json'),
  interpolation: z.object({
    prefix: z.string().default('{{'),
    suffix: z.string().default('}}'),
  }).prefault({}),
  contextSeparator: z.string().default(' > '),
  output: z.object({
    namespaceMode: z.enum(['merge', 'separate']).default('merge'),
    path: pathPattern(['outputDir', 'namespace', 'locale']).refine(
      value => value.includes('{locale}'),
      'must contain {locale}',
    ).optional(),
    pipePlurals: z.enum(['source', 'cldr']).optional(),
    pluralDecimals: z.enum(['last', 'cldr']).optional(),
    pluralForms: z.record(z.string(), z.array(z.enum(['zero', 'one', 'two', 'few', 'many', 'other'])).min(1)).optional(),
    countVariables: z.array(z.string()).optional(),
    indent: z.number().min(0).default(2),
    sortKeys: z.boolean().default(true),
    flatKeys: z.boolean().default(false),
  }).prefault({}),
  watch: z.object({
    debounce: z.number().min(100).default(500),
  }).prefault({}),
  translation: z.object({
    mode: GroupTranslationModeSchema.default('incremental'),
    humanEdits: GroupHumanEditsSchema.default('preserve'),
    concurrency: z.number().min(1).max(10).default(1),
    retries: z.number().min(0).default(3),
    failureMode: z.enum(['continue', 'abort']).default('continue'),
    maxCost: z.number().positive().optional(),
    fillPluralForms: z.boolean().optional(),
  }).prefault({}),
  validation: z.object({
    linkFallbackLocales: z.record(z.string(), z.array(z.string()).transform(locales => [...new Set(locales)])).default({}),
    htmlMessages: z.enum(['reject', 'allow']).optional(),
    keyCollisions: z.boolean().default(true),
    crossFileCollisions: z.boolean().default(true),
    requiredSuffixes: z.array(z.string()).default([]),
    orphanedKeys: z.enum(['warn', 'error', 'ignore']).default('warn'),
    dollarCheck: z.boolean().default(true),
    consistentInterpolation: z.boolean().default(true),
  }).prefault({}),
  qa: QaConfigSchema,
  adapter: z.union([z.string(), z.custom<TranslationAdapter>()]).default('deepl'),
  deepl: DeepLConfigSchema.partial({ apiKey: true }).optional(),
  ai: AiConfigSchema.extend({ provider: AiFileConfigSchema.shape.provider, providers: AiFileConfigSchema.shape.providers, tier: AiFileConfigSchema.shape.tier, termNotes: ReviewTermNotesSchema }).optional(),
}).superRefine((config, ctx) => {
  for (const [index, locale] of (config.handWrittenLocales ?? []).entries()) {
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
