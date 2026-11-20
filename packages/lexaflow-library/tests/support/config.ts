import type { z } from 'zod'
import { LexaflowConfigSchema } from '../../src/config/schema.js'
import type { LexaflowConfig, TranslationConfig, ValidationConfig } from '../../src/types/config.js'

type ConfigInput = z.input<typeof LexaflowConfigSchema>

/** A full config from a partial one; schema defaults fill the rest, as in a real config file */
export function testConfig(input: Partial<ConfigInput> = {}): LexaflowConfig {
  return LexaflowConfigSchema.parse({ targetLocales: ['de'], sourceFiles: ['source.json'], outputFormat: 'vue-i18n', ...input })
}

export function translationConfig(input: ConfigInput['translation'] = {}): TranslationConfig {
  return testConfig({ translation: input }).translation
}

export function validationConfig(input: ConfigInput['validation'] = {}): ValidationConfig {
  return testConfig({ validation: input }).validation
}
