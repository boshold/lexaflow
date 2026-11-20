import { describe, it, expect } from 'vitest'
import { tokenize, detokenize, detectLinkedMessages, parseTokens, countPipePluralForms, tokenizeWithSourceIds, splitPipePluralForms, collapseEqualPipeForms } from '../../../src/core/tokenizer.js'
import type { InterpolationConfig } from '../../../src/types/config.js'
import { VueI18nEmitter } from '../../../src/emitters/vue-i18n.js'
import { NuxtI18nEmitter } from '../../../src/emitters/nuxt-i18n.js'

const DEFAULT_CONFIG: InterpolationConfig = { prefix: '{{', suffix: '}}' }
const VUE_CONFIG: InterpolationConfig = { prefix: '{', suffix: '}' }

describe('tokenize', () => {
  it('single variable tokenization + detokenization', () => {
    const result = tokenize('Hello {{name}}!', DEFAULT_CONFIG)

    expect(result.tokenized).toBe('Hello <x id="1">name</x>!')
    expect(result.tokens.get(1)).toBe('name')
    expect(result.tokens.size).toBe(1)

    const restored = detokenize(result.tokenized, DEFAULT_CONFIG)
    expect(restored).toBe('Hello {{name}}!')
  })

  it('keeps whitespace inside the delimiters when variable spacing is passed back', () => {
    const result = tokenize('Hello { name }, {count} new, {  total}', VUE_CONFIG)

    expect(result.tokenized).toBe('Hello <x id="1">name</x>, <x id="2">count</x> new, <x id="3">total</x>')
    expect(result.variableSpacing).toEqual(new Map([
      ['name', { before: ' ', after: ' ' }],
      ['total', { before: '  ', after: '' }],
    ]))
    // the model may reorder tokens; spacing follows the variable name
    expect(detokenize('<x id="3">total</x> / <x id="2">count</x> - <x id="1">name</x>', VUE_CONFIG, result.variableSpacing))
      .toBe('{  total} / {count} - { name }')
    expect(detokenize(result.tokenized, VUE_CONFIG)).toBe('Hello {name}, {count} new, {total}')
  })

  it('restores every occurrence of a repeated token', () => {
    expect(detokenize('<x id="1">count</x> zamówienie | <x id="2">count</x> zamówienia | <x id="2">count</x> zamówień', VUE_CONFIG))
      .toBe('{count} zamówienie | {count} zamówienia | {count} zamówień')
  })

  it('multiple variables with sequential IDs', () => {
    const result = tokenize('{{greeting}}, {{name}}! You have {{count}} items.', DEFAULT_CONFIG)

    expect(result.tokenized).toBe('<x id="1">greeting</x>, <x id="2">name</x>! You have <x id="3">count</x> items.')
    expect(result.tokens.get(1)).toBe('greeting')
    expect(result.tokens.get(2)).toBe('name')
    expect(result.tokens.get(3)).toBe('count')
  })

  it('round-trip: tokenize → detokenize = original ({{}} config)', () => {
    const original = 'Welcome {{user}}, you have {{count}} messages from {{sender}}'
    const tokenized = tokenize(original, DEFAULT_CONFIG)
    const restored = detokenize(tokenized.tokenized, DEFAULT_CONFIG)
    expect(restored).toBe(original)
  })

  it('round-trip: tokenize → detokenize with {} config (format conversion)', () => {
    const original = '{{name}} has {{count}} items'
    const tokenized = tokenize(original, DEFAULT_CONFIG)
    const converted = detokenize(tokenized.tokenized, VUE_CONFIG)
    expect(converted).toBe('{name} has {count} items')
  })

  it('adjacent variables: {{a}}{{b}}', () => {
    const result = tokenize('{{a}}{{b}}', DEFAULT_CONFIG)

    expect(result.tokenized).toBe('<x id="1">a</x><x id="2">b</x>')
    expect(result.tokens.size).toBe(2)
    expect(result.tokens.get(1)).toBe('a')
    expect(result.tokens.get(2)).toBe('b')
  })

  it('no variables: plain string unchanged', () => {
    const result = tokenize('Hello World', DEFAULT_CONFIG)

    expect(result.tokenized).toBe('Hello World')
    expect(result.tokens.size).toBe(0)
    expect(result.linkedMessages).toHaveLength(0)
  })

  it('XML-escapes special characters in text', () => {
    const result = tokenize('Language & Region', DEFAULT_CONFIG)
    expect(result.tokenized).toBe('Language &amp; Region')

    const restored = detokenize(result.tokenized, DEFAULT_CONFIG)
    expect(restored).toBe('Language & Region')
  })

  it('XML-escapes angle brackets', () => {
    const result = tokenize('Use < and > carefully', DEFAULT_CONFIG)
    expect(result.tokenized).toBe('Use &lt; and &gt; carefully')

    const restored = detokenize(result.tokenized, DEFAULT_CONFIG)
    expect(restored).toBe('Use < and > carefully')
  })

  it('XML-escapes around interpolation tokens', () => {
    const result = tokenize('{{name}} & {{count}} items', DEFAULT_CONFIG)
    expect(result.tokenized).toBe('<x id="1">name</x> &amp; <x id="2">count</x> items')

    const restored = detokenize(result.tokenized, DEFAULT_CONFIG)
    expect(restored).toBe('{{name}} & {{count}} items')
  })
})

describe('detokenize authored marker text', () => {
  it('preserves authored placeholder-like strings alongside reordered and repeated variable tokens', () => {
    const translated = '__LEXAFLOW_1__ <x id="2">count</x> __LEXAFLOW_2__ <x id="1">name</x> <x id="2">count</x>'
    expect(detokenize(translated, VUE_CONFIG)).toBe('__LEXAFLOW_1__ {count} __LEXAFLOW_2__ {name} {count}')
    expect(detokenize(translated, DEFAULT_CONFIG)).toBe('__LEXAFLOW_1__ {{count}} __LEXAFLOW_2__ {{name}} {{count}}')
  })

  it('does not replace marker text inside a restored protected Vue literal', () => {
    const source = "{'__LEXAFLOW_2__'} and {{name}}"
    const tokenized = tokenize(source, DEFAULT_CONFIG, { protectVueI18nSyntax: true })
    expect(detokenize(tokenized.tokenized, new VueI18nEmitter().getInterpolationConfig())).toBe("{'__LEXAFLOW_2__'} and {name}")
  })

  it('does not replace a restored variable name that resembles another token marker', () => {
    const tokenized = tokenize('{{__LEXAFLOW_2__}} and {{name}}', DEFAULT_CONFIG)
    expect(detokenize(tokenized.tokenized, VUE_CONFIG)).toBe('{__LEXAFLOW_2__} and {name}')
  })
})

describe('detectLinkedMessages', () => {
  it('i18next linked message: $t(app.name) detected', () => {
    const messages = detectLinkedMessages('Welcome to $t(app.name)')

    expect(messages).toHaveLength(1)
    expect(messages[0]?.type).toBe('i18next')
    expect(messages[0]?.raw).toBe('$t(app.name)')
    expect(messages[0]?.key).toBe('app.name')
  })

  it('vue-i18n linked message: @:key.path detected', () => {
    const messages = detectLinkedMessages('Welcome to @:app.name')

    expect(messages).toHaveLength(1)
    expect(messages[0]?.type).toBe('vue-i18n')
    expect(messages[0]?.raw).toBe('@:app.name')
    expect(messages[0]?.key).toBe('app.name')
    expect(messages[0]?.modifier).toBeUndefined()
  })

  it('vue-i18n linked message with modifier: @.upper:key.path detected', () => {
    const messages = detectLinkedMessages('Name: @.upper:user.name')

    expect(messages).toHaveLength(1)
    expect(messages[0]?.type).toBe('vue-i18n')
    expect(messages[0]?.raw).toBe('@.upper:user.name')
    expect(messages[0]?.key).toBe('user.name')
    expect(messages[0]?.modifier).toBe('upper')
  })

  it('mixed interpolation + linked messages', () => {
    const value = 'Hello {{name}}, see $t(help.page) or @:app.title'
    const result = tokenize(value, DEFAULT_CONFIG)

    expect(result.tokens.size).toBe(1)
    expect(result.tokens.get(1)).toBe('name')
    expect(result.linkedMessages).toHaveLength(2)
    expect(result.linkedMessages[0]?.type).toBe('i18next')
    expect(result.linkedMessages[1]?.type).toBe('vue-i18n')
    // Linked messages are preserved in tokenized output
    expect(result.tokenized).toContain('$t(help.page)')
    expect(result.tokenized).toContain('@:app.title')
  })
})

describe('parseTokens', () => {
  it('returns token ids and names in occurrence order', () => {
    expect(parseTokens('Hi <x id="2">name</x>, <x id="1">count</x>'))
      .toEqual([{ id: '2', name: 'name' }, { id: '1', name: 'count' }])
  })

  it('returns an empty array when no complete tags exist', () => {
    expect(parseTokens('Hi <x id="1">name')).toEqual([])
  })
})

describe('custom config', () => {
  it('custom prefix/suffix (e.g., %{ / })', () => {
    const config: InterpolationConfig = { prefix: '%{', suffix: '}' }
    const result = tokenize('Hello %{name}!', config)

    expect(result.tokenized).toBe('Hello <x id="1">name</x>!')
    expect(result.tokens.get(1)).toBe('name')

    const restored = detokenize(result.tokenized, config)
    expect(restored).toBe('Hello %{name}!')
  })
})

describe('property-based', () => {
  it('random strings round-trip correctly', () => {
    const testStrings = [
      'simple text',
      '{{a}} and {{b}}',
      'no vars here!',
      '{{x}}',
      'start {{mid}} end',
      '{{one}}{{two}}{{three}}',
      'mixed {{var}} text with more {{stuff}} here',
      'Language & Region',
      '{{name}} & {{count}} items > 0',
      'a < b & c > d',
    ]

    for (const original of testStrings) {
      const tokenized = tokenize(original, DEFAULT_CONFIG)
      const restored = detokenize(tokenized.tokenized, DEFAULT_CONFIG)
      expect(restored).toBe(original)
    }
  })

  it('escapeLiteral: escapes literal braces, preserves interpolation tokens', () => {
    const vueInterp = {
      prefix: '{',
      suffix: '}',
      escapeLiteral: (text: string) => text.replace(/[{}]/g, (ch: string) => ch === '{' ? "{'{'}" : "{'}'}"),
    }
    // Simulate DeepL returning literal braces alongside an interpolation token
    const input = 'Hallo <x id="1">name</x>, verwende { und }'
    const result = detokenize(input, vueInterp)
    expect(result).toBe("Hallo {name}, verwende {'{'} und {'}'}")
  })

  it('no escapeLiteral: literal braces pass through unchanged', () => {
    const input = 'Use {{ and }} for <x id="1">name</x>'
    const result = detokenize(input, DEFAULT_CONFIG)
    expect(result).toBe('Use {{ and }} for {{name}}')
  })
})

describe('vue-i18n syntax protection', () => {
  const VUE_SYNTAX = { protectVueI18nSyntax: true }

  const roundTripInputs = [
    "info{'@'}example.org",
    "Willkommen bei @:{'product_name'}",
    "@:{'company_name'} Lieferschein Kran {craneId}",
    'Breite (@:unit.cm)',
    '{amount} @:unit.usd',
    '@.lower:some.key',
    "@.upper:{'some.key'} und {'{'}",
    "Kontakt: {name} <{email}> oder support{'@'}example.com & Co.",
  ]

  for (const emitter of [new VueI18nEmitter(), new NuxtI18nEmitter()]) {
    describe(emitter.name, () => {
      const outputConfig = emitter.getInterpolationConfig()

      it('enables the protection in the emitter config', () => {
        expect(outputConfig.protectVueI18nSyntax).toBe(true)
      })

      it.each(roundTripInputs)('round-trips %s unchanged', (original) => {
        const { tokenized } = tokenize(original, VUE_CONFIG, VUE_SYNTAX)
        expect(detokenize(tokenized, outputConfig)).toBe(original)
      })

      it('still escapes literal braces added in plain text', () => {
        const { tokenized } = tokenize("Mail an support{'@'}example.com", VUE_CONFIG, VUE_SYNTAX)
        const translated = `${tokenized.replace('Mail an', 'Write to')} {or}`
        expect(detokenize(translated, outputConfig))
          .toBe("Write to support{'@'}example.com {'{'}or{'}'}")
      })
    })
  }

  it('replaces literals and linked messages with protected tokens in occurrence order', () => {
    const result = tokenize("@:{'company_name'} Kran {craneId} an info{'@'}example.com, @.lower:unit.cm.", VUE_CONFIG, VUE_SYNTAX)
    expect(result.tokenized).toBe(
      '<x id="1">@:{\'company_name\'}</x> Kran <x id="2">craneId</x> an info<x id="3">{\'@\'}</x>example.com, <x id="4">@.lower:unit.cm</x>.',
    )
    expect(result.tokens.get(2)).toBe('craneId')
    expect(result.tokens.size).toBe(1)
  })

  it('XML-escapes protected token content', () => {
    const original = "Pfeil {'<'} & {'>'}"
    const { tokenized } = tokenize(original, VUE_CONFIG, VUE_SYNTAX)
    expect(tokenized).toBe('Pfeil <x id="1">{\'&lt;\'}</x> &amp; <x id="2">{\'&gt;\'}</x>')
    expect(detokenize(tokenized, new VueI18nEmitter().getInterpolationConfig())).toBe(original)
  })

  it('reports protected tokens through parseTokens', () => {
    const { tokenized } = tokenize("Hallo @:{'product_name'} {name}", VUE_CONFIG, VUE_SYNTAX)
    expect(parseTokens(tokenized)).toEqual([
      { id: '1', name: "@:{'product_name'}" },
      { id: '2', name: 'name' },
    ])
  })

  it('leaves vue-i18n syntax as plain text without the option', () => {
    const result = tokenize("max{'@'}example.com @:app.name", VUE_CONFIG)
    expect(result.tokenized).toBe("max{'@'}example.com @:app.name")
  })

  it('leaves i18next output untouched', () => {
    const result = tokenize('Hello {{name}}, see $t(help.page)', DEFAULT_CONFIG)
    expect(result.tokenized).toBe('Hello <x id="1">name</x>, see $t(help.page)')
    expect(detokenize(result.tokenized, DEFAULT_CONFIG)).toBe('Hello {{name}}, see $t(help.page)')
  })
})

describe('detectLinkedMessages with bracketed keys', () => {
  it("detects @:{'key'} and @.mod:{'key'}", () => {
    const messages = detectLinkedMessages("Willkommen bei @:{'product_name'} und @.lower:{'unit.cm'}")
    expect(messages).toEqual([
      { type: 'vue-i18n', raw: "@:{'product_name'}", key: 'product_name' },
      { type: 'vue-i18n', raw: "@.lower:{'unit.cm'}", key: 'unit.cm', modifier: 'lower' },
    ])
  })
})

describe('countPipePluralForms', () => {
  it.each([
    { value: 'Gabel | Gabeln', forms: 2 },
    { value: '{count} Notiz | {count} Notizen', forms: 2 },
    { value: 'Keine |{count} Datei |{count} Dateien (gesamt)', forms: 3 },
    { value: 'Tag|Tage', forms: 2 },
    { value: 'Es gibt 1 Kran, der noch nicht geprüft wurde. | Es gibt {count} Krane, die noch nicht geprüft wurden.', forms: 2 },
    { value: "A {'|'} B", forms: 1 },
    { value: "A {'|'} B | C", forms: 2 },
    { value: "Siehe @:{'a|b'} | Siehe beide", forms: 2 },
    { value: 'Kein Plural', forms: 1 },
  ])('counts $forms form(s) in "$value"', ({ value, forms }) => {
    expect(countPipePluralForms(value)).toBe(forms)
  })

  it('counts tokenized values and ignores pipes inside protected tokens', () => {
    const { tokenized } = tokenize("{count} Rad {'|'} x | {count} Räder", VUE_CONFIG, { protectVueI18nSyntax: true })
    expect(tokenized).toBe("<x id=\"1\">count</x> Rad <x id=\"2\">{'|'}</x> x | <x id=\"3\">count</x> Räder")
    expect(countPipePluralForms(tokenized)).toBe(2)
  })
})

describe('linked messages with hyphenated keys', () => {
  const VUE_SYNTAX = { protectVueI18nSyntax: true }

  it.each([
    ['Datum: @:common.date-format', 'Datum: <x id="1">@:common.date-format</x>', '@:common.date-format', 'common.date-format'],
    ['@.lower:a-b.c ist klein', '<x id="1">@.lower:a-b.c</x> ist klein', '@.lower:a-b.c', 'a-b.c'],
    ['Siehe @:a.b.', 'Siehe <x id="1">@:a.b</x>.', '@:a.b', 'a.b'],
  ])('protects %s fully and keeps a trailing "." out of the key', (value, tokenized, raw, key) => {
    expect(tokenize(value, VUE_CONFIG, VUE_SYNTAX).tokenized).toBe(tokenized)
    const [message] = detectLinkedMessages(value)
    expect(message).toMatchObject({ type: 'vue-i18n', raw, key })
    expect(detokenize(tokenized, new VueI18nEmitter().getInterpolationConfig())).toBe(value)
  })

  it('detects the modifier of a hyphenated key', () => {
    expect(detectLinkedMessages('@.lower:a-b.c')).toEqual([{ type: 'vue-i18n', raw: '@.lower:a-b.c', key: 'a-b.c', modifier: 'lower' }])
  })
})

describe('tokenizeWithSourceIds', () => {
  const config = { prefix: '{', suffix: '}' }

  it('keeps the source id of each placeholder when the translation reorders them', () => {
    const source = tokenize('Von {a} bis {b}', config).tokenized
    expect(tokenizeWithSourceIds('Until {b}, from {a}', config, source)).toBe('Until <x id="2">b</x>, from <x id="1">a</x>')
  })

  it('matches repeated names by occurrence and reuses the last id for extra forms', () => {
    const source = tokenize('{count} Kran | {count} Krane', config).tokenized
    expect(tokenizeWithSourceIds('{count} crane | {count} cranes | {count} more', config, source))
      .toBe('<x id="1">count</x> crane | <x id="2">count</x> cranes | <x id="2">count</x> more')
  })

  it('returns undefined for a token the source does not have, unless it is a format escape', () => {
    const source = tokenize('Kran {name}', config).tokenized
    expect(tokenizeWithSourceIds('Crane {other}', config, source)).toBeUndefined()
    expect(tokenizeWithSourceIds('Crane {name} {\'@\'}', config, source, {
      protectVueI18nSyntax: true,
      literalText: raw => raw === '{\'@\'}' ? '@' : undefined,
    })).toBe('Crane <x id="1">name</x> @')
  })
})

describe('splitPipePluralForms and collapseEqualPipeForms', () => {
  it('splits at pipes outside tokens and literals', () => {
    expect(splitPipePluralForms('a <x id="1">x|y</x> | b {\'|\'} c')).toEqual(['a <x id="1">x|y</x> ', ' b {\'|\'} c'])
  })

  it('collapses equal forms and keeps the outer whitespace', () => {
    expect(collapseEqualPipeForms('<x id="1">count</x> Dateien | <x id="2">count</x> Dateien')).toBe('<x id="1">count</x> Dateien')
    expect(collapseEqualPipeForms('<x id="1">count</x> Anhänge:  | <x id="2">count</x> Anhänge: ')).toBe('<x id="1">count</x> Anhänge: ')
    expect(collapseEqualPipeForms(' Anhänge |  Anhänge')).toBe(' Anhänge')
  })

  it('keeps different forms and single forms', () => {
    expect(collapseEqualPipeForms('<x id="1">count</x> Datei | <x id="1">count</x> Dateien')).toBe('<x id="1">count</x> Datei | <x id="1">count</x> Dateien')
    expect(collapseEqualPipeForms(' Datei ')).toBe(' Datei ')
  })
})

describe('detokenize braceFusedLinks', () => {
  const config = { prefix: '{', suffix: '}', braceFusedLinks: true }
  it('braces a link only when a key character follows', () => {
    expect(detokenize('<x id="1">@:a.b</x>と<x id="2">@.lower:c</x>。<x id="3">@:d</x> e<x id="4">@:f</x>', config)).toBe("@:{'a.b'}と@.lower:{'c'}。@:d e@:f")
    expect(detokenize('<x id="1">@:a</x>{\'@\'}', config)).toBe("@:a{'@'}")
    expect(detokenize('<x id="1">@:a</x>x', { prefix: '{', suffix: '}' })).toBe('@:ax')
  })
})
