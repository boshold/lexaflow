import { describe, expect, it } from 'vitest'
import { compareExplicitDeadline, conflictingMeaning, meaningConstraint } from '../../../../src/adapters/ai/meaning.js'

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
    ['Submit before 00:00.', 'Submit before 0:00.', true],
    ['Submit by 23:59.', 'Submit no later than 23:59.', true],
    ['Submit by 08:05.', 'Submit before 08:05.', false],
    ['Submit by 08:05.', 'Submit by 08:06.', undefined],
    ['Submit by 08:05.', 'Submit by 09:05.', undefined],
    ['Submit by 08:05.', 'Submit by 08:05 PM.', undefined],
    ['Submit by 08:05.', 'Submit by 08:05am.', undefined],
    ['Submit by 08:05.', 'Submit before 08:05 in the morning.', false],
    ['Submit by 08:05.', 'Submit by 08:05 a.m.', undefined],
    ['Submit by 08:05.', 'Submit not before 08:05.', undefined],
    ['Submit by 08:05.', 'Submit by 08:05 or 09:15.', undefined],
    ['Submit by 24:00.', 'Submit by 24:00.', undefined],
    ['Submit by 08:60.', 'Submit by 08:60.', undefined],
    ['Submit by 008:05.', 'Submit by 008:05.', undefined],
    ['Submit by 08:059.', 'Submit by 08:059.', undefined],
    ['Submit by 08:05.', 'The clock shows 08:05.', undefined],
    ['Submit by 08:05.', 'Submit before 08:05 or by 08:05.', undefined],
  ] as const)('compares exact deadlines %s / %s', (source, target, expected) => {
    expect(compareExplicitDeadline(source, target, 'en', 'en')).toBe(expected)
  })

  it.each([
    ['午前08:05までに提出してください。', undefined],
    ['午後08:05までに提出してください。', undefined],
    ['午休憩の前、08:05までに提出してください。', true],
  ] as const)('compares Japanese clock boundaries in %s', (target, expected) => {
    expect(compareExplicitDeadline('Submit by 08:05.', target, 'en', 'ja')).toBe(expected)
  })

  it.each([
    ['Die Datei ist kleiner als drei MB.', 'Plik ma co najwyżej 3 MB.', 'numeric-boundary'],
    ['At most 5 tickets.', '５枚を超える場合', 'numeric-boundary'],
    ['More than 5 tickets.', '５枚を超える場合', undefined],
    ['At least 5 tickets.', '５枚未満', 'numeric-boundary'],
    ['Less than 5 tickets.', '５枚以下', 'numeric-boundary'],
    ['At least 12 tickets.', '枚数は１２枚未満', 'numeric-boundary'],
    ['At most 12 tickets.', '12以上', 'numeric-boundary'],
    ['Less than 12 MB.', 'ファイルは 12 MB 以下', 'numeric-boundary'],
    ['More than 5 tickets.', 'No more than 5 tickets.', 'numeric-boundary'],
    ['At least 1 ticket.', 'Fewer than 1.5 tickets.', undefined],
    ['At least 1 ticket.', 'Fewer than 1,5 tickets.', undefined],
    ['At least 5 tickets.', 'Not more than 5 tickets.', undefined],
    ['At least 5 tickets.', 'Fewer than five tickets. Ask support.', undefined],
    ['At least 5 tickets.', 'Fewer than five tickets.  Ask support.', undefined],
    ['At least 5 tickets.', 'More than five tickets and at most six tickets.', undefined],
    ['At least 5 tickets.', 'Fewer than several tickets.', undefined],
    ['At least 9007199254740992 tickets.', 'Fewer than 9007199254740992 tickets.', undefined],
    ['The server sends the file.', 'The server does not send the file.', 'negation'],
    ['The server does not send the file.', 'The server sends the file.', 'negation'],
    ['The server does not send the file.', 'Der Server sendet ein Signal.', 'negation'],
    ['The server sends the file.', 'Der Server sendet kein Signal.', 'negation'],
    ['The server sends the file.', 'The server sends a file.', undefined],
    ['The server sends the file.', 'Nobody sends the file.', undefined],
    ['The server sends the file.', 'The server does not send the file unless archived.', undefined],
    ['The server sends the file.', 'The server does not send the file, but stores it.', undefined],
    ['The server sends the file.', 'The server does not send the file. It saves a copy.', undefined],
    ['The server sends the file.', 'The server does not send the file.  It saves a copy.', undefined],
  ] as const)('only reports explicit quantity or outcome conflicts for %s / %s', (source, target, expected) => {
    expect(conflictingMeaning(source, target, 'en', 'en')).toBe(expected)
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
