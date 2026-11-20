import { describe, expect, it } from 'vitest'
import { verifyItem } from '../../../src/adapters/ai/verify.js'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { validateCandidateGroup } from '../../../src/core/message-gate.js'
import { checkValue, type QaValueContext } from '../../../src/core/qa.js'
import { buildRuntimeGroups, buildSourceRuntimeGroups } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import { isSpaceLiteral } from '../../../src/core/tokenizer.js'
import { finalizeGroupedMessage, pipeFormEdges, renderSourceGroupedMessage } from '../../../src/emitters/grouped.js'
import { VueI18nEmitter } from '../../../src/emitters/vue-i18n.js'
import type { LexaflowConfig } from '../../../src/types/config.js'
import type { RuntimeGroup } from '../../../src/types/runtime-group.js'
import { testEntry } from '../../support/entry.js'

function group(value: unknown, locale = 'en', changes: (config: LexaflowConfig) => void = () => {}, source = false): RuntimeGroup {
  const config: LexaflowConfig = { ...buildDefaultConfig(), sourceLocale: 'de', targetLocales: [locale], outputDir: '/project/out',
    interpolation: { prefix: '{', suffix: '}' } }
  config.output.pipePlurals = 'cldr'
  changes(config)
  const catalog = buildSourceCatalog({ label: value }, { namespace: '', file: '/project/source.json' })
  const trees = new Map([[catalog.file, catalog.tree]])
  const result = (source ? buildSourceRuntimeGroups : buildRuntimeGroups)(catalog.entries, trees, config)[0]
  if (!result) throw new Error('Missing group')
  return result
}

describe('plural form edge spaces', () => {
  it('recognises space-only literals', () => {
    expect([isSpaceLiteral("{' '}"), isSpaceLiteral("{'  '}"), isSpaceLiteral("{'@'}"), isSpaceLiteral("{''}"), isSpaceLiteral(' ')]).toEqual([true, true, false, false, false])
  })

  it('takes edges from structured members, a one-form source, and the outer ends of a pipe source', () => {
    expect(pipeFormEdges(group({ $one: 'Anhang: ', $other: ' Anhänge' }))).toEqual([{ lead: '', trail: ' ' }, { lead: ' ', trail: '' }])
    expect(pipeFormEdges(group('{count} Anhänge: ', 'cs'))).toEqual(Array.from({ length: 3 }, () => ({ lead: '', trail: ' ' })))
    expect(pipeFormEdges(group(' Datei  | Dateien '))).toEqual([{ lead: ' ', trail: '' }, { lead: '', trail: ' ' }])
    expect(pipeFormEdges(group({ $one: 'A ', $other: 'B ' }, 'en', config => { config.outputFormat = 'i18next' }))).toBeUndefined()
  })

  it('writes inner edges as literals after collapsing equal count forms', () => {
    const counted = group('{count} Anhänge: ')
    expect(finalizeGroupedMessage(counted, '{count} files | {count} files')).toBe('{count} files')
    expect(finalizeGroupedMessage(counted, '{count} file | {count} files')).toBe("{count} file{' '} | {count} files ")
    const structured = group({ $one: 'Datei', $other: 'Dateien' })
    expect(finalizeGroupedMessage(structured, 'File|Files')).toBe('File|Files')
  })

  it('is idempotent when a form already carries its space literal', () => {
    const counted = group('{count} Anhänge: ')
    const once = finalizeGroupedMessage(counted, '{count} file | {count} files')
    expect(finalizeGroupedMessage(counted, once)).toBe(once)
    expect(finalizeGroupedMessage(counted, "{count} file{' '} | {count} files ")).toBe("{count} file{' '} | {count} files ")
    expect(finalizeGroupedMessage(counted, "{count} file {' '}{'  '} | {count} files{' '}")).toBe("{count} file{' '} | {count} files ")
    const structured = group({ $one: 'Datei: ', $other: 'Dateien: ' })
    expect(finalizeGroupedMessage(structured, "File:{' '} | Files: ")).toBe("File:{' '} | Files: ")
  })

  it('counts a space literal at an inner edge of a pipe source as that form edge', () => {
    const literal = group("Datei:{' '} | {' '}Dateien")
    expect(pipeFormEdges(literal)).toEqual([{ lead: '', trail: ' ' }, { lead: ' ', trail: '' }])
    expect(finalizeGroupedMessage(literal, 'File: | Files')).toBe("File:{' '} | {' '}Files")
    expect(finalizeGroupedMessage(literal, "File:{' '} | {' '}Files")).toBe("File:{' '} | {' '}Files")
    const warnings = (value: string) => validateCandidateGroup(literal, value, { producer: 'adopt' }).diagnostics.filter(item => item.code === 'MESSAGE_EDGE_WHITESPACE').map(item => item.form)
    expect(warnings("File:{' '} | {' '}Files")).toEqual([])
    expect(warnings('File: | Files')).toEqual([0])
    expect(validateCandidateGroup(literal, 'File: | Files', { producer: 'adopt' }).accepted).toBe(true)
    expect(pipeFormEdges(group('Datei:  |  Dateien'))).toEqual([{ lead: '', trail: '' }, { lead: '', trail: '' }])
  })

  it('renders the source with literals for target groups but keeps the source-locale one-form value', () => {
    expect(renderSourceGroupedMessage(group('{count} Anhänge: '))).toBe("{count} Anhänge:{' '} | {count} Anhänge: ")
    const sourceGroup = group('{count} Anhänge: ', 'de', () => {}, true)
    expect(sourceGroup.render.targetForms).toBe(1)
    expect(renderSourceGroupedMessage(sourceGroup)).toBe('{count} Anhänge: ')
    expect(renderSourceGroupedMessage(group({ $one: 'Anhang: ', $other: 'Anhänge: ' }, 'de', () => {}, true))).toBe("Anhang:{' '} | Anhänge: ")
  })

  it('accepts plain or literal edge spaces and warns only at edges the source has', () => {
    const target = group({ $one: 'Anhang: ', $other: 'Anhänge: ' })
    const check = (value: string) => validateCandidateGroup(target, value, { producer: 'adopt' })
    const warnings = (value: string) => check(value).diagnostics.filter(item => item.code === 'MESSAGE_EDGE_WHITESPACE').map(item => item.form)
    expect(check("Attachment:{' '} | Attachments: ").accepted).toBe(true)
    expect(warnings("Attachment:{' '} | Attachments: ")).toEqual([])
    expect(check('Attachment: | Attachments: ').accepted).toBe(true)
    expect(warnings('Attachment: | Attachments: ')).toEqual([0])
    const plain = group({ $one: 'Datei', $other: 'Dateien' })
    const plainWarnings = (value: string) => validateCandidateGroup(plain, value, { producer: 'adopt' }).diagnostics.filter(item => item.code === 'MESSAGE_EDGE_WHITESPACE')
    expect(plainWarnings('File | Files')).toEqual([])
    expect(plainWarnings('File  |  Files')).toEqual([])
    expect(warnings('Attachment:  | Attachments: ')).toEqual([0])
    expect(check('Attachment: | Attachments: ').diagnostics.find(item => item.code === 'MESSAGE_EDGE_WHITESPACE')).toMatchObject({ severity: 'warning', locale: 'en', key: 'label', form: 0 })
  })

  it('ignores space literals in qa and verifier literal parity', () => {
    const ctx: QaValueContext = { sourceLocale: 'de', targetLocale: 'en', sourceInterpolation: { prefix: '{', suffix: '}' },
      output: new VueI18nEmitter().getInterpolationConfig(), pipePlurals: 'source', glossary: {}, qa: {} }
    expect(checkValue(testEntry({ key: 'label', namespace: '', value: 'Anhang: | Anhänge: ' }), "Attachment:{' '} | Attachments: ", ctx)
      .filter(finding => finding.check === 'literal')).toEqual([])
    expect(checkValue(testEntry({ key: 'label', namespace: '', value: "Anhang:{' '} | Anhänge: " }), 'Attachment: | Attachments: ', ctx)
      .filter(finding => finding.check === 'literal')).toEqual([])
    expect(verifyItem({ source: 'Datei | Dateien', translation: "File{' '} | Files", interpolation: { prefix: '{', suffix: '}' }, protectVueI18nSyntax: true }).ok).toBe(true)
  })
})
