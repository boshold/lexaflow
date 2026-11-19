import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { normalizeSource } from '../../../src/core/normalizer.js'
import { flatEntries, nestedEntries } from '../../fixtures/expected-entries.js'

const fixturesDir = resolve(import.meta.dirname, '../../fixtures')
const readFixture = (name: string) => readFileSync(resolve(fixturesDir, name), 'utf-8')

describe('normalizeSource', () => {
  describe('flat string normalization (Style A)', () => {
    it('normalizes flat key-value pairs', () => {
      const parsed = {
        'nav.home': 'Home',
        'nav.about': 'About',
        'nav.settings': 'Settings',
      }
      const entries = normalizeSource(parsed, 'common')
      expect(entries).toEqual([
        { key: 'nav.home', namespace: 'common', value: 'Home', baseKey: 'nav.home' },
        { key: 'nav.about', namespace: 'common', value: 'About', baseKey: 'nav.about' },
        { key: 'nav.settings', namespace: 'common', value: 'Settings', baseKey: 'nav.settings' },
      ])
    })
  })

  describe('flat string with $-suffix metadata (Style B)', () => {
    it('groups $-suffix metadata with parent key', () => {
      const parsed = {
        'nav.home': 'Home',
        'nav.home.$context': 'Main navigation',
        'nav.home.$example': 'Home link in navbar',
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(1)
      expect(entries[0]).toEqual({
        key: 'nav.home',
        namespace: 'test',
        value: 'Home',
        context: 'Main navigation',
        example: 'Home link in navbar',
        baseKey: 'nav.home',
      })
    })
  })

  describe('nested object with $value + $context (Style C)', () => {
    it('normalizes nested objects with metadata', () => {
      const parsed = {
        nav: {
          home: {
            $value: 'Home',
            $context: 'Main navigation',
            $example: 'Link text',
          },
        },
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(1)
      expect(entries[0]).toEqual({
        key: 'nav.home',
        namespace: 'test',
        value: 'Home',
        context: 'Main navigation',
        example: 'Link text',
        baseKey: 'nav.home',
      })
    })
  })

  describe('mixed flat + nested in same object (Style D)', () => {
    it('handles both flat and nested keys', () => {
      const parsed = {
        'nav.home': 'Home',
        dashboard: {
          title: 'Dashboard',
        },
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(2)
      expect(entries).toContainEqual({
        key: 'nav.home',
        namespace: 'test',
        value: 'Home',
        baseKey: 'nav.home',
      })
      expect(entries).toContainEqual({
        key: 'dashboard.title',
        namespace: 'test',
        value: 'Dashboard',
        baseKey: 'dashboard.title',
      })
    })
  })

  describe('all 6 CLDR plural forms', () => {
    it('creates entries for each plural form', () => {
      const parsed = {
        items: {
          $zero: 'No items',
          $one: '1 item',
          $two: '2 items',
          $few: 'A few items',
          $many: 'Many items',
          $other: '{{count}} items',
        },
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(6)
      expect(entries).toContainEqual(
        expect.objectContaining({ key: 'items', value: 'No items', pluralForm: 'zero' }),
      )
      expect(entries).toContainEqual(
        expect.objectContaining({ key: 'items', value: '1 item', pluralForm: 'one' }),
      )
      expect(entries).toContainEqual(
        expect.objectContaining({ key: 'items', value: '2 items', pluralForm: 'two' }),
      )
      expect(entries).toContainEqual(
        expect.objectContaining({ key: 'items', value: 'A few items', pluralForm: 'few' }),
      )
      expect(entries).toContainEqual(
        expect.objectContaining({ key: 'items', value: 'Many items', pluralForm: 'many' }),
      )
      expect(entries).toContainEqual(
        expect.objectContaining({
          key: 'items',
          value: '{{count}} items',
          pluralForm: 'other',
        }),
      )
    })
  })

  describe('context variants', () => {
    it('creates entries for $male, $female, $neutral', () => {
      const parsed = {
        friend: {
          $male: 'boyfriend',
          $female: 'girlfriend',
          $neutral: 'partner',
          $value: 'friend',
        },
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(4)
      expect(entries).toContainEqual(
        expect.objectContaining({ key: 'friend', value: 'boyfriend', contextVariant: 'male' }),
      )
      expect(entries).toContainEqual(
        expect.objectContaining({ key: 'friend', value: 'girlfriend', contextVariant: 'female' }),
      )
      expect(entries).toContainEqual(
        expect.objectContaining({ key: 'friend', value: 'partner', contextVariant: 'neutral' }),
      )
      expect(entries).toContainEqual(
        expect.objectContaining({ key: 'friend', value: 'friend' }),
      )
    })
  })

  describe('plural + variant combo', () => {
    it('handles $male.$one combo keys', () => {
      const parsed = {
        friend: {
          '$male.$one': '1 boyfriend',
          '$male.$other': '{{count}} boyfriends',
          '$female.$one': '1 girlfriend',
        },
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(3)
      expect(entries).toContainEqual(
        expect.objectContaining({
          key: 'friend',
          value: '1 boyfriend',
          contextVariant: 'male',
          pluralForm: 'one',
        }),
      )
      expect(entries).toContainEqual(
        expect.objectContaining({
          key: 'friend',
          value: '{{count}} boyfriends',
          contextVariant: 'male',
          pluralForm: 'other',
        }),
      )
      expect(entries).toContainEqual(
        expect.objectContaining({
          key: 'friend',
          value: '1 girlfriend',
          contextVariant: 'female',
          pluralForm: 'one',
        }),
      )
    })
  })

  describe('flat $-suffix pre-pass grouping', () => {
    it('groups multiple $-suffixed keys with parent', () => {
      const parsed = {
        'nav.home': 'Home',
        'nav.home.$context': 'Main navigation',
        'nav.home.$example': 'Home link',
        'nav.about': 'About Us',
        'nav.about.$context': 'Footer navigation',
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(2)
      expect(entries[0]).toMatchObject({
        key: 'nav.home',
        value: 'Home',
        context: 'Main navigation',
        example: 'Home link',
      })
      expect(entries[1]).toMatchObject({
        key: 'nav.about',
        value: 'About Us',
        context: 'Footer navigation',
      })
    })
  })

  describe('deep flat key $-suffix assignment', () => {
    it('handles "a.b.c.$context" for deep flat keys', () => {
      const parsed = {
        'a.b.c': 'Value',
        'a.b.c.$context': 'Deep context',
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        key: 'a.b.c',
        value: 'Value',
        context: 'Deep context',
      })
    })
  })

  describe('unknown $-key detection', () => {
    it('throws on unknown $-keys', () => {
      const parsed = {
        greeting: {
          $value: 'Hello',
          $unknown: 'bad',
        },
      }
      expect(() => normalizeSource(parsed, 'test')).toThrow('Unknown $-key "$unknown"')
    })
  })

  describe('$note and $maxLength metadata', () => {
    it('attaches metadata to value, plural, variant, and combo entries', () => {
      const entries = normalizeSource({
        value: { $value: 'Save', $note: 'Button label', $maxLength: 12 },
        plural: { $one: 'One', $other: 'Many', $note: 'Item count', $maxLength: 20 },
        variant: { $male: 'His', $female: 'Her', $note: 'Possessive', $maxLength: 8 },
        combo: { '$female.$one': 'Her item', $note: 'Combined', $maxLength: 16 },
      }, 'test')

      expect(entries).toHaveLength(6)
      expect(entries.filter((entry) => entry.note !== undefined)).toHaveLength(6)
      expect(entries).toContainEqual(expect.objectContaining({
        key: 'value', note: 'Button label', maxLength: 12,
      }))
      expect(entries).toContainEqual(expect.objectContaining({
        key: 'plural', pluralForm: 'one', note: 'Item count', maxLength: 20,
      }))
      expect(entries).toContainEqual(expect.objectContaining({
        key: 'variant', contextVariant: 'female', note: 'Possessive', maxLength: 8,
      }))
      expect(entries).toContainEqual(expect.objectContaining({
        key: 'combo', contextVariant: 'female', pluralForm: 'one', note: 'Combined', maxLength: 16,
      }))
    })

    it.each([
      [{ item: { $value: 'Item', $note: 1 } }, 'Invalid $note at "item": expected string'],
      [{ item: { $value: 'Item', $maxLength: 0 } }, 'Invalid $maxLength at "item": expected positive integer'],
      [{ item: { $value: 'Item', $maxLength: 1.5 } }, 'Invalid $maxLength at "item": expected positive integer'],
      [{ 'deep.item': 'Item', 'deep.item.$maxLength': 'short' }, 'Invalid $maxLength at "deep.item": expected positive integer'],
      [{ item: { $value: 'Item ({count})', $countMessage: 'yes' } }, 'Invalid $countMessage at "item": expected boolean'],
    ])('reports invalid metadata with its path', (parsed, message) => {
      expect(() => normalizeSource(parsed, 'test')).toThrow(message)
    })
  })

  it('accepts a boolean $countMessage', () => {
    expect(normalizeSource({ shelf: { $value: 'Shelf {n}', $countMessage: false } }, 'test')).toEqual([expect.objectContaining({ key: 'shelf', value: 'Shelf {n}' })])
  })

  describe('$raw flag', () => {
    it('sets isRaw on $value entry', () => {
      const parsed = {
        brand: {
          $raw: true,
          $value: 'LexaFlow',
        },
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        key: 'brand',
        value: 'LexaFlow',
        isRaw: true,
      })
    })

    it('sets isRaw on plural entries', () => {
      const parsed = {
        unit: {
          $raw: true,
          $one: 'kg',
          $other: 'kg',
        },
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(2)
      for (const entry of entries) {
        expect(entry.isRaw).toBe(true)
      }
    })

    it('sets isRaw on variant entries', () => {
      const parsed = {
        title: {
          $raw: true,
          $male: 'Mr.',
          $female: 'Ms.',
        },
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(2)
      for (const entry of entries) {
        expect(entry.isRaw).toBe(true)
      }
    })

    it('sets isRaw via flat $-suffix', () => {
      const parsed = {
        'brand.name': 'LexaFlow',
        'brand.name.$raw': true,
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        key: 'brand.name',
        value: 'LexaFlow',
        isRaw: true,
      })
    })

    it('does not set isRaw when $raw is absent', () => {
      const parsed = {
        greeting: {
          $value: 'Hello',
          $context: 'Greeting',
        },
      }
      const entries = normalizeSource(parsed, 'test')
      expect(entries[0]!.isRaw).toBeUndefined()
    })
  })

  describe('empty objects', () => {
    it('returns empty array for empty input', () => {
      expect(normalizeSource({}, 'test')).toEqual([])
    })
  })

  describe('namespace extraction', () => {
    it('assigns namespace to all entries', () => {
      const parsed = { key: 'value' }
      const entries = normalizeSource(parsed, 'messages')
      expect(entries[0]!.namespace).toBe('messages')
    })
  })

  describe('fixture files match expected entries', () => {
    it('source-flat.json produces expected flat entries', () => {
      const parsed = JSON.parse(readFixture('source-flat.json'))
      const entries = normalizeSource(parsed, 'common')
      expect(entries).toEqual(flatEntries)
    })

    it('source-nested.json produces expected nested entries', () => {
      const parsed = JSON.parse(readFixture('source-nested.json'))
      const entries = normalizeSource(parsed, 'common')
      expect(entries).toEqual(nestedEntries)
    })

    it('source-with-metadata.json normalizes without error', () => {
      const parsed = JSON.parse(readFixture('source-with-metadata.json'))
      const entries = normalizeSource(parsed, 'common')
      // Context resolution is T05's job, so just check structural correctness
      expect(entries.length).toBeGreaterThan(0)

      // Check plural entries exist
      const pluralEntries = entries.filter((e) => e.pluralForm)
      expect(pluralEntries).toHaveLength(3) // $zero, $one, $other

      // Check variant entries exist
      const variantEntries = entries.filter((e) => e.contextVariant)
      expect(variantEntries).toHaveLength(2) // $male, $female

      // Check $value entries
      const nameEntry = entries.find(
        (e) => e.key === 'dashboard.users.form.name' && !e.pluralForm && !e.contextVariant,
      )
      expect(nameEntry).toMatchObject({
        value: 'Full Name',
        context: 'Name input field',
        example: 'John Doe',
        note: "Use the person's full legal name",
        maxLength: 80,
      })
    })

    it('source-flat-with-suffixed-metadata.json normalizes correctly', () => {
      const parsed = JSON.parse(readFixture('source-flat-with-suffixed-metadata.json'))
      const entries = normalizeSource(parsed, 'common')
      expect(entries).toHaveLength(2)
      expect(entries).toContainEqual(
        expect.objectContaining({
          key: 'nav.home',
          value: 'Home',
          context: 'Main navigation',
          example: 'Home link in navbar',
        }),
      )
    })

    it('source-mixed.json normalizes without error', () => {
      const parsed = JSON.parse(readFixture('source-mixed.json'))
      const entries = normalizeSource(parsed, 'common')
      expect(entries.length).toBeGreaterThan(0)
    })
  })
})
