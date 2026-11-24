import { describe, expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { pluralProfileForGroup, validateCandidateGroup } from '../../../src/core/message-gate.js'
import { buildRuntimeGroups, buildSourceRuntimeGroups, groupInputHash } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import { renderSourceGroupedMessage } from '../../../src/emitters/grouped.js'
import { pluralRulesFor } from '../../../src/plural-rules.js'
import type { LexaflowConfig } from '../../../src/types/config.js'
import type { RuntimeGroup } from '../../../src/types/runtime-group.js'
import type { CandidateGateResult, MessagePolicy } from '../../../src/types/message-gate.js'

function group(input: unknown, change?: (config: LexaflowConfig) => void, sourceOutput = false): RuntimeGroup {
  const options: LexaflowConfig = { ...buildDefaultConfig(), sourceLocale: 'de', targetLocales: ['en'], outputFormat: 'vue-i18n', outputDir: '/project/output' }
  const parsed = buildSourceCatalog({ message: input }, { file: '/project/source.de.json', namespace: '' })
  change?.(options)
  const build = sourceOutput ? buildSourceRuntimeGroups : buildRuntimeGroups
  const result = build(parsed.entries, new Map([[parsed.file, parsed.tree]]), options)[0]
  if (!result) throw new Error('Missing test group')
  return result
}

function codes(result: CandidateGateResult): string[] {
  return result.diagnostics.map(diagnostic => diagnostic.code)
}

function cldr(locale = 'en', decimals: 'last' | 'cldr' = 'cldr') {
  return (config: LexaflowConfig) => {
    config.targetLocales = [locale]
    config.output.pipePlurals = 'cldr'
    config.output.pluralDecimals = decimals
  }
}

describe('restored message gate', () => {
  it.each(['translation', 'review', 'adopt', 'import', 'raw', 'source'] satisfies MessagePolicy['producer'][])(
    'applies the same mandatory checks to %s', (producer) => {
      const input = group('Hello {{name}} and {{name}}')
      expect(validateCandidateGroup(input, 'Hallo {name} und {name}', { producer }).accepted).toBe(true)
      expect(codes(validateCandidateGroup(input, 'Hallo {name}', { producer }))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
    },
  )

  it('uses compiler syntax without executing generated message code', () => {
    const input = group('Hello {{name}}')
    expect(codes(validateCandidateGroup(input, 'Hello {name', {}))).toContain('MESSAGE_SYNTAX_INVALID')
    expect(codes(validateCandidateGroup(input, 'Hello @:', {}))).toContain('MESSAGE_SYNTAX_INVALID')
    expect(codes(validateCandidateGroup(input, 'Hello {}', {}))).toContain('MESSAGE_SYNTAX_INVALID')
  })

  it.each(['translation', 'review', 'adopt', 'import', 'raw', 'source'] satisfies MessagePolicy['producer'][])(
    'rejects compiler-dropped dangling braces for %s', producer => {
      const input = group('Hello')
      for (const candidate of ['Hello {', 'Hello { ', 'Hello {\n\t']) {
        expect(codes(validateCandidateGroup(input, candidate, { producer }))).toContain('MESSAGE_SYNTAX_INVALID')
      }
    },
  )

  it('preserves named/list multiplicity and rejects extra or renamed placeholders', () => {
    const input = group('{{0}} {{0}} {{name}}')
    expect(validateCandidateGroup(input, '{name} {0} {0}', {}).accepted).toBe(true)
    expect(codes(validateCandidateGroup(input, '{name} {0}', {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
    expect(codes(validateCandidateGroup(input, '{name} {0} {0} {extra}', {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
    expect(codes(validateCandidateGroup(input, '{person} {0} {0}', {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
  })

  it('keeps protected literal spelling and links by modifier and key', () => {
    const input = group("Use {'|'} {'@'} @.upper:{'product.name'}")
    const valid = "Nutze {'|'} {'@'} @.upper:{'product.name'}"
    expect(validateCandidateGroup(input, valid, {}).accepted).toBe(true)
    expect(codes(validateCandidateGroup(input, "Nutze {'|'} @.upper:{'product.name'}", {}))).toContain('MESSAGE_LITERALS_INVALID')
    expect(codes(validateCandidateGroup(input, "Nutze {'|'} {'@'} @.lower:{'product.name'}", {}))).toContain('MESSAGE_LINKS_INVALID')
    expect(codes(validateCandidateGroup(input, "Nutze {'|'} {'@'} @.upper:product.name", {}))).not.toContain('MESSAGE_LINKS_INVALID')
    expect(codes(validateCandidateGroup(input, "Nutze {'|'} {'@'} @.upper:product.title", {}))).toContain('MESSAGE_LINKS_INVALID')
  })

  it('restores configured source interpolation and escaped literals before comparison', () => {
    const input = group('Email a@b.test and {braces}, {{name}}')
    const value = "E-Mail a{'@'}b.test und {'{'}braces{'}'}, {name}"
    const result = validateCandidateGroup(input, value, {})
    expect(result.accepted).toBe(true)
    if (!result.accepted) throw new Error('Expected accepted message')
    const i18n = createI18n({ legacy: false, locale: 'en', messages: { en: { message: result.value } } })
    try { expect(i18n.global.t('message', { name: 'Ada' })).toBe('E-Mail a@b.test und {braces}, Ada') }
    finally { i18n.dispose() }
  })

  it.each(['', ' ', '\n\t'])('accepts exact authored standalone blank %j for every producer only', (value) => {
    const input = group(value)
    for (const producer of ['source', 'raw', 'adopt', 'translation'] satisfies MessagePolicy['producer'][]) {
      expect(validateCandidateGroup(input, value, { producer }).accepted).toBe(true)
    }
    expect(codes(validateCandidateGroup(input, `${value} `, {}))).toContain('MESSAGE_EMPTY')
    expect(codes(validateCandidateGroup(group('Text'), value, {}))).toContain('MESSAGE_EMPTY')
  })

  it('does not turn blank plural branches into standalone blank exceptions', () => {
    const input = group({ $one: '', $other: 'Other' })
    expect(codes(validateCandidateGroup(input, ' | Other', {}))).toContain('SOURCE_MESSAGE_INVALID')
    expect(codes(validateCandidateGroup(input, 'One | Other', {}))).toContain('SOURCE_MESSAGE_INVALID')
    const full = group({ $one: '', $other: '' })
    expect(validateCandidateGroup(full, '', {}).accepted).toBe(false)
    const explicit = group({ $one: "{''}", $other: 'Other' })
    expect(validateCandidateGroup(explicit, "{''} | Andere", {}).accepted).toBe(true)
  })

  it.each(['translation', 'raw', 'source', 'adopt', 'existing', 'review-confirmation'] satisfies MessagePolicy['producer'][])(
    'rejects blank plural source and candidate branches for %s', (producer) => {
      for (const source of [{ $one: ' ', $other: 'Other' }, { $other: '' }, ' | Other', 'One | ']) {
        const input = group(source)
        expect(codes(validateCandidateGroup(input, 'One | Other', { producer }))).toContain('SOURCE_MESSAGE_INVALID')
      }
      const valid = group({ $one: 'One', $other: 'Other' })
      expect(validateCandidateGroup(valid, ' | Other', { producer }).accepted).toBe(false)
      expect(validateCandidateGroup(valid, 'One | ', { producer }).accepted).toBe(false)
      expect(validateCandidateGroup(valid, '  |  ', { producer }).accepted).toBe(false)
      const i18next = group({ $other: '' }, config => { config.outputFormat = 'i18next' })
      expect(validateCandidateGroup(i18next, '', { producer }).accepted).toBe(false)
    },
  )

  it('never lets raw source bypass runtime syntax or target token preservation', () => {
    const input = group({ $raw: true, $value: 'Raw {{name}}' })
    expect(codes(validateCandidateGroup(input, '{name', { producer: 'raw' }))).toContain('MESSAGE_SYNTAX_INVALID')
    expect(codes(validateCandidateGroup(input, 'Raw', { producer: 'raw' }))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
  })

  it.each(['vue-i18n', 'nuxt-i18n'] as const)('does not repair malformed raw source for %s', outputFormat => {
    for (const value of ['Broken {', 'Broken }', 'Broken @:', "Broken {'unclosed}"]) {
      const input = group({ $raw: true, $value: value }, config => { config.outputFormat = outputFormat })
      const candidate = renderSourceGroupedMessage(input)
      expect(candidate).toBe(value)
      expect(codes(validateCandidateGroup(input, candidate, { producer: 'raw' }))).toContain('SOURCE_MESSAGE_INVALID')
    }
  })

  it('keeps valid raw literal braces and quoted links outside the dangling-brace guard', () => {
    for (const value of ["Literal {'{'} ", "Literal {'{ '} ", "Literal {'\\u007b'} ", "@:{'key{ '}"]) {
      const input = group({ $raw: true, $value: value })
      expect(renderSourceGroupedMessage(input)).toBe(value)
      expect(validateCandidateGroup(input, value, { producer: 'raw' }).accepted).toBe(true)
    }
  })

  it('defaults Nuxt HTML rejection and Vue allowance diagnostics without escaping', () => {
    const vue = group('<b>Hello {{name}}</b>')
    const nuxt = group('<b>Hello {{name}}</b>', config => { config.outputFormat = 'nuxt-i18n' })
    const candidate = '<b>Hallo {name}</b>'
    expect(codes(validateCandidateGroup(nuxt, candidate, {}))).toContain('HTML_MESSAGE_REJECTED')
    const allowed = validateCandidateGroup(vue, candidate, {})
    expect(allowed.accepted).toBe(true)
    expect(codes(allowed)).toContain('HTML_MESSAGE_ALLOWED')
    const opted = validateCandidateGroup(nuxt, candidate, { htmlMessages: 'allow', producer: 'raw' })
    expect(opted.accepted && opted.value).toBe(candidate)
    expect(validateCandidateGroup(vue, 'a < b and {name}', {}).accepted).toBe(true)
  })

  it('enforces member length budgets, including standalone whitespace', () => {
    const input = group({ $value: 'abc', $maxLength: 3 })
    expect(validateCandidateGroup(input, 'xyz', {}).accepted).toBe(true)
    expect(codes(validateCandidateGroup(input, 'abcd', {}))).toContain('MESSAGE_MAX_LENGTH')
    expect(codes(validateCandidateGroup(group({ $value: '   ', $maxLength: 2 }), '   ', {}))).toContain('MESSAGE_MAX_LENGTH')
  })

  it('treats static missing targets, fallback hints and cycles as advisory only', () => {
    const input = group('Open @:product')
    const key = JSON.stringify([input.locale, input.runtimeKey])
    const before = groupInputHash(input)
    const result = validateCandidateGroup(input, 'Öffne @:product', {
      linkSnapshot: { locale: 'en', ownedKeys: [], fallbackLocales: ['de', 'de'], edges: [{ from: key, to: key, token: '@:product' }] },
    })
    expect(result.accepted).toBe(true)
    expect(codes(result)).toContain('LINK_TARGET_MISSING')
    expect(codes(result)).toContain('LINK_CYCLE')
    expect(result.diagnostics.every(diagnostic => diagnostic.severity === 'warning')).toBe(true)
    expect(groupInputHash(input)).toBe(before)
    expect(codes(validateCandidateGroup(input, 'Öffne @:product', {}))).toContain('LINK_EXTERNAL_UNRESOLVED')
  })

  it('validates i18next placeholders and links without interpreting literal pipes as Vue plurals', () => {
    const input = group('Hello {{name}} | $t(product)', config => { config.outputFormat = 'i18next' })
    expect(validateCandidateGroup(input, 'Hallo {{name}} | $t(product)', {}).accepted).toBe(true)
    expect(codes(validateCandidateGroup(input, 'Hallo {{name}} | $t(other)', {}))).toContain('MESSAGE_LINKS_INVALID')
    expect(codes(validateCandidateGroup(input, 'Hallo {{person}} | $t(product)', {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
  })

  it('requires i18next nesting syntax and treats Vue-shaped text as plain text', () => {
    const i18next = (config: LexaflowConfig) => { config.outputFormat = 'i18next' }
    expect(codes(validateCandidateGroup(group('See $t(product)', i18next), 'Siehe @:product', {}))).toContain('MESSAGE_LINKS_INVALID')
    expect(validateCandidateGroup(group('Type @:product', i18next), 'Eingabe @.upper:item', {})).toEqual({
      accepted: true, value: 'Eingabe @.upper:item', diagnostics: [],
    })
  })

  it.each([null, undefined, [], true, 7, ''])('rejects malformed policy %# from JavaScript callers', input => {
    expect(Reflect.apply(validateCandidateGroup, undefined, [group('Save'), 'Speichern', input])).toEqual({
      accepted: false, diagnostics: [{ code: 'MESSAGE_INPUT_INVALID', severity: 'error', message: 'Invalid runtime group, message policy or candidate' }],
    })
  })

  it('rejects unknown policy fields instead of allowing review memory to waive errors', () => {
    const input = group('Hello {{name}}')
    const withUnknown: MessagePolicy & { reviewed: boolean; qaBaseline: string[] } = { producer: 'adopt', reviewed: true, qaBaseline: ['placeholders'] }
    expect(codes(validateCandidateGroup(input, 'Hallo', withUnknown))).toContain('MESSAGE_INPUT_INVALID')
  })

  it('accepts validated observed definitions without trusting their previous validity flag', () => {
    const definition = group('Hello {{name}}')
    const observed = { ...definition, present: true, observedValue: 'Old invalid value', valid: false }
    expect(validateCandidateGroup(observed, 'Hallo {name}', { producer: 'adopt' }).accepted).toBe(true)
    const observedValid = { ...observed, valid: true }
    expect(validateCandidateGroup(observedValid, 'Hallo', { producer: 'adopt' }).accepted).toBe(false)
    expect(observed.observedValue).toBe('Old invalid value')
  })

  it('accepts Unicode and RTL text with the same named token requirements', () => {
    const input = group('Hello {{name}}')
    expect(validateCandidateGroup(input, 'مرحبا {name} שלום 👋', { producer: 'existing' }).accepted).toBe(true)
  })
})

describe('plural candidate contracts', () => {
  it('uses mapped source branches for CLDR expansion without losing ordinary duplicates', () => {
    const input = group('One {{name}} {{name}} {{count}} | Many {{name}} {{name}} {{count}}', cldr('pl', 'last'))
    const valid = '{name} {name} {count} jeden | {name} {name} {count} kilka | {name} {name} {count} wiele'
    expect(validateCandidateGroup(input, valid, {}).accepted).toBe(true)
    expect(codes(validateCandidateGroup(input, valid.replace('{name} {name}', '{name}'), {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
    expect(codes(validateCandidateGroup(input, '{count} jeden | {count} wiele', {}))).toContain('MESSAGE_FORMS_INVALID')
  })

  it.each(['en', 'de', 'cs', 'sk'])('allows proven singleton one omission in %s only', (locale) => {
    const input = group('{{count}} files', cldr(locale))
    const forms = input.requiredForms.map(category => category === 'one' ? 'One file' : '{count} files')
    expect(validateCandidateGroup(input, forms.join(' | '), {}).accepted).toBe(true)
    const withoutGeneralCount = forms.map(() => 'Files').join(' | ')
    expect(codes(validateCandidateGroup(input, withoutGeneralCount, {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
    expect(codes(validateCandidateGroup(input, forms.map(value => value.replace('One file', '{count} {count} file')).join(' | '), {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
  })

  it.each(['it', 'es', 'nl', 'sv', 'nb', 'fi', 'el', 'hu', 'tr', 'ro', 'pl', 'ca', 'bg'])('allows singleton one omission in %s, where CLDR one is only the integer 1', (locale) => {
    const input = group('{{count}} files', cldr(locale))
    const forms = input.requiredForms.map(category => category === 'one' ? 'One file' : '{count} files')
    expect(validateCandidateGroup(input, forms.join(' | '), {}).accepted).toBe(true)
    expect(codes(validateCandidateGroup(input, forms.map(() => 'Files').join(' | '), {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
  })

  it('accepts the singleton one wording for Italian and for Romanian with a pluralForms override', () => {
    expect(validateCandidateGroup(group('{{count}} Artikel', cldr('it')), 'un articolo | {count} articoli', {}).accepted).toBe(true)
    const romanian = group('{{count}} Artikel', (config) => { cldr('ro')(config); config.output.pluralForms = { ro: ['one', 'other'] } })
    expect(validateCandidateGroup(romanian, 'un articol | {count} articole', {}).accepted).toBe(true)
  })

  it.each(['da', 'fr', 'pt', 'uk'])('keeps one strict in %s, where CLDR one also selects other numbers', (locale) => {
    const input = group('{{count}} files', cldr(locale))
    const forms = input.requiredForms.map(category => category === 'one' ? 'One file' : '{count} files')
    expect(codes(validateCandidateGroup(input, forms.join(' | '), {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
  })

  it('uses the same singleton exception for existing multi-form CLDR source without count expansion flags', () => {
    const input = { ...group('{{count}} file | {{count}} files', cldr('en')), countMessage: false }
    expect(validateCandidateGroup(input, 'One file | {count} files', {}).accepted).toBe(true)
    expect(validateCandidateGroup(input, 'One file | Files', {}).accepted).toBe(false)
  })

  it('allows Arabic zero/one/two omissions while retaining counts in general forms', () => {
    const input = group('{{count}} files', cldr('ar'))
    const forms = input.requiredForms.map(category => ['zero', 'one', 'two'].includes(category) ? category : '{count} files')
    expect(validateCandidateGroup(input, forms.join(' | '), {}).accepted).toBe(true)
    const i18n = createI18n({ legacy: false, locale: 'ar', messages: { ar: { message: forms.join(' | ') } }, pluralRules: pluralRulesFor(['ar']) })
    try {
      expect(i18n.global.t('message', 2)).toBe('two')
      expect(i18n.global.t('message', 2.0001)).toBe('2.0001 files')
    } finally { i18n.dispose() }
  })

  it.each(['ru', 'lv'])('keeps recurring singleton-named categories strict in %s', (locale) => {
    const input = group('{{count}} files', cldr(locale))
    const forms = input.requiredForms.map(category => category === 'one' || category === 'zero' ? 'Files' : '{count} files')
    expect(codes(validateCandidateGroup(input, forms.join(' | '), {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
  })

  it('keeps count-free authored anchors while allowing one known CLDR count token for repair', () => {
    const input = group('One file | {{count}} files', cldr('ru'))
    const authored = 'Один файл | {count} файла | {count} файлов | {count} файла'
    expect(validateCandidateGroup(input, authored, {}).accepted).toBe(true)
    expect(validateCandidateGroup(input, authored.replace('Один файл', '{count} файл'), {}).accepted).toBe(true)
    expect(codes(validateCandidateGroup(input, authored.replace('Один файл', '{count} {count} файл'), {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
    expect(codes(validateCandidateGroup(input, authored.replace('Один файл', '{number} файл'), {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
    const raw = group({ $value: 'None | One | {{count}} files', $raw: true }, cldr('lv'))
    expect(validateCandidateGroup(raw, renderSourceGroupedMessage(raw), { producer: 'raw' }).accepted).toBe(true)
    const source = group('One file | {{count}} files')
    expect(codes(validateCandidateGroup(source, '{count} file | {count} files', {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
  })

  it('never applies singleton omission to source mode, fallback final slots or collapsed count values', () => {
    const source = group({ $one: '{{count}} file', $other: '{{count}} files' })
    expect(codes(validateCandidateGroup(source, 'One file | {count} files', {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
    const fallback = group('{{count}} files', config => { cldr('en')(config); config.output.pluralForms = { en: ['other', 'one'] }; config.output.pluralDecimals = 'last' })
    expect(codes(validateCandidateGroup(fallback, '{count} files | One file', {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
    const normal = group('{{count}} files', cldr('en'))
    expect(validateCandidateGroup(normal, '{count} files', {}).accepted).toBe(true)
    expect(codes(validateCandidateGroup(normal, 'Files', {}))).toContain('MESSAGE_PLACEHOLDERS_INVALID')
  })

  it('accepts exact provider-free source messages under their own source locale profile', () => {
    const input = group('None | One {{count}} | Many {{count}}', config => { cldr('pl', 'last')(config) }, true)
    expect(validateCandidateGroup(input, renderSourceGroupedMessage(input), { producer: 'source' }).accepted).toBe(true)
  })
})

describe('gate input, form count and link contracts', () => {
  it('refuses groups whose locale or required forms disagree with the render profile', () => {
    const single = group('Hello {{name}}')
    const plural = group({ $one: 'One file', $other: '{{count}} files' })
    const duplicate: RuntimeGroup['requiredForms'] = ['one', 'one']
    const tooMany: RuntimeGroup['requiredForms'] = ['one', 'few', 'other']
    const disagreeing: RuntimeGroup[] = [
      { ...single, render: { ...single.render, targetLocale: 'fr' } },
      { ...plural, requiredForms: duplicate },
      { ...plural, requiredForms: tooMany },
    ]
    for (const input of disagreeing) {
      const result = validateCandidateGroup(input, 'Hallo {name}', {})
      expect(result.accepted).toBe(false)
      expect(codes(result)).toEqual(['MESSAGE_INPUT_INVALID'])
    }
    expect(validateCandidateGroup({ ...plural, requiredForms: [] }, 'Eine Datei | {count} Dateien', {}).accepted).toBe(true)
  })

  it('stops at a form count mismatch and names the accepted counts', () => {
    const result = validateCandidateGroup(group({ $one: 'One file', $other: '{{count}} files' }), 'a | b | c', {})
    expect(result.diagnostics.map(item => [item.code, item.message])).toEqual([['MESSAGE_FORMS_INVALID', 'en: expected 1 or 2 message form(s), received 3']])
  })

  it('explains extra forms for a one-form source by producer and plural mode', () => {
    const message = (input: RuntimeGroup, candidate: string, policy: MessagePolicy) => validateCandidateGroup(input, candidate, policy).diagnostics.map(item => item.message)
    expect(message(group('Hello'), 'Hallo | Hallos', {}))
      .toEqual(['en: expected 1 message form(s), received 2; the source has one form: write the source as a plural or remove the forms'])
    expect(message(group('Hello', cldr('en')), 'Hallo | Hallos', {})).toEqual(['en: expected 1 message form(s), received 2; the source has one form: '
      + 'write the source as a plural, add a count placeholder, or write exactly the plural forms of the target locale'])
    for (const producer of ['existing', 'adopt'] satisfies MessagePolicy['producer'][]) {
      expect(message(group('{{count}} files'), 'Datei | {count} Dateien', { producer })[0]).toContain("translate --human-edits replace --keys 'message'")
    }
    expect(message(group('{{count}} files'), 'Datei | {count} Dateien', { producer: 'translation' })[0]).toContain('the source has one form: write the source as a plural or remove the forms')
    expect(message(group('Hello'), 'Hallo | Hallos', { producer: 'existing' })[0]).toContain('the source has one form')
  })

  it('quotes apostrophes and glob characters in the suggested key filter', () => {
    const fixture = group('{{count}} files')
    const input = { ...fixture, runtimeKey: ['cart', "buyer's*"] }
    const result = validateCandidateGroup(input, 'File | Files', { producer: 'existing' })
    expect(result.diagnostics[0]?.message).toContain(`--keys 'cart.buyer'"'"'s\\*'`)
  })

  it('compares links and protected literals one to one', () => {
    expect(codes(validateCandidateGroup(group('@:a and @:b'), '@:a und @:a', {}))).toContain('MESSAGE_LINKS_INVALID')
    expect(codes(validateCandidateGroup(group('@:a'), '@:a @:a', {}))).toContain('MESSAGE_LINKS_INVALID')
    expect(codes(validateCandidateGroup(group("Use {'|'}"), "Nutze {'@'}", {}))).toEqual(['MESSAGE_LITERALS_INVALID'])
  })

  it('warns about a source link key fused with the following text only', () => {
    expect(codes(validateCandidateGroup(group('See @:a.b.'), 'Siehe @:a.b.', {}))).toContain('SOURCE_LINK_KEY_FUSED')
    expect(codes(validateCandidateGroup(group('See @:a.b'), 'Siehe @:a.b', {}))).not.toContain('SOURCE_LINK_KEY_FUSED')
  })

  it('resolves links against the snapshot locale, its owned keys and reachable cycles', () => {
    const input = group('Open @:product.0.name')
    const candidate = 'Öffne @:product.0.name'
    const key = JSON.stringify([input.locale, input.runtimeKey])
    const diamond = [{ from: key, to: 'b', token: '@:b' }, { from: key, to: 'c', token: '@:c' }, { from: 'b', to: 'd', token: '@:d' }, { from: 'c', to: 'd', token: '@:d' }]
    const snapshot = { locale: 'en', ownedKeys: [['product', 0, 'name']], edges: diamond }
    expect(validateCandidateGroup(input, candidate, { linkSnapshot: snapshot }).diagnostics).toEqual([])
    expect(validateCandidateGroup(input, candidate, { linkSnapshot: snapshot }).diagnostics).toEqual([])
    expect(codes(validateCandidateGroup(input, candidate, { linkSnapshot: { ...snapshot, locale: 'fr' } }))).toEqual(['LINK_EXTERNAL_UNRESOLVED'])
    const cycle = [{ from: key, to: 'b', token: '@:b' }, { from: 'b', to: 'c', token: '@:c' }, { from: 'c', to: 'b', token: '@:b' }]
    expect(codes(validateCandidateGroup(input, candidate, { linkSnapshot: { ...snapshot, edges: cycle } }))).toEqual(['LINK_CYCLE'])
  })

  it('warns about trimmed plural edge whitespace unless it is written as a literal', () => {
    const trailing = group({ $one: 'One file ', $other: '{{count}} files' })
    expect(validateCandidateGroup(trailing, 'Eine Datei | {count} Dateien', {}).diagnostics.map(item => [item.code, item.form])).toEqual([['MESSAGE_EDGE_WHITESPACE', 0]])
    expect(validateCandidateGroup(trailing, "Eine Datei{' '} | {count} Dateien", {}).diagnostics).toEqual([])
    const leading = group({ $one: 'One file', $other: ' {{count}} files' })
    expect(codes(validateCandidateGroup(leading, 'Eine Datei | {count} Dateien', {}))).toEqual(['MESSAGE_EDGE_WHITESPACE'])
    expect(validateCandidateGroup(leading, "Eine Datei | {' '}{count} Dateien", {}).diagnostics).toEqual([])
  })

  it('does not treat a repeated CLDR count as shared when the candidate drops one', () => {
    const result = validateCandidateGroup(group('{{count}} of {{count}} files', cldr('en')), 'one | {count} files', {})
    expect(result.diagnostics.map(item => [item.code, item.form])).toEqual([['MESSAGE_PLACEHOLDERS_INVALID', 1]])
  })
})

describe('message gate diagnostic contract', () => {
  it('identifies the exact form and required multiplicity for each changed placeholder', () => {
    const fixture = group({ $one: '{{name}}', $other: '{{name}} {{name}}' })
    for (const first of [0, 1, 2, 3]) {
      for (const second of [0, 1, 2, 3]) {
        const candidate = [first, second].map(count => ['Text', ...Array<string>(count).fill('{name}')].join(' ')).join(' | ')
        const diagnostics = [first, second].flatMap((got, index) => {
          const wanted = index + 1
          return got === wanted ? [] : [{ code: 'MESSAGE_PLACEHOLDERS_INVALID', severity: 'error',
            id: fixture.id, key: 'message', locale: 'en', form: index,
            message: `Placeholder name requires multiplicity ${wanted}, received ${got}` }]
        })
        expect(validateCandidateGroup(fixture, candidate, {})).toEqual(diagnostics.length
          ? { accepted: false, diagnostics } : { accepted: true, value: candidate, diagnostics: [] })
      }
    }
  })

  it('distinguishes each format default from an explicit HTML policy', () => {
    const value = '<b>Save</b>'
    for (const format of ['vue-i18n', 'nuxt-i18n'] as const) {
      const fixture = group('Speichern', config => { config.outputFormat = format })
      for (const htmlMessages of [undefined, 'allow', 'reject'] as const) {
        const reject = (htmlMessages ?? (format === 'nuxt-i18n' ? 'reject' : 'allow')) === 'reject'
        const result = validateCandidateGroup(fixture, value, { htmlMessages })
        expect(result.accepted).toBe(!reject)
        expect(result.diagnostics).toEqual([{ code: reject ? 'HTML_MESSAGE_REJECTED' : 'HTML_MESSAGE_ALLOWED',
          severity: reject ? 'error' : 'warning', locale: 'en', key: 'message', id: fixture.id,
          message: reject ? 'HTML messages require an explicit policy matching the consumer strictMessage setting'
            : 'HTML is allowed; the consumer strictMessage setting must agree' }])
        if (result.accepted) expect(result.value).toBe(value)
      }
    }
  })
})

it('accepts reordered links when both a fused key and its intended key occur', () => {
  const input = group('See @:privacy. and @:privacy')
  expect(codes(validateCandidateGroup(input, "Visit @:{'privacy'} and @:privacy.", {}))).not.toContain('MESSAGE_LINKS_INVALID')
  expect(codes(validateCandidateGroup(input, 'Visit @:privacy. and @:privacy.', {}))).toContain('MESSAGE_LINKS_INVALID')
})

it('reports malformed link snapshots from JavaScript callers without throwing', () => {
  const fixture = group('Save')
  for (const linkSnapshot of [null, 7, 'en', true, []]) {
    expect(Reflect.apply(validateCandidateGroup, undefined, [fixture, 'Save', { linkSnapshot }])).toEqual({
      accepted: false, diagnostics: [{ code: 'MESSAGE_INPUT_INVALID', severity: 'error', message: 'Invalid runtime group, message policy or candidate' }],
    })
  }
})

describe('link graph diagnostics', () => {
  it('ignores unreachable cycles while preserving a cycle reached alongside a terminal branch', () => {
    const input = group('Open @:product')
    const start = JSON.stringify([input.locale, input.runtimeKey])
    const edge = (from: string, to: string) => ({ from, to, token: '@:product' })
    const edges = [edge(start, 'a'), edge(start, 'a'), edge('a', 'b'), edge('c', 'd'), edge('d', 'c')]
    const snapshot = { locale: input.locale, ownedKeys: [['product']], edges }
    expect(codes(validateCandidateGroup(input, 'Öffne @:product', { linkSnapshot: snapshot }))).toEqual([])
    expect(codes(validateCandidateGroup(input, 'Öffne @:product', {
      linkSnapshot: { ...snapshot, edges: [...edges, edge('a', 'c')] },
    }))).toEqual(['LINK_CYCLE'])
  })
})

describe('per-form gate diagnostics', () => {
  it('applies each member budget after removing pipe separators and tests a collapsed value against both', () => {
    const fixture = group({ $one: 'One', $other: '{{count}} items' })
    const input = { ...fixture, members: fixture.members.map((member, index) => ({
      ...member, entry: { ...member.entry, maxLength: index === 0 ? 3 : 8 },
    })) }
    const at = (index: number, limit: number) => ({ id: input.id, locale: input.locale, key: 'message', form: index,
      code: 'MESSAGE_MAX_LENGTH', severity: 'error', message: `Message form exceeds its ${limit} character limit` })
    expect(validateCandidateGroup(input, 'One  |   {count}x', {}).diagnostics).toEqual([])
    expect(validateCandidateGroup(input, 'Four | {count}xx', {}).diagnostics).toEqual([at(0, 3), at(1, 8)])
    const counted = group({ $one: '{{count}}', $other: '{{count}}' })
    const limited = { ...counted, members: counted.members.map((member, index) => ({
      ...member, entry: { ...member.entry, maxLength: index === 0 ? 6 : 7 },
    })) }
    expect(validateCandidateGroup(limited, '{count}', {}).diagnostics).toEqual([at(0, 6)])
  })

  it('refuses an unrenderable source with its location and stops before candidate diagnostics', () => {
    const fixture = group('Hello {{name}}')
    const broken = { ...fixture, members: [] }
    expect(validateCandidateGroup(broken, 'Bad {', {})).toEqual({ accepted: false, diagnostics: [{
      id: fixture.id, locale: fixture.locale, key: 'message', code: 'SOURCE_MESSAGE_INVALID', severity: 'error',
      message: 'Source message cannot be rendered with this group profile',
    }] })
  })

  it('keeps the source and candidate messages distinct when both fail to compile', () => {
    const fixture = group({ $value: 'Open {', $raw: true })
    const diagnostics = validateCandidateGroup(fixture, 'Close {', {}).diagnostics
    expect(diagnostics.map(item => [item.code, item.severity])).toEqual([
      ['SOURCE_MESSAGE_INVALID', 'error'], ['MESSAGE_SYNTAX_INVALID', 'error'],
    ])
  })

  it('does not count a gap in an i18next string as a blank Vue plural', () => {
    const fixture = group('A |   | B', config => { config.outputFormat = 'i18next' })
    expect(validateCandidateGroup(fixture, 'Un | | Deux', {})).toEqual({ accepted: true, value: 'Un | | Deux', diagnostics: [] })
  })

  it('reports an empty output for an authored blank i18next plural branch', () => {
    const fixture = group({ $other: '' }, config => { config.outputFormat = 'i18next' })
    const result = validateCandidateGroup(fixture, '', { producer: 'existing' })
    expect(result.accepted).toBe(false)
    expect(codes(result)).toEqual(['SOURCE_MESSAGE_INVALID', 'MESSAGE_EMPTY'])
    expect(validateCandidateGroup(group('', config => { config.outputFormat = 'i18next' }), '', { producer: 'existing' }).accepted).toBe(true)
  })
})

describe('runtime message gate regressions', () => {
  it('rejects changing a positional argument and locates the affected nested array entry', () => {
    const input = { ...group('{{0}} {{1}}'), runtimeKey: ['items', 0, 'label'] }
    const diagnostics = validateCandidateGroup(input, '{1} {1}', {}).diagnostics
    expect(diagnostics.map(item => [item.key, item.form, item.code, item.message])).toEqual([
      ['items.0.label', 0, 'MESSAGE_PLACEHOLDERS_INVALID', 'Placeholder 0 requires multiplicity 1, received 0'],
      ['items.0.label', 0, 'MESSAGE_PLACEHOLDERS_INVALID', 'Placeholder 1 requires multiplicity 1, received 2'],
    ])
  })

  it('resolves repaired fused links once per occurrence and keeps the modifier', () => {
    const input = group('See @.upper:key. and @.upper:key.')
    const policy: MessagePolicy = { linkSnapshot: { locale: input.locale, ownedKeys: [['key']] } }
    const repaired = "@.upper:{'key'} and @.upper:key"
    expect(validateCandidateGroup(input, repaired, policy)).toMatchObject({ accepted: true, diagnostics: [{
      code: 'SOURCE_LINK_KEY_FUSED', severity: 'warning', message: expect.stringContaining('resolves the key "key."'),
    }] })
    for (const candidate of ['@.upper:key and @.lower:key', '@.upper:key and @.upper:other']) {
      expect(validateCandidateGroup(input, candidate, policy)).toMatchObject({ accepted: false, diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: 'MESSAGE_LINKS_INVALID', message: 'Linked-message tokens and modifiers must remain exact' }),
      ]) })
    }
  })

  it('keeps a dynamic Vue link verbatim and flags it for runtime resolution', () => {
    const input = group({ $raw: true, $value: 'Open @:{target}' })
    const policy: MessagePolicy = { linkSnapshot: { locale: input.locale, ownedKeys: [['target'], ['other']] } }
    expect(validateCandidateGroup(input, 'Visit @:{target}', policy)).toMatchObject({ accepted: true, diagnostics: [{
      code: 'LINK_EXTERNAL_UNRESOLVED', severity: 'warning', message: 'Static composition cannot establish availability of @:{target}',
    }] })
    expect(codes(validateCandidateGroup(input, 'Visit @:{other}', policy))).toEqual(['MESSAGE_LINKS_INVALID', 'LINK_EXTERNAL_UNRESOLVED'])
  })

  it('preserves literal multiplicity when the same number of protected tokens is present', () => {
    const input = group("Write {'@'} {'@'} {'|'}")
    const result = validateCandidateGroup(input, "Type {'|'} {'|'} {'@'}", {})
    expect(result).toMatchObject({ accepted: false, diagnostics: [{
      code: 'MESSAGE_LITERALS_INVALID', message: 'Protected literal tokens must remain exact', form: 0,
    }] })
  })

  it('reports whitespace-only branches even when Unicode spaces compile as Vue text', () => {
    const blank = '\u00a0'
    for (const input of [group({ $one: blank, $other: 'Many' }), group(`One | ${blank} | Many`)]) {
      const candidate = Array.from({ length: input.render.targetForms }, () => 'Text').join(' | ')
      expect(validateCandidateGroup(input, candidate, {})).toMatchObject({ accepted: false, diagnostics: [{
        code: 'SOURCE_MESSAGE_INVALID', message: 'Authored plural branches must not be blank',
      }] })
    }
    expect(validateCandidateGroup(group('One | Many'), `One | ${blank}`, {})).toMatchObject({ accepted: false, diagnostics: [{
      code: 'MESSAGE_EMPTY', message: 'Plural message forms must not be blank',
    }] })
  })

  it('distinguishes missing source forms from a candidate that needs translating', () => {
    const fixture = group('Hello {{name}}')
    const input = { ...fixture, render: { ...fixture.render, targetForms: 2 } }
    expect(validateCandidateGroup(input, 'One | Many', {})).toMatchObject({ accepted: false, diagnostics: [{
      code: 'SOURCE_MESSAGE_INVALID', message: 'Rendered source does not fulfill its required form count',
    }] })
    expect(validateCandidateGroup(group('One | Many'), 'A | B | C', {})).toMatchObject({ accepted: false, diagnostics: [{
      code: 'MESSAGE_FORMS_INVALID', message: 'en: expected 2 message form(s), received 3',
    }] })
  })

  it('requires space literals at the actual plural boundary and accepts multiple spaces', () => {
    const fixture = group({ $one: 'One  ', $other: '  Other' })
    expect(validateCandidateGroup(fixture, "One{'  '} | {'  '}Many", {}).diagnostics).toEqual([])
    for (const candidate of ["{'  '}One | {'  '}Many", "One{'  '} | Many{'  '}"]) {
      expect(codes(validateCandidateGroup(fixture, candidate, {}))).toEqual(['MESSAGE_EDGE_WHITESPACE'])
    }
  })

  it('exposes the CLDR source-to-target branch mapping to translation and review', () => {
    const fixture = group('One | {{count}} files', cldr('pl', 'last'))
    expect(pluralProfileForGroup(fixture)).toMatchObject({ mode: 'cldr', locale: 'pl', categories: ['one', 'few', 'many'],
      forms: 3, decimals: 'last', sourceFormIndices: [0, 1, 1] })
    expect(pluralProfileForGroup(group('Simple'))).not.toHaveProperty('sourceFormIndices')
  })

  it('rejects non-string candidates from JavaScript callers before compiling them', () => {
    expect(Reflect.apply(validateCandidateGroup, undefined, [group('Open'), null, {}])).toEqual({
      accepted: false, diagnostics: [{ code: 'MESSAGE_INPUT_INVALID', severity: 'error', message: 'Invalid runtime group, message policy or candidate' }],
    })
  })
})

describe('generated text, plural repair and link hints', () => {
  it('allows an added CLDR count in another form while keeping ordinary placeholders in their source forms', () => {
    const input = group('One file for {{name}} | {{count}} files', cldr('en'))
    expect(validateCandidateGroup(input, '{count} file for {name} | {count} files', {}).accepted).toBe(true)
    const wrong = validateCandidateGroup(input, '{count} file for {name} | {count} files for {name}', {})
    expect(wrong).toMatchObject({ accepted: false, diagnostics: [{
      form: 1, code: 'MESSAGE_PLACEHOLDERS_INVALID', message: 'Placeholder name requires multiplicity 0, received 1',
    }] })
  })

  it('checks newly introduced script and encoding damage outside a protected Vue literal', () => {
    const value = "Status {'梨 CafĂŠ'}"
    const input = group(value)
    expect(validateCandidateGroup(input, value, { producer: 'translation' }).accepted).toBe(true)
    const added = validateCandidateGroup(input, value + ' 梨 CafĂŠ', { producer: 'translation' })
    expect(codes(added)).toEqual(expect.arrayContaining(['MESSAGE_ENCODING_INVALID', 'MESSAGE_SCRIPT_INVALID']))
  })

  it('reports a single required form for a one-form count message', () => {
    const input = group({ $other: '{{count}} files' })
    const result = validateCandidateGroup(input, 'One file | Many files', { producer: 'existing' })
    expect(result.diagnostics.map(item => item.message)).toEqual([expect.stringContaining('en: expected 1 message form(s), received 2')])
  })

  it('keeps a missing static link advisory and distinguishes hints from another locale', () => {
    const input = group('Open @:common.help')
    const candidate = 'Visit @:common.help'
    const base = { locale: input.locale, ownedKeys: [['common', 'legal']], fallbackLocales: ['fr'] }
    expect(validateCandidateGroup(input, candidate, { linkSnapshot: base })).toMatchObject({ accepted: true, diagnostics: [{
      code: 'LINK_TARGET_MISSING', severity: 'warning',
      message: expect.stringContaining('@:common.help is absent from the supplied static hints; runtime loading or fallback may resolve it'),
    }] })
    expect(validateCandidateGroup(input, candidate, { linkSnapshot: { ...base, locale: 'fr', ownedKeys: [['common', 'help']] } })).toMatchObject({
      accepted: true, diagnostics: [{ code: 'LINK_EXTERNAL_UNRESOLVED', severity: 'warning', message: expect.stringContaining('@:common.help') }],
    })
  })

  it('reports the allowed form counts before suggesting per-form repairs', () => {
    const source = group({ $one: 'One ', $other: '{{count}} files' })
    const expanded = group('{{count}} files', cldr('en'))
    for (const input of [source, expanded]) {
      const result = validateCandidateGroup(input, 'One | Two | Three', { producer: 'existing' })
      expect(result.diagnostics.map(item => [item.code, item.message])).toEqual([
        ['MESSAGE_FORMS_INVALID', 'en: expected 1 or 2 message form(s), received 3'],
      ])
    }
  })
})
