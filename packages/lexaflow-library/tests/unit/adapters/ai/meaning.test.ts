import { describe, expect, it } from 'vitest'
import { conflictingMeaning, meaningConstraint } from '../../../../src/adapters/ai/meaning.js'

describe('review meaning constraints', () => {
  it.each([
    ['de-DE', 'Die Anfrage ist vor 09:15 erforderlich.', 'en-US', 'It is required by 9:15.', true],
    ['en', 'Submit before 09:15.', 'pl', 'Złóż przed godziną 09:15.', false],
    ['en', 'Submit by 09:15.', 'ja', '09:15までに提出してください。', false],
    ['en', 'Submit before 09:15.', 'ja', '09:15までに提出してください。', true],
    ['en', 'Submit at or before 09:15.', 'de', 'Spätestens um 09:15 einreichen.', false],
    ['de', 'Vor 09:15 starten.', 'pl', 'Zacznij najpóźniej o godzinie 09:15.', true],
    ['en', 'Start before 09:15, finish by 12:00.', 'de', 'Bis 09:15 starten.', false],
    ['en', 'Start before 09:15 or by 09:15.', 'de', 'Bis 09:15 starten.', false],
    ['en', 'Do not start before 09:15.', 'de', 'Bis 09:15 starten.', false],
    ['en', 'Start before 09:15.', 'de', 'Bis 10:15 starten.', false],
    ['en', 'Start before 09:15.', 'it', 'Avviare entro le 09:15.', false],
    ['it', 'Avviare prima delle 09:15.', 'de', 'Bis 09:15 starten.', false],
    ['en', 'Run before 09:15.', 'de', 'Starten.', false],
    ['en', 'Submit by 29:15.', 'de', 'Vor 29:15 einreichen.', false],
  ] as const)('%s %s / %s %s', (sourceLocale, source, targetLocale, target, expected) => {
    expect(conflictingMeaning(source, target, sourceLocale, targetLocale)).toBe(expected ? 'deadline' : undefined)
  })

  it.each([
    ['At least five tickets', 'Mehr als fünf Karten', 'numeric-boundary'],
    ['At least five tickets', '5枚以上', undefined],
    ['Die Datei ist kleiner als 8 MB.', 'At most 8 MB.', 'numeric-boundary'],
    ['A minimum of 4 people', 'Vier Personen', undefined],
    ['More than 5 tickets', '6枚以上', undefined],
    ['Das Speichern sendet eine Nachricht.', 'Saving does not send a message.', 'negation'],
    ['Das Speichern sendet keine Nachricht.', '保存してもメッセージは送信されません。', undefined],
    ['The server sends the file.', 'Der Server erhält keine Datei.', undefined],
  ])('compares %s / %s', (source, target, expected) => {
    expect(conflictingMeaning(source ?? '', target ?? '', 'en', 'de')).toBe(expected)
  })

  it.each([
    ['Run by 09:15.', '', 'deadline'],
    ['At least three people', '', 'numeric-boundary'],
    ['Run unless muted', '', 'exception'],
    ['Only the owner can delete.', '', 'permission'],
    ['This is optional.', '', 'obligation'],
    ['Speichern', 'Do not send.', 'negation'],
    ['Speichern', 'Save.', undefined],
  ])('recognizes %s / %s', (source, translation, expected) => {
    expect(meaningConstraint(source ?? '', translation ?? '')).toBe(expected)
  })
})
