import { describe, expect, it } from 'vitest'
import { misDecodedFinding, repairMisDecoded } from '../../../src/core/encoding.js'
import { garble } from './code-page-garble.js'
import { CLEAN_SENTENCES, ENCODING_CASES } from './encoding-cases.js'
import { NATIVE_LATIN } from '../../../src/core/alphabet.js'
import { verifyItem } from '../../../src/adapters/ai/verify.js'

const read = garble
const latin1 = (text: string): string => garble(text, 'latin-1')

describe('repairMisDecoded', () => {
  it('repairs the broken characters of a mixed answer and keeps the correct ones', () => {
    const answer = `Ouvrages ${read('empruntés', 'windows-1250')} et prêts ${read('prolongés', 'windows-1250')}`
    expect(misDecodedFinding(answer, 'fr')?.certain).toBe(true)
    expect(repairMisDecoded(answer, 'fr')).toBe('Ouvrages empruntés et prêts prolongés')
  })

  it('reads a plain space after a lead character as the lost no-break space byte', () => {
    const answer = `Ouvrages empruntés ${read('à', 'windows-1250').replace('\u00A0', ' ')} la ${read('bibliothèque', 'windows-1250')}`
    expect(answer).toContain('Ă  la')
    expect(repairMisDecoded(answer, 'fr')).toBe('Ouvrages empruntés à la bibliothèque')
  })

  it('repairs text read as windows-1252', () => {
    expect(repairMisDecoded(read('Ouvrages empruntés à la bibliothèque', 'windows-1252'), 'fr')).toBe('Ouvrages empruntés à la bibliothèque')
  })

  it('rejects text whose sequences windows-1250 and iso-8859-2 read differently', () => {
    // "ĂŠ" is "Ê" through windows-1250 and "é" through iso-8859-2
    expect(repairMisDecoded(read('Ouvrages empruntés à la bibliothèque', 'iso-8859-2'), 'fr')).toBeUndefined()
  })

  it('repairs text read as latin-1, C1 control bytes included', () => {
    const answer = latin1('čtenář půjčil knihu')
    expect(answer).toContain('\u008D')
    expect(repairMisDecoded(answer, 'cs')).toBe('čtenář půjčil knihu')
  })

  it('leaves the real Ă of Romanian alone and repairs a broken letter next to it', () => {
    expect(repairMisDecoded('VOLUMUL E PE RAFTUL DIN SALĂ ŞI ÎN CASĂ', 'ro')).toBeUndefined()
    expect(repairMisDecoded(`RAFTUL ${read('împrumutat', 'windows-1250')}`, 'ro')).toBe('RAFTUL împrumutat')
    // All or nothing: the real "Ă " left in place reads as a mis-decoded "à", so the item is retried
    expect(repairMisDecoded(`RAFTUL DIN SALĂ ${read('împrumutat', 'windows-1250')}`, 'ro')).toBeUndefined()
  })

  it('changes nothing in valid or ASCII text', () => {
    expect(repairMisDecoded('Ouvrages empruntés et prêts prolongés', 'fr')).toBeUndefined()
    expect(repairMisDecoded('Return the book', 'fr')).toBeUndefined()
  })
  it.each(Object.entries(CLEAN_SENTENCES))('changes no clean %s sentence', (locale, sentences) => {
    for (const sentence of sentences) expect(repairMisDecoded(sentence, locale)).toBeUndefined()
  })

  it.each(ENCODING_CASES.filter(item => item.reported === null && item.source === undefined))('changes nothing in the clean case $name ($locale)', ({ locale, target }) => {
    expect(repairMisDecoded(target, locale)).toBeUndefined()
  })
  it('never repairs a sequence of letters of the locale\'s own alphabet, so Slovak capitals stay a retry', () => {
    const textChecks = { targetLocale: 'sk', encoding: true, script: true, allow: [] }
    for (const [source, target] of [['Five items', 'PÄŤ POLOŽIEK'], ['Nine', 'DEVÄŤ']] as const) {
      expect(repairMisDecoded(target, 'sk')).toBeUndefined()
      const result = verifyItem({ source, translation: target, interpolation: { prefix: '{', suffix: '}' }, textChecks })
      expect(result.ok && result.repairedEncoding).toBeFalsy()
    }
  })

  it.each(['sk', 'cs', 'pl', 'hu', 'ro', 'hr', 'de', 'sv', 'fi', 'pt', 'fr', 'tr'])('repairs no pair of %s letters in any case', (locale) => {
    const letters = [...(NATIVE_LATIN[locale] ?? '')]
    expect(letters.length).toBeGreaterThan(0)
    for (const lead of letters) {
      for (const next of letters) {
        for (const word of [`${lead}${next}`, `AB${lead}${next}CD`, `Ab${lead}${next}cd`, `ab${lead}${next}`]) {
          expect(repairMisDecoded(word, locale), `${locale} ${word}`).toBeUndefined()
        }
      }
    }
  })

  it('does not put a lower-case letter into an all-caps word', () => {
    expect(repairMisDecoded(`PR${read('é', 'windows-1250')}T`, 'fr')).toBeUndefined()
    expect(repairMisDecoded(`Pr${read('é', 'windows-1250')}t`, 'fr')).toBe('Prét')
    expect(repairMisDecoded(`PR${read('À', 'windows-1250')}T`, 'fr')).toBe('PRÀT')
  })

  it('leaves a Romanian Ă before a dash alone', () => {
    expect(repairMisDecoded('SALĂ\u2013RAFT', 'ro')).toBeUndefined()
    expect(repairMisDecoded('SALĂ\u2014RAFT', 'ro')).toBeUndefined()
  })
})
