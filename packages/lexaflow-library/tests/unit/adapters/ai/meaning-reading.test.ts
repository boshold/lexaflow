import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AiBatchItem } from '../../../../src/adapters/ai/batcher.js'
import { reviewBatch } from '../../../../src/adapters/ai/review.js'
import { readingDecisions, missingReadings, readingPlan, type MeaningReadings } from '../../../../src/adapters/ai/meaning-reading.js'
import { meaningConstraint } from '../../../../src/adapters/ai/meaning.js'

type Facts = Omit<MeaningReadings['readings'][number], 'id'>
const optional: Facts = { boundary: 'none', endpoint: '', actor: 'none', scope: 'none', effect: 'none', condition: 'none', modality: 'optional' }
const required: Facts = { ...optional, modality: 'required' }
const friday: Facts = { ...optional, boundary: 'inclusive-end', endpoint: 'friday', modality: 'none' }
const before: Facts = { ...friday, boundary: 'exclusive-end' }
const lead: Facts = { ...optional, actor: 'lead', scope: 'exclusive' }
const member: Facts = { ...optional, actor: 'member', scope: 'unrestricted' }
const article = z.array(z.object({ id: z.string(), locale: z.string(), text: z.string(), focus: z.string() }).strict())

const cases = [
  ['en', 'Das hat nicht geklappt. Bitte versuche es noch einmal.', { ...optional, effect: 'operation-failed' }, 'Success! Try again.', { ...optional, effect: 'operation-succeeded' }],
  ['en', 'Der Entwurf ist nur sichtbar, wenn er archiviert wurde.', { ...optional, effect: 'occurs', condition: 'when-true' }, 'The draft remains visible unless it has been archived.', { ...optional, effect: 'occurs', condition: 'when-false' }],
  ['ja', 'Das Speichern sendet keine Nachricht.', { ...optional, effect: 'prevented' }, '保存するとメッセージが送信されます。', { ...optional, effect: 'occurs' }],
  ['en', 'Die Reservierung endet vor Freitag.', before, 'The reservation is valid through Friday.', friday],
  ['pl', 'Die Reservierung endet vor Freitag.', before, 'Rezerwacja jest ważna do piątku włącznie.', friday],
  ['en', 'Nur die Teamleitung kann den Ordner freigeben.', lead, 'Any team member can share the folder.', member],
  ['pl', 'Nur die Teamleitung kann den Ordner freigeben.', lead, 'Każdy członek zespołu może udostępnić folder.', member],
  ['pl', 'Sie müssen eine Telefonnummer angeben.', required, 'Możesz podać numer telefonu.', optional],
] as const

async function review(locale: string, source: string, original: string, facts: Map<string, Facts>, proposal?: string, check = true, metadata: Partial<AiBatchItem> = {}) {
  const reason = meaningConstraint(source, original)!
  return reviewBatch({
    sourceLocale: 'de', locale, reviewModel: 'fake', batchIndex: 1, batchCount: 1, interpolation: { prefix: '{{', suffix: '}}' },
    isStopError: () => false,
    request: async () => ({
      confirmedIds: proposal ? [] : ['1'], corrections: proposal ? [{ id: '1', text: proposal, reason: 'provider proposal' }] : [],
      checks: check ? [{ id: '1', reason, example: 'Same eligibility', sourceTrue: true, translationTrue: !proposal }] : [],
    }),
    read: async spec => ({ readings: article.parse(JSON.parse(spec.payload)).flatMap(row => {
      const fact = facts.get(row.text)
      return fact ? [{ id: row.id, ...fact }] : []
    }) }),
  }, [{ item: { id: '1', key: 'x', value: source, ...metadata }, translation: original }])
}

describe('independent readings of reviewed claims', () => {
  it.each(cases)('withholds an incorrect %s confirmation for %s', async (locale, source, from, original, to) => {
    const result = await review(locale, source, original, new Map([[source, from], [original, to]]))
    expect(result.confirmed).toEqual([])
    expect(result.unresolved).toHaveLength(1)
  })

  it('accepts independently substantiated failure notices and zero quantities, even without a first counterexample', async () => {
    for (const [source, original, effect, metadata] of [
      ['Das hat nicht geklappt. Bitte versuche es noch einmal.', 'Something went wrong. Please try again.', 'operation-failed', {}],
      ['Keine Mappe wartet | Eine Mappe wartet | {count} Mappen warten', 'No folder is waiting | One folder is waiting | {count} folders are waiting', 'zero-items', { pipePluralCategories: ['zero', 'one', 'other'] }],
    ] as const) {
      const fact: Facts = { ...optional, effect }
      const item = 'pipePluralCategories' in metadata ? { pipePluralCategories: [...metadata.pipePluralCategories] } : {}
      const result = await review('en', source, original, new Map([[source, fact], [original, fact]]), undefined, false, item)
      expect(result.confirmed).toEqual(['1'])
      expect(result.unresolved).toBeUndefined()
      for (const target of [undefined, { ...fact, effect: 'none' as const }, { ...fact, effect: 'nonzero-items' as const }]) {
        const evidence = new Map<string, Facts>([[source, fact]])
        if (target) evidence.set(original, target)
        expect((await review('en', source, original, evidence, undefined, false, item)).unresolved).toHaveLength(1)
      }
    }
  })

  it('keeps an optional Japanese phone field when a reviewer proposes making it required', async () => {
    const source = 'Sie können eine Telefonnummer angeben.'
    const original = '電話番号は任意で入力できます。'
    const proposal = '電話番号を入力する必要があります。'
    const facts = new Map([[source, optional], [original, optional], [proposal, required]])
    expect(await review('ja', source, original, facts, proposal)).toMatchObject({ corrections: new Map(), confirmed: ['1'] })
    facts.delete(original)
    expect((await review('ja', source, original, facts, proposal)).unresolved).toHaveLength(1)
    facts.set(source, required)
    expect((await review('ja', source, original, facts, proposal)).corrections.get('1')).toBe(proposal)
  })

  it('reconciles a single explicit clock against misleading model readings and isolates an omitted reading', () => {
    const source = 'Bestätige vor 18:30 Uhr.'
    const translation = 'Potwierdź przed 18:30.'
    const plan = readingPlan([{ item: { id: '1', key: 'deadline', value: source }, translation }], 'de', 'pl', 'test', false)!
    const { source: from, original } = plan.references[0]!
    const output = { readings: [{ ...before, endpoint: '18:30', id: from }] }
    const missing = missingReadings(plan.spec, output)!
    expect(missing.ids).toEqual(new Set([original]))
    expect(article.parse(JSON.parse(missing.spec.payload)).map(row => row.text)).toEqual([translation])
    expect(readingDecisions(plan, output)[0]?.originalMatches).toBe(false)
    output.readings.push({ ...friday, endpoint: '18:30', id: original })
    expect(missingReadings(plan.spec, output)).toBeUndefined()
    expect(readingDecisions(plan, output)[0]?.originalMatches).toBe(true)
  })

  it('sends each distinct localized string once without paired sources or reviewer decisions', () => {
    const item = { id: '1', key: 'x', value: 'Nur der Eigentümer darf teilen.' }
    const translation = 'Only the owner may share.'
    const plan = readingPlan([{ item, translation, proposal: translation }, { item: { ...item, id: '2' }, translation }], 'de', 'en', 'test', false)!
    expect(article.parse(JSON.parse(plan.spec.payload))).toHaveLength(2)
    expect(plan.references[0]?.original).toBe(plan.references[1]?.original)
  })
})
