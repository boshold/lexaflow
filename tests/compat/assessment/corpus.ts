import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { RuntimeCaseSchema } from '../schemas.ts'

export const linguisticCategories = [
  'meaning-actions', 'quantity-conditions', 'glossary-context',
  'plural-gender', 'tone-length', 'ordinary-ux',
] as const

type SourceValue = string | SourceValue[] | { [key: string]: SourceValue }
const SourceValueSchema: z.ZodType<SourceValue> = z.lazy(() => z.union([
  z.string().min(1), z.array(SourceValueSchema).min(1), z.record(z.string().min(1), SourceValueSchema),
]))

export const LinguisticCorpusGroupSchema = z.object({
  fixtureId: z.string().regex(/^L(?:0[1-9]|1[0-9]|2[0-4])-[a-z-]+$/),
  category: z.enum(linguisticCategories),
  source: z.record(z.string().min(1), SourceValueSchema).refine(value => Object.keys(value).length > 0, 'Source must contain messages'),
  context: z.string().min(1),
  glossary: z.record(z.string().min(1), z.string().min(1)),
  runtimeCases: z.array(RuntimeCaseSchema).min(1),
}).strict()

export const LinguisticCorpusSchema = z.object({
  corpusVersion: z.literal('paper-workshop-linguistic-v1'),
  orderSeed: z.literal('paper-workshop-blind-order-v1'),
  sourceLocale: z.literal('de'),
  targetLocales: z.tuple([z.literal('en'), z.literal('pl'), z.literal('ja')]),
  runtimeExpectationLocale: z.literal('de'),
  fixtureIds: z.array(z.string()).length(24),
  groups: z.array(LinguisticCorpusGroupSchema).length(24),
}).strict().superRefine((value, context) => {
  const ids = value.groups.map(group => group.fixtureId)
  if (new Set(ids).size !== 24 || ids.some((id, index) => id !== value.fixtureIds[index])) {
    context.addIssue({ code: 'custom', message: 'Fixture IDs must uniquely match the frozen group order' })
  }
  for (const category of linguisticCategories) {
    if (value.groups.filter(group => group.category === category).length !== 4) {
      context.addIssue({ code: 'custom', message: `Expected four groups in ${category}` })
    }
  }
})

export type LinguisticCorpusGroup = z.infer<typeof LinguisticCorpusGroupSchema>
export type LinguisticCorpus = z.infer<typeof LinguisticCorpusSchema>
export const frozenLinguisticCorpusHash = '6a6ad07746d1657c621105104cd70fca9ad8977244a333ed305840a8429db1a2'

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
}

export function sourceContextHash(group: LinguisticCorpusGroup): string {
  const parsed = LinguisticCorpusGroupSchema.parse(group)
  return createHash('sha256').update(canonical({ source: parsed.source, context: parsed.context, glossary: parsed.glossary })).digest('hex')
}

export function linguisticCorpusHash(corpus: LinguisticCorpus): string {
  return createHash('sha256').update(canonical(LinguisticCorpusSchema.parse(corpus))).digest('hex')
}

export async function loadLinguisticCorpus(): Promise<LinguisticCorpus> {
  const input: unknown = JSON.parse(await readFile(new URL('../fixtures/linguistic/corpus.json', import.meta.url), 'utf8'))
  const corpus = LinguisticCorpusSchema.parse(input)
  if (linguisticCorpusHash(corpus) !== frozenLinguisticCorpusHash) throw new Error('Frozen linguistic corpus changed; record a new version before generation')
  return corpus
}
