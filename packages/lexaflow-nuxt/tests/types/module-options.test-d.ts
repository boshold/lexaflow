import type { NuxtLexaflowOptions } from '../../src/module.js'

// Nested input fields are optional where the schema has defaults
const partialOutput = { output: { flatKeys: true }, translation: { retries: 1 }, watchOnDev: true } satisfies NuxtLexaflowOptions

const configFile = { configFile: 'i18n/lexaflow.config.ts', ai: { provider: 'anthropic' } } satisfies NuxtLexaflowOptions

// @ts-expect-error unknown output format
const invalidFormat = { outputFormat: 'gettext' } satisfies NuxtLexaflowOptions

export { partialOutput, configFile, invalidFormat }
