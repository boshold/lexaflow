import { describe, expect, it } from 'vitest'
import { LeftoverIndex, normalizeWord, splitWords, stemWord, stripNonWords } from '../../../src/core/leftover.js'
import type { LeftoverContext } from '../../../src/core/leftover.js'

function index(values: Array<{ source: string; target?: string }>, ctx: Partial<LeftoverContext> = {}): LeftoverIndex {
  return LeftoverIndex.build(values, { sourceLocale: 'de', ...ctx })
}

describe('leftover words', () => {
  it('splits on non-letters, underscores and camelCase', () => {
    expect(splitWords('Uebersicht_Auftraege')).toEqual(['Uebersicht', 'Auftraege'])
    expect(splitWords('uebersichtAuftraege2Liste')).toEqual(['uebersicht', 'Auftraege', 'Liste'])
    expect(splitWords('KRANListe öffnen')).toEqual(['KRAN', 'Liste', 'öffnen'])
  })

  it('treats umlauts and their ae/oe/ue/ss spellings as equal', () => {
    expect(normalizeWord('Übersicht')).toBe(normalizeWord('Uebersicht'))
    expect(normalizeWord('Größe')).toBe('groesse')
  })

  it('strips German inflection suffixes, keeping a stem of four letters', () => {
    expect(stemWord('lieferungen', 'de')).toBe('lieferung')
    expect(stemWord('krane', 'de')).toBe('kran')
    expect(stemWord('daten', 'de-DE')).toBe('date')
    expect(stemWord('lieferungen', 'fr')).toBe('lieferungen')
  })

  it('removes URLs, e-mail addresses, paths and file names', () => {
    expect(splitWords(stripNonWords('Siehe https://example.com/Lieferung, www.example.org/Kran oder hilfe@example.com'))).toEqual(['Siehe', 'oder'])
    expect(splitWords(stripNonWords('Datei /daten/Lieferungen/export.csv, C:\\Kran\\liste.txt, ./Gabel und kran-liste.json'))).toEqual(['Datei', 'und'])
    expect(splitWords(stripNonWords('Kran / Gabel'))).toEqual(['Kran', 'Gabel'])
  })

  it('finds an inflected source word', () => {
    expect(index([{ source: 'Alle Lieferungen' }]).find('Alle Lieferungen', 'Toutes les Lieferung')).toEqual(['Lieferung'])
  })

  it('finds the ue spelling and words joined by _ or camelCase', () => {
    const words = index([{ source: 'Übersicht der Aufträge' }])
    expect(words.find('Übersicht der Aufträge', 'Uebersicht_Auftraege')).toEqual(['Uebersicht', 'Auftraege'])
    expect(words.find('übersicht der Aufträge', 'voir uebersichtAuftraege')).toEqual(['uebersicht', 'Auftraege'])
  })

  it('reports only words of the same value, with the case of the source', () => {
    const words = index([{ source: 'Lieferung bearbeiten' }, { source: 'Bitte 30 Sekunden warten' }])
    expect(words.find('Lieferung bearbeiten', 'Modifier la Lieferung')).toEqual(['Lieferung'])
    expect(words.find('Bitte 30 Sekunden warten', 'Modifier la Lieferung')).toEqual([])
    expect(words.find('Bitte 30 Sekunden warten', 'Proszę czekać 30 sekund')).toEqual([])
  })

  it('uses only source words of the minimum length, and the ignore list', () => {
    expect(index([{ source: 'Gabel hoch' }]).find('Gabel hoch', 'Gabel hoch')).toEqual(['Gabel'])
    expect(index([{ source: 'Gabel heben' }], { options: { minLength: 6 } }).find('Gabel heben', 'Gabel')).toEqual([])
    expect(index([{ source: 'Palettenwagen warten' }], { options: { ignore: ['Palettenwagen'] } }).find('Palettenwagen warten', 'Palettenwagen')).toEqual([])
  })

  it('ignores homographs: source words the target language uses where the source does not have them', () => {
    const values = [
      { source: 'Maximal 5 Kräne', target: 'Maximal 5 grues' },
      { source: 'Höchstens 3 Gabeln', target: 'Maximal 3 fourches' },
      { source: 'Minimal 2 Kräne', target: 'Minimal 2 grues' },
    ]
    const words = index(values)
    expect(words.find('Maximal 5 Kräne', 'Maximal 5 grues')).toEqual([])
    expect(words.find('Minimal 2 Kräne', 'Minimal 2 grues')).toEqual(['Minimal'])
  })

  it('reports a term the outputs keep systematically', () => {
    const values = ['Lieferschein ablegen', 'Lieferschein senden', 'Lieferschein löschen', 'Lieferschein öffnen', 'Lieferschein suchen']
      .map(source => ({ source, target: `${source.replace(/ .*/, '')} yazdır` }))
    expect(index(values).find('Lieferschein suchen', 'Lieferschein ara')).toEqual(['Lieferschein'])
  })

  it('ignores words that most other locales keep for the same entry', () => {
    const words = index([{ source: 'Lexaflow Hub öffnen' }, { source: 'Kranliste öffnen' }])
    expect(words.find('Lexaflow Hub öffnen', 'Ouvrir Lexaflow Hub', ['Abrir Lexaflow Hub', 'Lexaflow Hub açın', 'Otwórz Hub'])).toEqual([])
    expect(words.find('Kranliste öffnen', 'Ouvrir Kranliste', ['Abrir lista de grúas', 'Vinç listesini aç', 'Kranliste otwórz'])).toEqual(['Kranliste'])
    // Needs two other locales with an output
    expect(words.find('Kranliste öffnen', 'Ouvrir Kranliste', ['Kranliste otwórz'])).toEqual(['Kranliste'])
  })

  it('ignores glossary terms kept as they are and allowlisted values', () => {
    expect(index([{ source: 'Lexaflow Cloud öffnen' }], { glossary: { 'Lexaflow Cloud': 'Lexaflow Cloud' } }).find('Lexaflow Cloud öffnen', 'Ouvrir Lexaflow Cloud')).toEqual([])
    expect(index([{ source: 'Kranliste' }], { allowlist: ['Kranliste'] }).find('Kranliste', 'Kranliste')).toEqual([])
    expect(index([{ source: 'Palettenwagen' }], { glossary: { Palettenwagen: 'transpalette' } }).find('Palettenwagen', 'Palettenwagen')).toEqual(['Palettenwagen'])
  })
})
