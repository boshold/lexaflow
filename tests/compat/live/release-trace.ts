import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { frozenLinguisticCorpusHash, linguisticCorpusHash, type LinguisticCorpus } from '../assessment/corpus.ts'

const part = z.object({ type: z.literal('text'), text: z.string() })
const userPayload = z.object({ messages: z.array(z.object({ role: z.string(), content: z.union([z.string(), z.array(part)]) })) })
const responseBody = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
const item = z.object({ id: z.string(), text: z.string().optional(), key: z.string().optional(), source: z.string().optional(), translation: z.string().optional(), checkMeaning: z.string().optional() })
const payload = z.union([z.object({ targetLanguage: z.object({ code: z.string() }), items: z.array(item) }), z.array(z.object({ id: z.string(), locale: z.string(), text: z.string(), focus: z.string().optional() }))])
const outputRow = z.object({ id: z.string(), text: z.string().optional(), forms: z.array(z.object({ category: z.string(), text: z.string() })).optional(),
  reason: z.string().optional(), example: z.string().optional(), sourceTrue: z.boolean().optional(), translationTrue: z.boolean().optional(), boundary: z.string().optional(), endpoint: z.string().optional(),
  actor: z.string().optional(), scope: z.string().optional(), modality: z.string().optional(), effect: z.string().optional(), condition: z.string().optional() })
const output = z.object({ items: z.array(outputRow).optional(), checks: z.array(outputRow).optional(), corrections: z.array(outputRow).optional(),
  confirmedIds: z.array(z.string()).optional(), unresolved: z.array(outputRow).optional(), readings: z.array(outputRow).optional() })

/** Called only by the release generator with its hash-pinned synthetic corpus. No headers, system messages or provider metadata. */
export function releaseTrace(corpus: LinguisticCorpus, transport: typeof fetch) {
  if (linguisticCorpusHash(corpus) !== frozenLinguisticCorpusHash) throw new Error('Candidate tracing requires the frozen synthetic corpus')
  const calls: unknown[] = []
  const fetcher: typeof fetch = async (input, init) => {
    const response = await transport(input, init)
    if (!response.ok || init?.method !== 'POST' || typeof init.body !== 'string') return response
    try {
      const request = userPayload.parse(JSON.parse(init.body))
      const reply = responseBody.parse(await response.clone().json())
      const messages = request.messages.filter(message => message.role === 'user')
      const text = messages.flatMap(message => typeof message.content === 'string' ? [message.content] : message.content.map(part => part.text)).join('')
      const answer = reply.content.find(part => part.type === 'text')?.text
      const parsed = payload.safeParse(JSON.parse(text))
      if (parsed.success && answer) calls.push({ input: parsed.data, output: output.parse(JSON.parse(answer)) })
    } catch { /* Incomplete model output remains visible through product diagnostics. */ }
    return response
  }
  return { fetcher, write: (directory: string) => writeFile(join(directory, 'candidate-trace.json'), JSON.stringify(calls, null, 2), { mode: 0o600 }) }
}
