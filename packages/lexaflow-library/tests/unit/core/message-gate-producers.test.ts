import { describe, expect, it } from 'vitest'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { validateCandidateGroup } from '../../../src/core/message-gate.js'
import { buildRuntimeGroups } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import type { MessagePolicy } from '../../../src/types/message-gate.js'

function validate(source: string, candidate: string, policy: MessagePolicy = {}, locale = 'de', outputFormat: 'vue-i18n' | 'nuxt-i18n' | 'i18next' = 'vue-i18n') {
  const catalog = buildSourceCatalog({ message: source }, { file: '/project/source.en.json', namespace: '' })
  const group = buildRuntimeGroups(catalog.entries, new Map([[catalog.file, catalog.tree]]), {
    ...buildDefaultConfig(), sourceLocale: 'en', targetLocales: [locale], outputFormat,
  })[0]
  if (!group) throw new Error('Missing test group')
  return validateCandidateGroup(group, candidate, policy)
}

describe('producer-aware generated text guards', () => {
  it.each(['translation', 'review'] satisfies MessagePolicy['producer'][])('guards generated %s text, including info severity', (producer) => {
    for (const severity of ['error', 'warning', 'info'] as const) {
      expect(validate('The café', 'Das CafĂŠ', { producer, qa: { severity: { encoding: severity } } }).diagnostics)
        .toContainEqual(expect.objectContaining({ code: 'MESSAGE_ENCODING_INVALID', severity: 'error' }))
      expect(validate('A pear', 'Eine Birne 梨', { producer, qa: { severity: { script: severity } } }).diagnostics)
        .toContainEqual(expect.objectContaining({ code: 'MESSAGE_SCRIPT_INVALID', severity: 'error' }))
    }
  })

  it('disables each guard only with off, preserving mandatory structure', () => {
    expect(validate('The café', 'Das CafĂŠ', { qa: { severity: { encoding: 'off' } } }).accepted).toBe(true)
    expect(validate('A pear', 'Eine Birne 梨', { qa: { severity: { script: 'off' } } }).accepted).toBe(true)
    expect(validate('Hello {{name}}', 'Hallo 梨', { qa: { severity: { encoding: 'off', script: 'off' } } }).accepted).toBe(false)
  })

  it.each(['raw', 'source', 'adopt', 'import', 'existing', 'review-confirmation'] satisfies MessagePolicy['producer'][])(
    'keeps %s inspection structural', (producer) => {
      expect(validate('A pear', 'Birne 梨 CafĂŠ', { producer }).accepted).toBe(true)
      expect(validate('Hello {{name}}', 'Birne 梨 CafĂŠ', { producer }).accepted).toBe(false)
    },
  )

  it('retains detector confidence and authored-source exemptions', () => {
    expect(validate('The café', 'Das CafĂŠ').accepted).toBe(false)
    expect(validate('Тихий доРјик', 'Тихий доРјик', {}, 'ru').accepted).toBe(true)
    expect(validate('Some text', 'ЗАМІРІРІ', {}, 'uk').accepted).toBe(true)
    expect(validate('Some text', 'приРІет', {}, 'ru').accepted).toBe(true)
    expect(validate('Give', 'Р”Р°Р№', {}, 'ru').accepted).toBe(false)
    expect(validate('Once more', 'ÎNCĂ\u00A0O DATĂ', {}, 'ro').accepted).toBe(true)
    expect(validate('A pear', 'Birne 京都').accepted).toBe(false)
    expect(validate('Kyoto (京都)', 'Kioto (京都)').accepted).toBe(true)
    expect(validate('Chest AxBxC', 'Сундук ЛxМxН', {}, 'ru').accepted).toBe(true)
  })

  it('uses exact locale plus wildcard allow entries and preserves allowance case', () => {
    const policy: MessagePolicy = { qa: { script: { allow: { '*': ['梨'], de: ['α'] } } } }
    expect(validate('Pear angle', 'Birne 梨 α', policy).accepted).toBe(true)
    expect(validate('Pear angle', 'Birne 梨 Α', policy).accepted).toBe(false)
    expect(validate('Pear angle', 'Poire 梨 α', policy, 'fr').accepted).toBe(false)
  })

  it('ignores protected literals, linked keys and markup attributes', () => {
    expect(validate("Hello {'梨 CafĂŠ'}", "Hallo {'梨 CafĂŠ'}").accepted).toBe(true)
    expect(validate("Hello @:{'梨.CafĂŠ'}", "Hallo @:{'梨.CafĂŠ'}").accepted).toBe(true)
    expect(validate('<span title="梨 CafĂŠ">Hello</span>', '<span title="梨 CafĂŠ">Hallo</span>').accepted).toBe(true)
    expect(validate('<span>Hello</span>', '<span>Hallo 梨</span>').accepted).toBe(false)
  })

  it.each(['nuxt-i18n', 'i18next'] as const)('enforces guards after %s rendering', (format) => {
    const source = 'Hello {{name}}'
    const token = format === 'i18next' ? '{{name}}' : '{name}'
    expect(validate(source, `Hallo ${token} 梨`, {}, 'de', format).accepted).toBe(false)
    expect(validate(source, `Hallo ${token} 梨`, { producer: 'existing' }, 'de', format).accepted).toBe(true)
  })

  it.each(['', ' ', '\n\t'])('keeps exact authored standalone blank %j valid', (source) => {
    expect(validate(source, source).accepted).toBe(true)
  })
})
