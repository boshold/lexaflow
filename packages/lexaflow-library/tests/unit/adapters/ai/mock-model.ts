import { MockLanguageModelV4 } from 'ai/test'
import { z } from 'zod'

type GenerateResult = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>

export type ScriptedResponse =
  | { json: unknown; finishReason?: GenerateResult['finishReason']['unified'] }
  | Error

function result(
  json: unknown,
  finishReason: GenerateResult['finishReason']['unified'] = 'stop',
  modelId = 'mock-model',
): GenerateResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(json) }],
    finishReason: { unified: finishReason, raw: finishReason },
    usage: {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 5, text: 5, reasoning: 0 },
    },
    response: { modelId },
    warnings: [],
  }
}

export function scriptedModel(
  responses: ScriptedResponse[],
  options: { provider?: string; modelId?: string } = {},
): MockLanguageModelV4 {
  let index = 0
  return new MockLanguageModelV4({
    provider: options.provider ?? 'mock-provider',
    modelId: options.modelId ?? 'mock-model',
    doGenerate: async () => {
      const response = responses[index++]
      if (!response) throw new Error(`No scripted response for request ${index}`)
      if (response instanceof Error) throw response
      return result(response.json, response.finishReason, options.modelId)
    },
  })
}

export interface PromptItem {
  id: string
  text: string
}

const PromptPayloadSchema = z.object({ items: z.array(z.object({ id: z.string(), text: z.string() })) })

/** Model that answers every translation request with `translate(items)` from the request payload. */
export function translatorModel(translate: (items: PromptItem[]) => PromptItem[]): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: 'mock-provider',
    modelId: 'mock-model',
    doGenerate: async (options) => {
      const payload = options.prompt
        .filter(message => message.role === 'user')
        .flatMap(message => message.content)
        .flatMap(part => part.type === 'text' ? [part.text] : [])
        .join('')
      const { items } = PromptPayloadSchema.parse(JSON.parse(payload))
      return result({ items: translate(items) })
    },
  })
}
