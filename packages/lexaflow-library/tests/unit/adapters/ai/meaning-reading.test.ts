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
const exception: Facts = { ...optional, condition: 'when-false', effect: 'occurs' }
const prevented: Facts = { ...optional, effect: 'prevented' }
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
    expect(plan.spec).toMatchObject({ kind: 'review', shape: { name: 'meaning-reading', plural: false }, readingCount: 2 })
    expect(article.parse(JSON.parse(plan.spec.payload)).map(row => row.focus)).toEqual(['permission', 'permission'])
    expect(plan.references[0]?.original).toBe(plan.references[1]?.original)
  })

  it('requests only sensitive readings, including a sensitive proposal and the zero branch', () => {
    const plain = { item: { id: '1', key: 'save', value: 'Save changes.' }, translation: 'Zapisz zmiany.' }
    const number = { item: { id: '2', key: 'limit', value: 'At least five tickets.' }, translation: 'Co najmniej pięć biletów.' }
    const proposal = { item: { ...plain.item, id: '3' }, translation: plain.translation, proposal: 'Tylko jeśli zapisano zmiany.' }
    const zero = { item: { id: '4', key: 'items', value: 'No folders | One folder | {count} folders', pipePluralCategories: ['zero', 'one', 'other'] }, translation: 'Brak folderów | Jeden folder | {count} folderów' }
    const deadline = { item: { ...zero.item, id: '5', value: 'Submit by 09:15.' }, translation: 'Złóż do 09:15.' }
    expect(readingPlan([plain, number], 'en', 'pl', 'test', false)).toBeUndefined()
    const plan = readingPlan([plain, number, proposal, zero, deadline], 'en', 'pl', 'test', true)!
    const rows = article.parse(JSON.parse(plan.spec.payload))
    expect(plan.spec).toMatchObject({ kind: 'flagged-review', model: 'test', targetLocale: 'pl', items: [proposal.item, zero.item, deadline.item], readingCount: 7 })
    expect(rows.map(({ id }) => id)).toEqual(rows.map(({ id }) => id).sort())
    expect(rows.every(({ id }) => /^[a-f0-9]{12}$/.test(id))).toBe(true)
    expect(rows.map(({ locale, text, focus }) => ({ locale, text, focus }))).toEqual(expect.arrayContaining([
      { locale: 'en', text: plain.item.value, focus: 'exception' },
      { locale: 'pl', text: plain.translation, focus: 'exception' },
      { locale: 'pl', text: proposal.proposal, focus: 'exception' },
      { locale: 'en', text: zero.item.value, focus: 'zero-branch' },
      { locale: 'pl', text: zero.translation, focus: 'zero-branch' },
      { locale: 'en', text: deadline.item.value, focus: 'deadline' },
      { locale: 'pl', text: deadline.translation, focus: 'deadline' },
    ]))
  })

  it('does not trust duplicate readings or let a deadline proposal override an explicit boundary', () => {
    const item = { id: '1', key: 'submit', value: 'Submit by 08:05.' }
    const plan = readingPlan([{ item, translation: 'Bis 08:05 einreichen.', proposal: 'Vor 08:05 einreichen.' }], 'en', 'de', 'test', false)!
    const { source, original, proposal } = plan.references[0]!
    if (proposal === undefined) throw new Error('expected a proposal reference')
    const facts: Facts = { ...friday, endpoint: '08:05' }
    const rows = [{ ...facts, id: source }, { ...facts, id: original }, { ...facts, id: proposal }]
    expect(readingDecisions(plan, { readings: rows })).toEqual([
      { id: '1', facet: 'deadline', originalMatches: true, proposalMatches: false, explicitStatus: false },
    ])
    expect(readingDecisions(plan, { readings: [...rows, rows[1]!] })).toEqual([
      { id: '1', facet: 'deadline', originalMatches: false, proposalMatches: false, explicitStatus: false },
    ])
  })

  it.each([
    ['permission', 'Only the owner may delete.', 'Nur der Eigentümer darf löschen.', { ...lead, actor: ' OWNER ' }, { ...lead, actor: ' owner ' }, true],
    ['permission', 'Only the owner may delete.', 'Nur der Eigentümer darf löschen.', lead, { ...lead, modality: 'required' }, false],
    ['permission', 'Only the owner may delete.', 'Nur der Eigentümer darf löschen.', { ...lead, actor: 'unclear' }, { ...lead, actor: 'unclear' }, false],
    ['permission', 'Only the owner may delete.', 'Nur der Eigentümer darf löschen.', { ...lead, scope: 'unclear' }, { ...lead, scope: 'unclear' }, false],
    ['permission', 'Only the owner may delete.', 'Nur der Eigentümer darf löschen.', { ...lead, actor: ' ' }, { ...lead, actor: '' }, false],
    ['permission', 'Only the owner may delete.', 'Nur der Eigentümer darf löschen.', { ...lead, modality: 'unclear' }, { ...lead, modality: 'unclear' }, false],
    ['permission', 'Only the owner may delete.', 'Nur der Eigentümer darf löschen.', lead, { ...lead, scope: 'included' }, false],
    ['permission', 'Only the owner may delete.', 'Nur der Eigentümer darf löschen.', lead, { ...lead, actor: 'owner' }, false],
    ['deadline', 'The offer is valid through Friday.', 'Das Angebot ist bis Freitag gültig.', { ...friday, endpoint: ' FRIDAY ' }, { ...friday, endpoint: ' FRIDAY ' }, true],
    ['deadline', 'The offer is valid through Friday.', 'Das Angebot ist bis Freitag gültig.', { ...friday, endpoint: ' ' }, { ...friday, endpoint: '' }, false],
    ['deadline', 'The offer is valid through Friday.', 'Das Angebot ist bis Freitag gültig.', { ...friday, boundary: 'unclear' }, { ...friday, boundary: 'unclear' }, false],
    ['deadline', 'The offer is valid through Friday.', 'Das Angebot ist bis Freitag gültig.', { ...friday, boundary: 'none' }, { ...friday, boundary: 'none' }, false],
    ['deadline', 'The offer is valid through Friday.', 'Das Angebot ist bis Samstag gültig.', friday, { ...friday, endpoint: 'saturday' }, false],
    ['exception', 'The folder is visible unless archived.', 'Der Ordner ist sichtbar, außer wenn er archiviert ist.', exception, exception, true],
    ['exception', 'The folder is visible unless archived.', 'Der Ordner ist sichtbar, außer wenn er archiviert ist.', { ...exception, condition: 'none' }, { ...exception, condition: 'none' }, false],
    ['exception', 'The folder is visible unless archived.', 'Der Ordner ist sichtbar, außer wenn er archiviert ist.', { ...exception, condition: 'unclear' }, { ...exception, condition: 'unclear' }, false],
    ['exception', 'The folder is visible unless archived.', 'Der Ordner ist sichtbar, außer wenn er archiviert ist.', { ...exception, effect: 'unclear' }, { ...exception, effect: 'unclear' }, false],
    ['exception', 'The folder is visible unless archived.', 'Der Ordner ist sichtbar, außer wenn er archiviert ist.', exception, { ...exception, effect: 'prevented' }, false],
    ['negation', 'No folders remain.', 'Es sind keine Ordner übrig.', prevented, prevented, true],
    ['negation', 'No folders remain.', 'Es sind keine Ordner übrig.', prevented, { ...prevented, condition: 'when-false' }, false],
    ['negation', 'No folders remain.', 'Es sind keine Ordner übrig.', { ...prevented, effect: 'none' }, { ...prevented, effect: 'none' }, false],
    ['negation', 'No folders remain.', 'Es sind keine Ordner übrig.', { ...prevented, effect: 'unclear' }, { ...prevented, effect: 'unclear' }, false],
    ['negation', 'No folders remain.', 'Es sind keine Ordner übrig.', { ...prevented, condition: 'unclear' }, { ...prevented, condition: 'unclear' }, false],
  ] as const)('requires equivalent facts for %s from %s', (facet, value, translation, sourceFacts, targetFacts, matches) => {
    const plan = readingPlan([{ item: { id: '1', key: 'claim', value }, translation }], 'en', 'de', 'test', false)!
    const { source, original } = plan.references[0]!
    expect(readingDecisions(plan, { readings: [{ ...sourceFacts, id: source }, { ...targetFacts, id: original }] })).toEqual([
      { id: '1', facet, originalMatches: matches, proposalMatches: false, explicitStatus: false },
    ])
  })

  it.each([
    { effect: 'operation-succeeded', value: 'No errors occurred.', translation: 'Keine Fehler aufgetreten.' },
    { effect: 'nonzero-items', value: 'The queue is not empty | One folder | {count} folders', translation: 'Die Warteschlange ist nicht leer | Ein Ordner | {count} Ordner', pipePluralCategories: ['zero', 'one', 'other'] },
  ] satisfies Array<{ effect: Facts['effect']; value: string; translation: string; pipePluralCategories?: AiBatchItem['pipePluralCategories'] }>)('recognizes a clear $effect reading', ({ effect, value, translation, pipePluralCategories }) => {
    const plan = readingPlan([{ item: { id: '1', key: 'status', value, ...(pipePluralCategories && { pipePluralCategories }) }, translation }], 'en', 'de', 'test', false)!
    const { source, original } = plan.references[0]!
    expect(readingDecisions(plan, { readings: [{ ...optional, effect, id: source }, { ...optional, effect, id: original }] })).toEqual([
      { id: '1', facet: 'negation', originalMatches: true, proposalMatches: false, explicitStatus: true },
    ])
    expect(readingDecisions(plan, { readings: [{ ...optional, effect, id: original }] })).toEqual([
      { id: '1', facet: 'negation', originalMatches: false, proposalMatches: false, explicitStatus: false },
    ])
  })
})
