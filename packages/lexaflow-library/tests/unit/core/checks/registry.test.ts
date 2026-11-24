import { describe, expect, it } from 'vitest'
import { CHECKS, runChecks, type CheckInput } from '../../../../src/core/checks/registry.js'

const input = (source: string, target: string, targetLocale = 'de'): CheckInput => ({
  source: { raw: source, plain: source }, target: { raw: target, plain: target }, targetLocale, qa: {},
})

describe('check registry', () => {
  it('defines each check once', () => {
    const ids = CHECKS.map(check => check.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('blocks only certain encoding and script hits at the gate', () => {
    expect(runChecks('gate', input('Hello', 'Hallo \uFFFD')).map(hit => [hit.check, hit.disposition])).toEqual([['encoding', 'block']])
    expect(runChecks('gate', input('Hello', 'Hallo "Welt'))).toEqual([])
    expect(runChecks('admission', input('Hello', 'Hallo "Welt')).map(hit => hit.reason)).toEqual([
      expect.stringMatching(/^quotes: .*; keep double quotes in pairs/),
    ])
  })

  it('turns write-stage checks off by qa severity but runs every qa check', () => {
    const off = { ...input('Hello', 'Hallo "Welt'), qa: { severity: { quotes: 'off' as const } } }
    expect(runChecks('admission', off)).toEqual([])
    expect(runChecks('qa', off).map(hit => hit.check)).toEqual(['quotes'])
  })

  it('turns a write-stage check off for one target locale only', () => {
    const base = input('Hello', 'Hallo "Welt')
    const qa = { severity: { quotes: { [base.targetLocale]: 'off' as const } } }
    expect(runChecks('admission', { ...base, qa })).toEqual([])
    expect(runChecks('admission', { ...base, targetLocale: 'fr', qa }).map(hit => hit.check)).toEqual(['quotes'])
  })

  it('checks the length ratio from ten trimmed source characters, with inclusive bounds', () => {
    const length = (source: string, target: string) => runChecks('qa', input(source, target)).filter(hit => hit.check === 'length').length
    expect(length('abcdefghi', 'a'.repeat(100))).toBe(0)
    expect(length('abcdefghij', 'a'.repeat(31))).toBe(1)
    expect(length('abcdefghij', 'a'.repeat(30))).toBe(0)
    expect(length('abcdefghij', 'abc')).toBe(0)
    expect(length('abcdefghij', 'ab')).toBe(1)
    expect(length('  abcdefghi  ', 'a'.repeat(100))).toBe(0)
    expect(length('abcdefghij', `  ${'a'.repeat(30)}  `)).toBe(0)
  })

  it('compares capitalization only between cased letters', () => {
    const capitalization = (source: string, target: string) => runChecks('qa', {
      ...input(source, target), source: { raw: source, plain: source, leadingLetter: source[0] }, target: { raw: target, plain: target, leadingLetter: target[0] },
    }).filter(hit => hit.check === 'capitalization').map(hit => hit.message)
    expect(capitalization('Hello', 'hallo')).toEqual(['starts with lower case, the source with upper case'])
    expect(capitalization('日本', 'hallo')).toEqual([])
    expect(capitalization('Hello', '日本')).toEqual([])
  })

  it('rates an unchanged value as info only when enough other locales keep it too', () => {
    const unchanged = (others: { unchanged: number; total: number }, internationalShare?: number) => runChecks('qa', {
      ...input('Login', 'Login'), qa: internationalShare === undefined ? {} : { unchanged: { internationalShare } }, evidence: { otherLocales: () => others },
    }).filter(hit => hit.check === 'unchanged').map(hit => hit.severity)
    expect(unchanged({ unchanged: 3, total: 3 })).toEqual(['info'])
    expect(unchanged({ unchanged: 2, total: 2 })).toEqual([undefined])
    expect(unchanged({ unchanged: 2, total: 4 })).toEqual(['info'])
    expect(unchanged({ unchanged: 1, total: 4 })).toEqual([undefined])
    expect(unchanged({ unchanged: 4, total: 4 }, 1)).toEqual([undefined])
  })

  it('skips an unchanged value whose qa severity is off', () => {
    const off = { ...input('Login', 'Login'), qa: { severity: { unchanged: 'off' as const } } }
    expect(runChecks('qa', off).map(hit => hit.check)).not.toContain('unchanged')
    expect(runChecks('qa', input('Login', 'Login')).map(hit => hit.check)).toContain('unchanged')
  })

  it('reports letters outside the alphabet unless an encoding hit already explains them', () => {
    expect(runChecks('qa', input('Street', 'Strąße')).map(hit => hit.check)).toEqual(['alphabet'])
    expect(runChecks('qa', input('Open the door', 'Ã–ffne die Tąr')).map(hit => hit.check)).toEqual(['encoding'])
    const encodingOff = { ...input('Open the door', 'Ã–ffne die Tąr'), qa: { severity: { encoding: 'off' as const } } }
    expect(runChecks('qa', encodingOff).map(hit => hit.check)).toContain('alphabet')
  })
})

describe('actionable check results', () => {
  it('reports every missing glossary translation with the instruction for retry', () => {
    const findings = runChecks('qa', {
      ...input('Open account settings', 'Menü öffnen'), glossary: { de: { account: 'Konto', settings: 'Einstellungen' } },
    })
    expect(findings.find(hit => hit.check === 'glossary')).toEqual({
      check: 'glossary', disposition: 'report', certainty: 'certain',
      message: '"account" should be "Konto"; "settings" should be "Einstellungen"', retryHint: 'use the glossary terms',
      reason: 'glossary: "account" should be "Konto"; "settings" should be "Einstellungen"; use the glossary terms',
    })
  })

  it('uses stored bytes for QA and token-free text for admission when comparing encoding damage', () => {
    const broken = 'Hallo \uFFFD'
    const base = input('Hello', broken)
    const qaOnly = { ...base, source: { plain: broken, raw: 'Hello' } }
    const admissionOnly = { ...base, source: { raw: broken, plain: 'Hello' } }
    const encoding = (stage: 'qa' | 'admission', sample: CheckInput) =>
      runChecks(stage, sample).filter(hit => hit.check === 'encoding').map(hit => hit.retryHint)
    expect(encoding('qa', qaOnly)).toEqual(['write every character as proper Unicode text'])
    expect(encoding('admission', qaOnly)).toEqual([])
    expect(encoding('qa', admissionOnly)).toEqual([])
    expect(encoding('admission', admissionOnly)).toEqual(['write every character as proper Unicode text'])
  })

  it('includes a corrective action and omits unset severity for ordinary QA findings', () => {
    const result = runChecks('qa', input('abcdefghij', 'ab'))
    expect(result).toEqual([{
      check: 'length', certainty: 'certain', disposition: 'report', message: 'length ratio 0.20 outside 0.3 to 3',
      retryHint: 'translate the whole text and nothing more', reason: 'length: length ratio 0.20 outside 0.3 to 3; translate the whole text and nothing more',
    }])
    expect(result[0]).not.toHaveProperty('severity')
  })
})
