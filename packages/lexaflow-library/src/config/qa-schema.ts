import { z } from 'zod'
import { QA_CHECKS } from '../types/qa.js'

const SeverityLevelSchema = z.enum(['error', 'warning', 'info', 'off'])
const LocaleListSchema = z.union([z.array(z.string()), z.record(z.string(), z.array(z.string()))])

export const QaConfigSchema = z.object({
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
  alphabet: z.object({ allow: LocaleListSchema.optional() }).optional(),
  severity: z.partialRecord(z.enum(QA_CHECKS), z.union([SeverityLevelSchema, z.record(z.string(), SeverityLevelSchema)])).optional(),
}).optional()

/** `qa` config of one locale: every severity is a plain level */
export const LocaleQaConfigSchema = QaConfigSchema.unwrap().extend({
  severity: z.partialRecord(z.enum(QA_CHECKS), SeverityLevelSchema).optional(),
}).optional()
