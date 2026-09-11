import { describe, it, expect } from 'vitest'
import { tokenize, detokenize, detectLinkedMessages, parseTokens } from '../../../src/core/tokenizer.js'
import type { InterpolationConfig } from '../../../src/types/config.js'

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

describe('detectLinkedMessages', () => {
  it('i18next linked message: $t(app.name) detected', () => {
    const messages = detectLinkedMessages('Welcome to $t(app.name)')

    expect(messages).toHaveLength(1)
    expect(messages[0].type).toBe('i18next')
    expect(messages[0].raw).toBe('$t(app.name)')
    expect(messages[0].key).toBe('app.name')
  })

  it('vue-i18n linked message: @:key.path detected', () => {
    const messages = detectLinkedMessages('Welcome to @:app.name')

    expect(messages).toHaveLength(1)
    expect(messages[0].type).toBe('vue-i18n')
    expect(messages[0].raw).toBe('@:app.name')
    expect(messages[0].key).toBe('app.name')
    expect(messages[0].modifier).toBeUndefined()
  })

  it('vue-i18n linked message with modifier: @.upper:key.path detected', () => {
    const messages = detectLinkedMessages('Name: @.upper:user.name')

    expect(messages).toHaveLength(1)
    expect(messages[0].type).toBe('vue-i18n')
    expect(messages[0].raw).toBe('@.upper:user.name')
    expect(messages[0].key).toBe('user.name')
    expect(messages[0].modifier).toBe('upper')
  })

  it('mixed interpolation + linked messages', () => {
    const value = 'Hello {{name}}, see $t(help.page) or @:app.title'
    const result = tokenize(value, DEFAULT_CONFIG)

    expect(result.tokens.size).toBe(1)
    expect(result.tokens.get(1)).toBe('name')
    expect(result.linkedMessages).toHaveLength(2)
    expect(result.linkedMessages[0].type).toBe('i18next')
    expect(result.linkedMessages[1].type).toBe('vue-i18n')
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
