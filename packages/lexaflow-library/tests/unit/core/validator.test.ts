import { describe, it, expect } from 'vitest'
import { validate } from '../../../src/core/validator.js'
import type { TranslationEntry } from '../../../src/types/entry.js'
import { validationConfig } from '../../support/config.js'
import type { ValidationConfig } from '../../../src/types/config.js'

const defaultConfig = validationConfig({
  keyCollisions: true,
  crossFileCollisions: true,
  requiredSuffixes: [],
  orphanedKeys: 'warn',
  dollarCheck: true,
  consistentInterpolation: true,
})

const disabledConfig = validationConfig({
  keyCollisions: false,
  crossFileCollisions: false,
  requiredSuffixes: [],
  orphanedKeys: 'ignore',
  dollarCheck: false,
  consistentInterpolation: false,
})

function entry(overrides: Partial<TranslationEntry> & { key: string; value: string }): TranslationEntry {
  return {
    namespace: 'common',
    baseKey: overrides.key,
    ...overrides,
  }
}

describe('validate', () => {
  describe('key collisions', () => {
    it('detects leaf key conflicting with parent', () => {
      const entries = [
        entry({ key: 'nav', value: 'Navigation' }),
        entry({ key: 'nav.home', value: 'Home' }),
      ]
      const result = validate(entries, defaultConfig)
      expect(result.errors).toContainEqual(
        expect.objectContaining({ rule: 'keyCollisions', key: 'nav.home' }),
      )
      expect(result.isValid).toBe(false)
    })

    it('reports no collision when keys are clean', () => {
      const entries = [
        entry({ key: 'nav.home', value: 'Home' }),
        entry({ key: 'nav.about', value: 'About' }),
      ]
      const result = validate(entries, defaultConfig)
      const collisionErrors = result.errors.filter((e) => e.rule === 'keyCollisions')
      expect(collisionErrors).toHaveLength(0)
    })
  })

  describe('cross-file collisions', () => {
    it('warns when same key exists in two namespaces', () => {
      const entries = [
        entry({ key: 'greeting', value: 'Hello', namespace: 'common' }),
        entry({ key: 'greeting', value: 'Hi', namespace: 'messages' }),
      ]
      const result = validate(entries, defaultConfig)
      expect(result.warnings).toContainEqual(
        expect.objectContaining({ rule: 'crossFileCollisions', key: 'greeting' }),
      )
    })
  })

  describe('dollar check', () => {
    it('errors on unknown $-prefixed key segment', () => {
      const entries = [entry({ key: 'nav.$unknown.home', value: 'Home' })]
      const result = validate(entries, defaultConfig)
      expect(result.errors).toContainEqual(
        expect.objectContaining({ rule: 'dollarCheck' }),
      )
      expect(result.isValid).toBe(false)
    })

    it('allows known $-prefixed keys like $context', () => {
      const entries = [entry({ key: 'nav.$context', value: 'Main nav' })]
      const result = validate(entries, defaultConfig)
      const dollarErrors = result.errors.filter((e) => e.rule === 'dollarCheck')
      expect(dollarErrors).toHaveLength(0)
    })

    it('reports nothing when dollarCheck disabled', () => {
      const entries = [entry({ key: 'nav.$unknown', value: 'x' })]
      const result = validate(entries, { ...defaultConfig, dollarCheck: false })
      const dollarErrors = result.errors.filter((e) => e.rule === 'dollarCheck')
      expect(dollarErrors).toHaveLength(0)
    })
  })

  describe('required suffixes', () => {
    it('errors when key is missing required suffix', () => {
      const entries = [entry({ key: 'nav.home', value: 'Home' })]
      const config: ValidationConfig = { ...defaultConfig, requiredSuffixes: ['.label', '.title'] }
      const result = validate(entries, config)
      expect(result.errors).toContainEqual(
        expect.objectContaining({ rule: 'requiredSuffixes', key: 'nav.home' }),
      )
    })

    it('passes when key has required suffix', () => {
      const entries = [entry({ key: 'nav.home.label', value: 'Home' })]
      const config: ValidationConfig = { ...defaultConfig, requiredSuffixes: ['.label', '.title'] }
      const result = validate(entries, config)
      const suffixErrors = result.errors.filter((e) => e.rule === 'requiredSuffixes')
      expect(suffixErrors).toHaveLength(0)
    })
  })

  describe('orphaned keys', () => {
    it('warns when composite key in log not in source (mode=warn)', () => {
      const entries = [entry({ key: 'nav.home', value: 'Home' })]
      const result = validate(entries, { ...defaultConfig, orphanedKeys: 'warn' }, ['common::nav.old::::'])
      expect(result.warnings).toContainEqual(
        expect.objectContaining({ rule: 'orphanedKeys', key: 'common::nav.old::::' }),
      )
    })

    it('errors when composite key in log not in source (mode=error)', () => {
      const entries = [entry({ key: 'nav.home', value: 'Home' })]
      const result = validate(entries, { ...defaultConfig, orphanedKeys: 'error' }, ['common::nav.old::::'])
      expect(result.errors).toContainEqual(
        expect.objectContaining({ rule: 'orphanedKeys', key: 'common::nav.old::::' }),
      )
      expect(result.isValid).toBe(false)
    })

    it('ignores orphaned keys when mode=ignore', () => {
      const entries = [entry({ key: 'nav.home', value: 'Home' })]
      const result = validate(entries, { ...defaultConfig, orphanedKeys: 'ignore' }, ['common::nav.old::::'])
      const orphanIssues = [...result.errors, ...result.warnings].filter(
        (i) => i.rule === 'orphanedKeys',
      )
      expect(orphanIssues).toHaveLength(0)
    })

    it('does not flag source key as orphaned when log uses composite format', () => {
      const entries = [entry({ key: 'nav.home', value: 'Home' })]
      const result = validate(entries, { ...defaultConfig, orphanedKeys: 'warn' }, ['common::nav.home::::'])
      const orphanIssues = [...result.errors, ...result.warnings].filter(
        (i) => i.rule === 'orphanedKeys',
      )
      expect(orphanIssues).toHaveLength(0)
    })
  })

  describe('consistent interpolation', () => {
    it('warns when mixing {{}} and {} in same namespace', () => {
      const entries = [
        entry({ key: 'a', value: 'Hello {{name}}' }),
        entry({ key: 'b', value: 'Count: {count}' }),
      ]
      const result = validate(entries, defaultConfig)
      expect(result.warnings).toContainEqual(
        expect.objectContaining({ rule: 'consistentInterpolation' }),
      )
    })

    it('does not warn when using consistent style', () => {
      const entries = [
        entry({ key: 'a', value: 'Hello {{name}}' }),
        entry({ key: 'b', value: 'Count: {{count}}' }),
      ]
      const result = validate(entries, defaultConfig)
      const interpWarnings = result.warnings.filter((w) => w.rule === 'consistentInterpolation')
      expect(interpWarnings).toHaveLength(0)
    })
  })

  describe('duplicate keys', () => {
    it('errors when same key appears twice in same namespace', () => {
      const entries = [
        entry({ key: 'nav.home', value: 'Home' }),
        entry({ key: 'nav.home', value: 'Home page' }),
      ]
      const result = validate(entries, defaultConfig)
      expect(result.errors).toContainEqual(
        expect.objectContaining({ rule: 'duplicateKeys', key: 'nav.home' }),
      )
      expect(result.isValid).toBe(false)
    })

    it('allows same key with different plural forms', () => {
      const entries = [
        entry({ key: 'items', value: '1 item', pluralForm: 'one' }),
        entry({ key: 'items', value: '{{count}} items', pluralForm: 'other' }),
      ]
      const result = validate(entries, defaultConfig)
      const dupErrors = result.errors.filter((e) => e.rule === 'duplicateKeys')
      expect(dupErrors).toHaveLength(0)
    })
  })

  describe('key separator', () => {
    it('errors when a key contains "::"', () => {
      const entries = [entry({ key: 'nav::home', value: 'Home' })]
      const result = validate(entries, defaultConfig)
      expect(result.errors).toContainEqual(
        expect.objectContaining({ rule: 'keySeparator', key: 'nav::home' }),
      )
      expect(result.isValid).toBe(false)
    })

    it('does not flag a normal single colon', () => {
      const entries = [entry({ key: 'nav:home', value: 'Home' })]
      const result = validate(entries, defaultConfig)
      const sepErrors = result.errors.filter((e) => e.rule === 'keySeparator')
      expect(sepErrors).toHaveLength(0)
    })

    it('fires even when all toggleable rules are disabled', () => {
      const entries = [entry({ key: 'a::b', value: 'x' })]
      const result = validate(entries, disabledConfig)
      expect(result.errors.some((e) => e.rule === 'keySeparator')).toBe(true)
    })
  })

  describe('empty values', () => {
    it('warns on empty string values', () => {
      const entries = [entry({ key: 'nav.home', value: '' })]
      const result = validate(entries, defaultConfig)
      expect(result.warnings).toContainEqual(
        expect.objectContaining({ rule: 'emptyValues', key: 'nav.home' }),
      )
    })
  })

  describe('all rules disabled', () => {
    it('returns no issues when all rules disabled', () => {
      const entries = [
        entry({ key: 'nav', value: 'Nav' }),
        entry({ key: 'nav.home', value: 'Home' }),
        entry({ key: 'nav.$bad', value: 'x' }),
      ]
      const result = validate(entries, disabledConfig)
      // Only always-on rules (duplicates, empty) should fire
      const toggleableIssues = [...result.errors, ...result.warnings].filter(
        (i) => !['duplicateKeys', 'emptyValues'].includes(i.rule),
      )
      expect(toggleableIssues).toHaveLength(0)
    })
  })

  describe('combined: multiple issues aggregated', () => {
    it('aggregates errors and warnings from multiple rules', () => {
      const entries = [
        entry({ key: 'nav', value: '' }),
        entry({ key: 'nav.home', value: 'Hello {{name}}' }),
        entry({ key: 'nav.about', value: 'About {company}' }),
        entry({ key: 'greeting', value: 'Hi', namespace: 'common' }),
        entry({ key: 'greeting', value: 'Hey', namespace: 'messages' }),
      ]
      const result = validate(entries, defaultConfig, ['common::old.key'])

      // key collision: nav + nav.home
      expect(result.errors.some((e) => e.rule === 'keyCollisions')).toBe(true)
      // cross-file: greeting in common + messages
      expect(result.warnings.some((w) => w.rule === 'crossFileCollisions')).toBe(true)
      // empty value: nav
      expect(result.warnings.some((w) => w.rule === 'emptyValues')).toBe(true)
      // consistent interpolation: mixed {{}} and {}
      expect(result.warnings.some((w) => w.rule === 'consistentInterpolation')).toBe(true)
      // orphaned: old.key
      expect(result.warnings.some((w) => w.rule === 'orphanedKeys')).toBe(true)

      expect(result.isValid).toBe(false)
    })
  })
})
