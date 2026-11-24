import { describe, expect, it } from 'vitest'
import { ZodError } from 'zod'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import { buildRuntimeGroups, groupInputHash } from '../../../src/core/runtime-groups.js'
import { QA_CHECKS } from '../../../src/types/qa.js'
import { DEFAULT_SEVERITY } from '../../../src/core/qa.js'
import { acceptedGroupChecks, REVIEW_CHECK_REVISION, reviewPolicyHash, withAcceptedGroupChecks } from '../../../src/lock/review-policy.js'
import type { AiConfig } from '../../../src/types/config.js'
import type { TargetState } from '../../../src/lock/v8-schema.js'
import { TargetStateSchema } from '../../../src/lock/v8-schema.js'
import { emptyGroupLock, parseGroupLock, serializeGroupLock, withGroupTarget } from '../../../src/lock/v8-codec.js'
import { createGroupId } from '../../../src/utils/identity.js'
import { testConfig } from '../../support/config.js'

const target: TargetState = { valueHash: 'a'.repeat(64), inputHash: 'b'.repeat(64), origin: 'machine' }
const context = { valueHash: target.valueHash, inputHash: target.inputHash, policyHash: reviewPolicyHash({}), structurallyValid: true }

describe('group review policy', () => {
  it('keeps the hash of a policy without the quotes and invisible checks, which count only at another severity', () => {
    expect(reviewPolicyHash({ qa: { severity: { quotes: 'warning', invisible: 'warning' } } })).toBe(reviewPolicyHash({}))
    expect(reviewPolicyHash({ qa: { severity: { invisible: 'off' } } })).not.toBe(reviewPolicyHash({}))
    expect(reviewPolicyHash({ qa: { severity: { quotes: 'error' } } })).not.toBe(reviewPolicyHash({}))
    expect(reviewPolicyHash({ reviewMeaning: false })).toBe(reviewPolicyHash({}))
    // Hashes of 0.8.7: review memory recorded then stays valid
    expect(reviewPolicyHash({})).toBe('b342d9c0976fdc04af6ead85f74fd94f826fb8adf1d5065a81e79f069de617c6')
    expect(reviewPolicyHash({ qa: { severity: { encoding: 'off' } }, glossary: { a: 'b' } })).toBe('eebdea81fda8426a84122f01482eefbb5e4a45092f49e9efd47d2656074a8342')
  })

  it('hashes canonical resolved policy and all QA checks', () => {
    expect(QA_CHECKS).toHaveLength(23)
    expect(reviewPolicyHash({ glossary: { b: 'B', a: 'A' } })).toBe(reviewPolicyHash({ glossary: { a: 'A', b: 'B' } }))
    expect(reviewPolicyHash({})).toBe(reviewPolicyHash({
      qa: { severity: DEFAULT_SEVERITY, script: { allow: [] }, pluralForms: { minLengthRatio: 0.4 }, leftover: { minLength: 5, ignore: [] },
        inconsistent: { minOccurrences: 3 }, unchanged: { internationalShare: 0.5 }, unchangedAllowlist: [], lengthRatio: { min: 0.3, max: 3 } },
    }))
    for (const check of QA_CHECKS) {
      expect(reviewPolicyHash({ qa: { severity: { [check]: 'off' } } })).not.toBe(context.policyHash)
    }
  })

  it.each([
    { glossary: { Hallo: 'Hello' } }, { customInstructions: ['Use short sentences'] }, { formality: 'less' },
    { reviewMeaning: true }, { checkRevision: '1' }, { qa: { pluralForms: { minLengthRatio: 0.7 } } },
    { qa: { lengthRatio: { min: 0.4, max: 2 } } }, { qa: { unchangedAllowlist: ['Brand'] } },
    { qa: { leftover: { ignore: ['Brand'] } } }, { qa: { unchanged: { internationalShare: 0.7 } } },
    { qa: { inconsistent: { minOccurrences: 5 } } },
    { qa: { script: { allow: ['Brand'] } } },
    { qa: { script: { allow: { '*': ['Brand'], en: ['Name'] } } } },
  ])('invalidates policy for semantic changes %#', (policy) => {
    expect(reviewPolicyHash(policy)).not.toBe(context.policyHash)
    const reviewed = withAcceptedGroupChecks(target, context, ['glossary', 'plural-forms'])
    expect([...acceptedGroupChecks(reviewed, { ...context, policyHash: reviewPolicyHash(policy) })]).toEqual([])
    expect(reviewed.inputHash).toBe(target.inputHash)
  })

  it('excludes provider, model, host paths and validation-only hints', () => {
    expect(reviewPolicyHash({ cwd: '/elsewhere', outputDir: '/out', provider: 'anthropic', model: 'new',
      validation: { htmlMessages: 'reject', linkFallbackLocales: { en: ['de'] } } })).toBe(context.policyHash)
  })

  it('retains prototype-like glossary terms in the policy hash', () => {
    expect(reviewPolicyHash({ glossary: JSON.parse('{"__proto__":"translation"}') })).not.toBe(context.policyHash)
    expect(() => reviewPolicyHash({ glossary: JSON.parse('{"__proto__":2}') })).toThrow()
  })

  it('normalizes term notes with the shared AI schema', () => {
    expect(REVIEW_CHECK_REVISION).toBe('6')
    expect(reviewPolicyHash({ termNotes: {} })).toBe(context.policyHash)
    expect(reviewPolicyHash({ termNotes: { paper: ' Product material ' } }))
      .toBe(reviewPolicyHash({ termNotes: { paper: { note: 'Product material' } } }))
    expect(reviewPolicyHash({ termNotes: { paper: { note: ' Material ', forms: [' papers ', '*sheet'] }, fold: 'Action' } }))
      .toBe(reviewPolicyHash({ termNotes: { fold: { note: 'Action' }, paper: { note: 'Material', forms: ['papers', '*sheet'] } } }))
  })

  it.each([
    { paper: { note: 'A document', forms: ['papers'] } },
    { paper: { note: 'Material', forms: ['sheet'] } },
    { paper: { note: 'Material' } },
  ])('invalidates accepted findings after a note or form edit %#', (termNotes) => {
    const original = { ...context, policyHash: reviewPolicyHash({ termNotes: { paper: { note: 'Material', forms: ['papers'] } } }) }
    const reviewed = withAcceptedGroupChecks(target, original, ['glossary', 'encoding'])
    expect([...acceptedGroupChecks(reviewed, original)]).toEqual(['encoding', 'glossary'])
    expect([...acceptedGroupChecks(reviewed, { ...original, policyHash: reviewPolicyHash({ termNotes }) })]).toEqual([])
    expect(reviewed.valueHash).toBe(target.valueHash)
    expect(reviewed.inputHash).toBe(target.inputHash)
  })

  it('retains own prototype-like term notes and rejects inherited records', () => {
    for (const term of ['__proto__', 'constructor', 'toString']) {
      const termNotes: unknown = JSON.parse(`{"${term}":"Meaning"}`)
      expect(reviewPolicyHash({ termNotes })).not.toBe(context.policyHash)
    }
    expect(() => reviewPolicyHash({ termNotes: JSON.parse('{"__proto__":2}') })).toThrow()
    expect(reviewPolicyHash({ termNotes: Object.assign(Object.create(null), { paper: 'Meaning' }) }))
      .toBe(reviewPolicyHash({ termNotes: { paper: 'Meaning' } }))
    expect(() => reviewPolicyHash({ termNotes: Object.create({ paper: 'Inherited' }) })).toThrow()
  })

  it.each([
    null, [], 'Meaning',
    { paper: '' }, { paper: 'x'.repeat(201) }, { ' ': 'Meaning' },
    { paper: { note: 'Meaning', extra: true } }, { paper: { note: 'Meaning', forms: ['*sheet*'] } },
    { paper: { note: 'Meaning', forms: Array.from({ length: 21 }, () => 'sheet') } },
  ])('rejects malformed term notes with shared schema validation %#', (termNotes) => {
    expect(() => reviewPolicyHash({ termNotes })).toThrow()
  })

  it('keeps input hashes portable and independent of review policy', () => {
    function input(file: string, outputDir: string, policyRatio: number, scriptAllow: string[], termNotes: AiConfig['termNotes'], model: string) {
      const catalog = buildSourceCatalog({ page: { $one: 'Eine Seite', $other: 'Viele Seiten', $context: 'Page count' } }, { file, namespace: 'app' })
      const config = testConfig({ sourceLocale: 'de', targetLocales: ['en'], outputDir, ai: { termNotes, model },
        qa: { pluralForms: { minLengthRatio: policyRatio }, script: { allow: scriptAllow } } })
      return buildRuntimeGroups(catalog.entries, new Map([[file, catalog.tree]]), config).map(groupInputHash)
    }
    const original = input('/first/source.json', '/first/output', 0.4, [], {}, 'first')
    for (const termNotes of [{ paper: { note: 'Material' } }, { paper: { note: 'Document', forms: ['sheets'] } }]) {
      expect(input('/other/source.json', '/other/output', 0.8, ['Brand'], termNotes, 'other')).toEqual(original)
    }
  })

  it('preserves script allowance case and canonicalizes locale map keys', () => {
    expect(reviewPolicyHash({ qa: { script: { allow: ['A'] } } }))
      .not.toBe(reviewPolicyHash({ qa: { script: { allow: ['a'] } } }))
    expect(reviewPolicyHash({ qa: { script: { allow: { '*': ['A'], en: ['B'] } } } }))
      .toBe(reviewPolicyHash({ qa: { script: { allow: { en: ['B'], '*': ['A'] } } } }))
    for (const allow of [{ '*': ['a'], en: ['B'] }, { '*': ['A'], en: ['b'] }]) {
      expect(reviewPolicyHash({ qa: { script: { allow } } }))
        .not.toBe(reviewPolicyHash({ qa: { script: { allow: { '*': ['A'], en: ['B'] } } } }))
    }
  })

  it('roundtrips script acceptance and invalidates it after allowance or encoding revision changes', () => {
    const id = createGroupId('app', ['title'])
    const reviewed = withAcceptedGroupChecks(target, context, ['script', 'encoding'])
    const lock = withGroupTarget(emptyGroupLock(), id, 'en', reviewed)
    const stored = parseGroupLock(serializeGroupLock(lock), 'lock.json').groups[id]?.targets.en
    expect([...acceptedGroupChecks(stored, context)]).toEqual(['encoding', 'script'])
    expect([...acceptedGroupChecks(stored, { ...context, policyHash: reviewPolicyHash({ qa: { script: { allow: ['A'] } } }) })]).toEqual([])
    expect([...acceptedGroupChecks(stored, { ...context, policyHash: reviewPolicyHash({ checkRevision: '1' }) })]).toEqual([])
    expect(stored?.inputHash).toBe(target.inputHash)
  })

  it('accepts selected checks only against matching current value, source and policy', () => {
    const reviewed = withAcceptedGroupChecks(target, context, ['plural-forms', 'glossary'])
    expect([...acceptedGroupChecks(reviewed, context)]).toEqual(['glossary', 'plural-forms'])
    expect([...acceptedGroupChecks(undefined, context)]).toEqual([])
    for (const changed of [
      { ...context, inputHash: 'c'.repeat(64) }, { ...context, valueHash: 'c'.repeat(64) },
      { ...context, policyHash: 'c'.repeat(64) }, { ...context, structurallyValid: false },
    ]) expect([...acceptedGroupChecks(reviewed, changed)]).toEqual([])
    expect(target).not.toHaveProperty('reviewed')
    expect(() => withAcceptedGroupChecks(target, { ...context, structurallyValid: false }, ['empty'])).toThrow('structurally valid')
    expect(() => withAcceptedGroupChecks(target, { ...context, inputHash: 'c'.repeat(64) }, ['empty'])).toThrow('current input')
  })

  it('unions checks only for the exact acceptance context', () => {
    const first = withAcceptedGroupChecks(target, context, ['glossary'])
    expect(withAcceptedGroupChecks(first, context, ['plural-forms']).reviewed?.checks).toEqual(['glossary', 'plural-forms'])
    const changed = { ...context, policyHash: 'c'.repeat(64) }
    expect(withAcceptedGroupChecks(first, changed, ['plural-forms']).reviewed?.checks).toEqual(['plural-forms'])
    expect(withAcceptedGroupChecks(first, changed, [])).not.toHaveProperty('reviewed')
    expect(withAcceptedGroupChecks(first, context, []).reviewed?.checks).toEqual(['glossary'])
    const wrongMemory = { ...first, reviewed: { valueHash: 'c'.repeat(64), policyHash: context.policyHash, checks: ['glossary'] } }
    expect([...acceptedGroupChecks(TargetStateSchema.parse(wrongMemory), context)]).toEqual([])
  })

  it('stores earlier and later checks in one stable order without duplicates', () => {
    const before = withAcceptedGroupChecks(target, context, ['script', 'glossary'])
    const after = withAcceptedGroupChecks(before, context, ['script', 'encoding'])
    expect(after.reviewed?.checks).toEqual(['encoding', 'glossary', 'script'])
    expect(before.reviewed?.checks).toEqual(['glossary', 'script'])
  })

  it('validates policy settings instead of hashing malformed values', () => {
    for (const ratio of [0, -1, 2]) expect(() => reviewPolicyHash({ qa: { pluralForms: { minLengthRatio: ratio } } })).toThrow()
    expect(() => reviewPolicyHash({ glossary: { term: 1 } })).toThrow()
    expect(() => reviewPolicyHash({ glossary: ['term', 'Begriff'] })).toThrow()
    expect(() => reviewPolicyHash({ glossary: new Map([['term', 'Begriff']]) })).toThrow()
    expect(() => reviewPolicyHash({ glossary: null })).toThrow(ZodError)
    expect(reviewPolicyHash({ glossary: Object.create(null) })).toBe(reviewPolicyHash({}))
  })

  it('refuses accepted checks once the recorded value no longer matches, even with matching memory', () => {
    const reviewed = withAcceptedGroupChecks(target, context, ['glossary'])
    const changed = { ...context, valueHash: 'c'.repeat(64) }
    const staleValue = TargetStateSchema.parse({ ...reviewed, reviewed: { ...reviewed.reviewed, valueHash: changed.valueHash } })
    expect([...acceptedGroupChecks(staleValue, changed)]).toEqual([])
    expect(() => withAcceptedGroupChecks(target, changed, ['glossary'])).toThrow('recorded value')
  })
})
