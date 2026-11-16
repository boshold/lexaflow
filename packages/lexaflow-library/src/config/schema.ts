import { QA_CHECKS } from '../types/qa.js'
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

const LocaleListSchema = z.union([z.array(z.string()), z.record(z.string(), z.array(z.string()))])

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

export const LexaflowConfigSchema = z.object({
  sourceLocale: z.string().default('en'),
  targetLocales: z.array(z.string()),
  handWrittenLocales: z.array(z.string()).optional(),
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
    concurrency: z.number().min(1).max(10).default(1),
    retries: z.number().min(0).default(3),
    failureMode: z.enum(['continue', 'abort']).default('continue'),
    maxCost: z.number().positive().optional(),
    fillPluralForms: z.boolean().optional(),
  }).prefault({}),
  validation: z.object({
    keyCollisions: z.boolean().default(true),
    crossFileCollisions: z.boolean().default(true),
    requiredSuffixes: z.array(z.string()).default([]),
    orphanedKeys: z.enum(['warn', 'error', 'ignore']).default('warn'),
    dollarCheck: z.boolean().default(true),
    consistentInterpolation: z.boolean().default(true),
  }).prefault({}),
  qa: z.object({
    lengthRatio: z.object({ min: z.number().positive(), max: z.number().positive() }).optional(),
    unchangedAllowlist: LocaleListSchema.optional(),
    leftover: z.object({
      minLength: z.number().int().min(2).optional(),
      ignore: LocaleListSchema.optional(),
    }).optional(),
    unchanged: z.object({ internationalShare: z.number().gt(0).max(1).optional() }).optional(),
    inconsistent: z.object({ minOccurrences: z.number().int().min(2).optional() }).optional(),
    pluralForms: z.object({ minLengthRatio: z.number().gt(0).max(1).optional() }).optional(),
    script: z.object({ allow: LocaleListSchema.optional() }).optional(),
    severity: z.partialRecord(z.enum(QA_CHECKS), z.enum(['error', 'warning', 'info', 'off'])).optional(),
  }).optional(),
  adapter: z.union([z.string(), z.custom<TranslationAdapter>()]).default('deepl'),
  deepl: DeepLConfigSchema.optional(),
  ai: AiFileConfigSchema.optional(),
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
  if (config.adapter === 'deepl' && config.deepl === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['deepl'],
      message: 'Required when adapter is "deepl"',
    })
  }
  if (config.adapter === 'ai' && config.ai === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['ai'],
      message: 'Required when adapter is "ai"',
    })
  }
})

export { AiConfigSchema, AiFileConfigSchema }

export const ReservedDollarKeys = z.enum([
  '$value', '$context', '$contextOverride', '$example', '$raw',
  '$one', '$other', '$zero', '$two', '$few', '$many',
  '$male', '$female', '$neutral',
  '$note', '$maxLength',
])

export const TranslationLockV1Schema = z.object({
  version: z.literal(1),
  generatedAt: z.iso.datetime(),
  entries: z.record(z.string(), z.object({
    sourceHash: z.string(),
    translatedAt: z.iso.datetime(),
    targets: z.record(z.string(), z.object({
      hash: z.string(),
      value: z.string(),
    })),
  })),
})

export const TranslationLockV2Schema = z.object({
  version: z.literal(2),
  generatedAt: z.iso.datetime(),
  entries: z.record(z.string(), z.object({
    sourceHash: z.string(),
    translatedAt: z.iso.datetime(),
    targets: z.record(z.string(), z.string()),
  })),
})

export const TranslationLockV3Schema = z.object({
  version: z.literal(3),
  generatedAt: z.iso.datetime(),
  entries: z.record(z.string(), z.object({
    sourceHash: z.string(),
    translatedAt: z.iso.datetime(),
    targets: z.record(z.string(), z.string()),
  })),
})

export const TranslationLockEntryV5Schema = z.strictObject({
  sourceHash: z.string(),
  targets: z.record(z.string(), z.string()),
  /** Locales whose value was edited by hand and accepted with `adopt` */
  adopted: z.array(z.string()).optional(),
})

export const TranslationLockEntryV6Schema = z.strictObject({
  sourceHash: z.string(),
  targets: z.record(z.string(), z.string()),
  /** Locales whose value was edited by hand and accepted with `adopt` */
  adopted: z.array(z.string()).optional(),
  /** Locales whose value was written as a count message with the target's plural forms */
  count: z.array(z.string()).optional(),
  /** Review memory: locale to the fingerprint of the value and the checks the reviewer accepted */
  reviewed: z.record(z.string(), z.string()).optional(),
})

export const TranslationLockEntrySchema = TranslationLockEntryV6Schema.extend({
  /** Hand-written locales whose recorded target belongs to an older source text */
  outdated: z.array(z.string()).optional(),
})

export const TranslationLockV4Schema = z.strictObject({
  version: z.literal(4),
  entries: z.record(z.string(), TranslationLockEntryV5Schema),
})

/** Last line of the serialized entries, so every entry line ends with a comma */
export const LOCK_END_KEY = '~'

const LockEntriesSchema = z.record(z.string(), z.unknown())

/** v5 entries without the `"~": null` end line. */
function withoutEndKey(value: unknown): unknown {
  const shape = z.looseObject({ entries: LockEntriesSchema }).safeParse(value)
  if (!shape.success || shape.data.entries[LOCK_END_KEY] !== null) return value
  const { [LOCK_END_KEY]: _end, ...entries } = shape.data.entries
  return { ...shape.data, entries }
}

export const TranslationLockV5Schema = z.preprocess(withoutEndKey, z.strictObject({
  version: z.literal(5),
  entries: z.record(z.string(), TranslationLockEntryV5Schema),
}))

export const TranslationLockV6Schema = z.preprocess(withoutEndKey, z.strictObject({
  version: z.literal(6),
  entries: z.record(z.string(), TranslationLockEntryV6Schema),
}))

export const LOCK_VERSION = 7

export const TranslationLockSchema = z.preprocess(withoutEndKey, z.strictObject({
  version: z.literal(LOCK_VERSION),
  entries: z.record(z.string(), TranslationLockEntrySchema),
}))
