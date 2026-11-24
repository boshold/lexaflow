import { generateText, Output } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createAgentLanguageModel } from '../../../../src/adapters/ai/agent/language-model.js'
import type { AgentRunner, AgentRunRequest } from '../../../../src/adapters/ai/agent/language-model.js'
import { resolveProvider } from '../../../../src/adapters/ai/providers/index.js'
import {
  pluralReviewSchema,
  PluralTranslationResponseSchema,
  ReviewResponseSchema,
  reviewModelSchema,
  TranslationResponseSchema,
} from '../../../../src/adapters/ai/response.js'
import { meaningReadingsSchema } from '../../../../src/adapters/ai/meaning-reading.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'

afterEach(() => vi.unstubAllGlobals())

const SCHEMAS = {
  reading: meaningReadingsSchema,
  translation: TranslationResponseSchema,
  pluralTranslation: PluralTranslationResponseSchema,
  review: ReviewResponseSchema,
  meaningReview: reviewModelSchema,
  meaningPluralReview: pluralReviewSchema(undefined, true),
  pluralReview: pluralReviewSchema(),
}

const JsonObject = z.record(z.string(), z.unknown())
const NOT_STRICT = ['anyOf', 'oneOf', 'allOf', 'not', 'default', 'patternProperties', 'propertyNames', '$ref']

/** Problems under OpenAI strict mode, the strictest of the providers: every property required, no other keys. */
function strictProblems(node: unknown, path = '$'): string[] {
  if (Array.isArray(node)) return node.flatMap((child, index) => strictProblems(child, `${path}[${index}]`))
  const object = JsonObject.safeParse(node)
  if (!object.success) return []
  const schema = object.data
  const problems = NOT_STRICT.filter(key => key in schema).map(key => `${path}: ${key}`)
  if (schema.type === 'object') {
    const properties = Object.keys(JsonObject.parse(schema.properties ?? {}))
    const required = z.array(z.string()).parse(schema.required ?? [])
    if (schema.additionalProperties !== false) problems.push(`${path}: additionalProperties is not false`)
    for (const property of properties.filter(name => !required.includes(name))) problems.push(`${path}.${property}: optional`)
    if (properties.length === 0) problems.push(`${path}: object without properties`)
  }
  for (const [key, child] of Object.entries(schema)) {
    if (key !== 'enum' && key !== 'required') problems.push(...strictProblems(child, `${path}.${key}`))
  }
  return problems
}

/** The JSON schemas in a request body (nodes with `$schema`) */
function schemasIn(node: unknown): unknown[] {
  if (Array.isArray(node)) return node.flatMap(schemasIn)
  const object = JsonObject.safeParse(node)
  if (!object.success) return []
  if ('$schema' in object.data) return [object.data]
  return Object.values(object.data).flatMap(schemasIn)
}

describe('response schemas under strict JSON schema', () => {
  it.each(['openai', 'mistral', 'google', 'anthropic'] as const)('%s sends every response schema in a strict form', async (provider) => {
    const resolved = resolveProvider(AiConfigSchema.parse({ provider, apiKey: 'not-a-real-key' }))
    for (const [name, schema] of Object.entries(SCHEMAS)) {
      const bodies: string[] = []
      vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
        bodies.push(init.body)
        throw new Error('request captured')
      })
      await expect(generateText({
        model: resolved.model,
        prompt: '{"items":[]}',
        maxRetries: 0,
        output: Output.object({ schema }),
        providerOptions: resolved.meta.providerOptions({ instructionsHash: 'hash' }),
      })).rejects.toThrow()
      const body: unknown = JSON.parse(bodies[0] ?? '{}')
      const sent = schemasIn(body)
      expect(sent, `${provider} ${name}`).toHaveLength(1)
      expect(strictProblems(sent[0]), `${provider} ${name}`).toEqual([])
      if (provider === 'openai' || provider === 'mistral') expect(bodies[0]).toContain('"strict":true')
    }
  })

  it.each(['claude-code', 'codex'] as const)('%s receives every response schema in a strict form', async (provider) => {
    const requests: AgentRunRequest[] = []
    const runner: AgentRunner = {
      preflight: async () => {},
      run: async (request) => {
        requests.push(request)
        return { text: '{"readings":[],"items":[],"corrections":[],"confirmedIds":[]}', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } }
      },
    }
    for (const schema of Object.values(SCHEMAS)) {
      await generateText({ model: createAgentLanguageModel(provider, undefined, runner), prompt: '{}', maxRetries: 0, output: Output.object({ schema }) })
    }
    expect(requests).toHaveLength(Object.keys(SCHEMAS).length)
    for (const request of requests) expect(strictProblems(request.jsonSchema)).toEqual([])
  })

  it('reports an optional field as not strict', () => {
    expect(strictProblems(z.toJSONSchema(z.object({ text: z.string(), forms: z.array(z.string()).optional() })))).toContain('$.forms: optional')
  })
})
