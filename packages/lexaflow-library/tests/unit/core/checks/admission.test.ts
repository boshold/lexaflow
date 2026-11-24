import { describe, expect, it } from 'vitest'
import { buildDefaultConfig } from '../../../../src/config/defaults.js'
import { admitCandidate, restoreMemberAnswer } from '../../../../src/core/checks/admission.js'
import { generatedValuePolicy } from '../../../../src/core/grouped-pipeline.js'
import { renderGroupedMessage } from '../../../../src/emitters/grouped.js'
import { validateCandidateGroup } from '../../../../src/core/message-gate.js'
import { buildRuntimeGroups } from '../../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../../src/core/source-catalog.js'
import type { LexaflowConfig } from '../../../../src/types/config.js'
import type { RuntimeGroup } from '../../../../src/types/runtime-group.js'

function group(value: Record<string, string> | string, targetLocale = 'de', change?: (config: LexaflowConfig) => void): RuntimeGroup {
  const config: LexaflowConfig = { ...buildDefaultConfig(), sourceLocale: 'en', targetLocales: [targetLocale], outputFormat: 'vue-i18n', outputDir: '/project/output' }
  change?.(config)
  const parsed = buildSourceCatalog({ message: value }, { file: '/project/source.en.json', namespace: '' })
  const result = buildRuntimeGroups(parsed.entries, new Map([[parsed.file, parsed.tree]]), config)[0]
  if (!result) throw new Error('Missing test group')
  return result
}
const admit = (input: RuntimeGroup, answer: string, policy?: Parameters<typeof admitCandidate>[0]['policy']) =>
  admitCandidate({ group: input, answers: new Map(input.members.map(member => [member.id, answer])), ...(policy && { policy }) })

describe('admitCandidate', () => {
  it('refuses a ja linked-message candidate with the code the write gate refuses it with', () => {
    const input = group('I agree to @:legal.terms and @:legal.privacy', 'ja')
    const policy = generatedValuePolicy({ ...buildDefaultConfig(), sourceLocale: 'en', targetLocales: ['ja'], outputFormat: 'vue-i18n', outputDir: '/project/output' })
    const member = input.members[0]
    if (!member) throw new Error('Missing member')
    for (const answer of ['@:legal.termsと@:legal.privacyに同意します', '<x id="1">@:legal.terms</x>と@:legal.privacyに同意します', '<x id="1">@:legal.terms</x>と<x id="2">@:legal.privacy</x>に同意します{']) {
      const gate = validateCandidateGroup(input, renderGroupedMessage(input, new Map([[member.id, restoreMemberAnswer(input, member, answer)]])), policy)
      const admitted = admit(input, answer, policy)
      expect(gate.accepted).toBe(false)
      if (admitted.ok) throw new Error(`admitted ${answer}`)
      expect(admitted.failures.map(failure => failure.code)).toEqual(expect.arrayContaining(gate.diagnostics.filter(item => item.severity === 'error').map(item => item.code)))
    }
  })

  it('admits a valid answer with its restored value', () => {
    expect(admit(group('Hello {{name}}, mail a@b.test'), 'Hallo <x id="1">name</x>, Mail a@b.test')).toEqual({ ok: true, value: "Hallo {name}, Mail a{'@'}b.test" })
  })

  it('admits the ja answer with links fused to the following text in the brace form', () => {
    const input = group('I agree to @:legal.terms and @:legal.privacy', 'ja')
    expect(admit(input, '<x id="1">@:legal.terms</x>と<x id="2">@:legal.privacy</x>に同意します'))
      .toEqual({ ok: true, value: "@:{'legal.terms'}と@:{'legal.privacy'}に同意します" })
  })

  it('refuses everything the write gate refuses, with a reason fit as retry feedback', () => {
    const input = group('Hello {{name}}')
    const cases = ['Hallo', 'Hallo <x id="1">name</x> <x id="1">name</x>', '<b>Hallo</b> <x id="1">name</x>', '  ']
    for (const answer of cases) {
      const result = admit(input, answer, { qa: {}, htmlMessages: 'reject' })
      expect(result).toMatchObject({ ok: false, disposition: 'retry' })
      if (result.ok) throw new Error('admitted')
      expect(result.reason).toMatch(/; (keep|add|write)/)
    }
    expect(admit(input, 'Hallo <x id="1">name</x>', { qa: {}, htmlMessages: 'reject' }).ok).toBe(true)
  })

  it('never admits a candidate the gate refuses (corpus invariant)', () => {
    const input = group('Save {{count}} files @:common.ok')
    const answers = ['Speichere <x id="1">count</x> Dateien <x id="2">@:common.ok</x>', 'Speichere <x id="1">count</x> Dateien',
      'Speichere <x id="1">count</x> | Dateien <x id="2">@:common.ok</x>', 'Speichere � <x id="1">count</x> <x id="2">@:common.ok</x>',
      'Speichere <x id="1">count</x> Dateien <x id="2">@:common.ok</x>stand']
    for (const answer of answers) {
      const result = admit(input, answer)
      if (!result.ok || result.value === undefined) continue
      expect(validateCandidateGroup(input, result.value, { producer: 'translation', qa: {} }).accepted).toBe(true)
    }
  })

  it('reports admission-only text checks (quotes) and blocks on an invalid source', () => {
    expect(admit(group('Hello'), 'Hallo "Welt')).toMatchObject({ ok: false, code: 'quotes', disposition: 'retry' })
    const result = admit(group('Hello'), 'Hallo', { qa: {}, linkSnapshot: { locale: 'de', ownedKeys: [['x', -1]] } })
    expect(result).toMatchObject({ ok: false, code: 'MESSAGE_INPUT_INVALID', disposition: 'block' })
  })

  it('restores i18next answers without Vue literal escaping', () => {
    const input = group('Mail a@b.test {{name}}', 'de', config => { config.outputFormat = 'i18next' })
    expect(admit(input, 'Mail a@b.test <x id="1">name</x>')).toEqual({ ok: true, value: 'Mail a@b.test {{name}}' })
  })

  it('uses translation write guards by default for text hidden in a token', () => {
    expect(admit(group('Open the folder'), 'Öffne <x id="1">東京</x>')).toMatchObject({ ok: false, code: 'MESSAGE_SCRIPT_INVALID' })
  })

  it('keeps the review script policy after restoring tokens', () => {
    const input = group('Open the folder')
    const answer = 'Öffne <x id="1">東京</x>'
    expect(admit(input, answer, { producer: 'review', qa: { severity: { script: 'off' } } })).toEqual({ ok: true, value: 'Öffne 東京' })
    expect(admit(input, answer, { producer: 'review' })).toMatchObject({ ok: false, code: 'MESSAGE_SCRIPT_INVALID' })
  })

  it('admits HTML with an explicit allow policy and a write gate advisory', () => {
    const input = group('Hello')
    expect(admit(input, '<b>Hallo</b>', { htmlMessages: 'allow' })).toEqual({ ok: true, value: '<b>Hallo</b>' })
    expect(admit(input, '<b>Hallo</b>', { htmlMessages: 'reject' })).toMatchObject({ ok: false, code: 'HTML_MESSAGE_REJECTED' })
  })

  it.each([['vue-i18n', '{name}'], ['i18next', '{{  name  }}']] as const)('restores placeholder spacing from the source syntax of %s', (format, expected) => {
    const input = group("Keep {'{{  name  }}'} {{name}}", 'de', config => { config.outputFormat = format })
    const result = restoreMemberAnswer(input, input.members[0]!, '<x id="2">name</x>')
    expect(result).toBe(expected)
  })

  it('checks visible quotes according to the output format', () => {
    const literal = `{'"'}`
    const source = `Insert ${literal}`
    const vue = group(source)
    expect(admit(vue, `Einfügen "<x id="1">${literal}</x>`)).toMatchObject({ ok: false, code: 'quotes' })
    const i18next = group(source, 'de', config => { config.outputFormat = 'i18next' })
    const candidate = `Einfügen ${literal}`
    expect(admit(i18next, candidate)).toEqual({ ok: true, value: candidate })
  })

  it('checks answered members of a plural group but runs the gate only once every member is answered', () => {
    const input = group({ $one: 'One file', $other: '{{count}} files' })
    const [one, other] = input.members
    if (!one || !other) throw new Error('Missing members')
    expect(admitCandidate({ group: input, answers: new Map([[one.id, 'Eine Datei']]) })).toStrictEqual({ ok: true })
    expect(admitCandidate({ group: input, answers: new Map([[other.id, 'Dateien "x']]) }))
      .toMatchObject({ ok: false, code: 'quotes', failures: [{ code: 'quotes', disposition: 'retry', memberId: other.id }] })
    expect(admitCandidate({ group: input, answers: new Map([[one.id, 'Eine Datei'], [other.id, '<x id="1">count</x> Dateien']]) }))
      .toEqual({ ok: true, value: 'Eine Datei | {count} Dateien' })
  })

  it('joins distinct failure reasons and keeps each failure retryable', () => {
    const result = admit(group('Hello {{name}}'), 'Hallo "Welt')
    if (result.ok) throw new Error('admitted')
    expect(result.failures.map(failure => [failure.code, failure.disposition])).toEqual([['quotes', 'retry'], ['MESSAGE_PLACEHOLDERS_INVALID', 'retry']])
    expect(result.reason).toBe(result.failures.map(failure => failure.reason).join('; '))
  })

  it('reports a text check once when the gate refuses the same text guard', () => {
    const result = admit(group('Open the door'), 'Ã–ffne die TÃ¼r')
    if (result.ok) throw new Error('admitted')
    expect(result.failures.map(failure => failure.code)).toEqual(['encoding'])
  })

  it('blocks when any failure blocks, even after a retryable one', () => {
    const input = group({ $one: 'One file', $other: ' ' })
    const [one, other] = input.members
    if (!one || !other) throw new Error('Missing members')
    const result = admitCandidate({ group: input, answers: new Map([[one.id, 'Eine "Datei'], [other.id, 'Dateien']]) })
    expect(result).toMatchObject({ ok: false, code: 'quotes', disposition: 'block' })
  })

  it('uses the gate message as the reason when no retry hint exists', () => {
    const result = admit(group('Hello'), 'Hallo', { qa: {}, linkSnapshot: { locale: 'de', ownedKeys: [['x', -1]] } })
    expect(result).toMatchObject({ ok: false, reason: 'Invalid runtime group, message policy or candidate' })
  })
})
