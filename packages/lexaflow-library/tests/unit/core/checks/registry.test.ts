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
})
