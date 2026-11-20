import { expectTypeOf } from 'vitest'
import type { z } from 'zod'
import type { AiConfigSchema, AiFileConfigSchema, AiProviderSettingsSchema } from '../../src/adapters/ai/schema.js'
import type { DeepLConfigSchema, LexaflowConfigSchema } from '../../src/config/schema.js'
import type { AiConfig, AiFileConfig, AiProviderSettings, DeepLConfig, GroupConfig, LexaflowConfig, LexaflowConfigInput } from '../../src/index.js'

// The exported config types are the schema types; hand-written ones must not drift.
expectTypeOf<LexaflowConfig>().toEqualTypeOf<z.output<typeof LexaflowConfigSchema>>()
expectTypeOf<LexaflowConfig>().toEqualTypeOf<GroupConfig>()
expectTypeOf<LexaflowConfigInput>().toEqualTypeOf<Partial<z.input<typeof LexaflowConfigSchema>>>()
expectTypeOf<AiConfig>().toEqualTypeOf<z.output<typeof AiConfigSchema>>()
expectTypeOf<AiFileConfig>().toEqualTypeOf<z.input<typeof AiFileConfigSchema>>()
expectTypeOf<AiProviderSettings>().toEqualTypeOf<z.input<typeof AiProviderSettingsSchema>>()
expectTypeOf<DeepLConfig>().toEqualTypeOf<z.output<typeof DeepLConfigSchema>>()
expectTypeOf<LexaflowConfig['translation']['mode']>().toEqualTypeOf<'incremental' | 'missing'>()
expectTypeOf<LexaflowConfig['validation']['htmlMessages']>().toEqualTypeOf<'reject' | 'allow'>()
