import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import JSON5 from 'json5'
import yaml from 'yaml'
import { TranslationLockSchema, TranslationLockV3Schema } from '../../src/config/schema.js'

const fixturesDir = resolve(import.meta.dirname, '../fixtures')

describe('fixture file validity', () => {
  it('source-flat.json is valid JSON', async () => {
    const content = await readFile(resolve(fixturesDir, 'source-flat.json'), 'utf-8')
    const parsed = JSON.parse(content)
    expect(Object.keys(parsed).length).toBeGreaterThan(0)
    // All values should be plain strings (flat format)
    for (const value of Object.values(parsed)) {
      expect(typeof value).toBe('string')
    }
  })

  it('source-nested.json is valid JSON with nested objects', async () => {
    const content = await readFile(resolve(fixturesDir, 'source-nested.json'), 'utf-8')
    const parsed = JSON.parse(content)
    expect(typeof parsed.nav).toBe('object')
    expect(typeof parsed.dashboard).toBe('object')
  })

  it('source-mixed.json has both flat keys and nested objects', async () => {
    const content = await readFile(resolve(fixturesDir, 'source-mixed.json'), 'utf-8')
    const parsed = JSON.parse(content)
    // Flat keys use dot notation
    expect(typeof parsed['nav.home']).toBe('string')
    // Nested keys use objects
    expect(typeof parsed.dashboard).toBe('object')
  })

  it('source-with-metadata.json contains $-prefixed metadata keys', async () => {
    const content = await readFile(resolve(fixturesDir, 'source-with-metadata.json'), 'utf-8')
    const parsed = JSON.parse(content)
    expect(parsed.dashboard.$context).toBeDefined()
    expect(parsed.dashboard.users.form.name.$value).toBe('Full Name')
    expect(parsed.dashboard.users.form.name.$example).toBe('John Doe')
    expect(parsed.dashboard.users.form.name.$note).toBe("Use the person's full legal name")
    expect(parsed.dashboard.users.form.name.$maxLength).toBe(80)
    expect(parsed.dashboard.users.count.$zero).toBeDefined()
    expect(parsed.dashboard.users.count.$one).toBeDefined()
    expect(parsed.dashboard.users.count.$other).toBeDefined()
    expect(parsed.friend.$male).toBeDefined()
    expect(parsed.friend.$female).toBeDefined()
  })

  it('source-with-metadata.yaml is valid YAML with multiline $context', async () => {
    const content = await readFile(resolve(fixturesDir, 'source-with-metadata.yaml'), 'utf-8')
    const parsed = yaml.parse(content)
    expect(parsed.dashboard.$context).toContain('Admin dashboard')
    expect(parsed.dashboard.$context).toContain('\n')
    expect(parsed.dashboard.users.form.$contextOverride).toBe('User edit form')
  })

  it('source-with-metadata.json5 is valid JSON5', async () => {
    const content = await readFile(resolve(fixturesDir, 'source-with-metadata.json5'), 'utf-8')
    const parsed = JSON5.parse(content)
    expect(parsed.dashboard.$context).toBe('Admin dashboard')
    expect(parsed.friend.$male).toBe('boyfriend')
  })

  it('source-flat-with-suffixed-metadata.json has flat keys with $-suffixed metadata (Style B)', async () => {
    const content = await readFile(resolve(fixturesDir, 'source-flat-with-suffixed-metadata.json'), 'utf-8')
    const parsed = JSON.parse(content)
    // Plain values
    expect(parsed['nav.home']).toBe('Home')
    expect(parsed['nav.about']).toBe('About Us')
    // $-suffixed metadata alongside flat keys
    expect(parsed['nav.home.$context']).toBe('Main navigation')
    expect(parsed['nav.home.$example']).toBe('Home link in navbar')
    expect(parsed['nav.about.$context']).toBe('Footer navigation')
  })

  it('source-mixed-with-metadata.json has flat strings and nested $-objects (Style D)', async () => {
    const content = await readFile(resolve(fixturesDir, 'source-mixed-with-metadata.json'), 'utf-8')
    const parsed = JSON.parse(content)
    // Flat string values
    expect(typeof parsed['nav.home']).toBe('string')
    expect(typeof parsed['dashboard.title']).toBe('string')
    // Nested $-object values
    expect(parsed['nav.about'].$value).toBe('About')
    expect(parsed['nav.about'].$context).toBe('Footer')
    expect(parsed['dashboard.users'].$value).toBe('Users')
    expect(parsed['dashboard.users'].$context).toBe('Admin section')
    expect(parsed['dashboard.users'].$example).toBe('List of users')
  })

  it('log-sample.json validates against TranslationLockSchema', async () => {
    const content = await readFile(resolve(fixturesDir, 'log-sample.json'), 'utf-8')
    const parsed = JSON.parse(content)
    const result = TranslationLockSchema.safeParse(parsed)
    expect(result.success).toBe(true)
  })

  it('lock-v3-sample.json validates against TranslationLockV3Schema', async () => {
    const content = await readFile(resolve(fixturesDir, 'lock-v3-sample.json'), 'utf-8')
    const result = TranslationLockV3Schema.safeParse(JSON.parse(content))
    expect(result.success).toBe(true)
  })

  it('expected-vue-i18n-output.json is valid JSON', async () => {
    const content = await readFile(resolve(fixturesDir, 'expected-vue-i18n-output.json'), 'utf-8')
    const parsed = JSON.parse(content)
    expect(parsed.nav.home).toBe('Startseite')
  })

  it('expected-i18next-output.json is valid JSON', async () => {
    const content = await readFile(resolve(fixturesDir, 'expected-i18next-output.json'), 'utf-8')
    const parsed = JSON.parse(content)
    expect(parsed.nav.home).toBe('Startseite')
    // i18next uses _suffix for plurals
    expect(parsed.dashboard.users.count_zero).toBeDefined()
    expect(parsed.dashboard.users.count_one).toBeDefined()
  })

  it('expected-entries.ts exports expected arrays', async () => {
    const { flatEntries, nestedEntries, metadataEntries } = await import('../fixtures/expected-entries.js')
    expect(flatEntries.length).toBeGreaterThan(0)
    expect(nestedEntries.length).toBeGreaterThan(0)
    expect(metadataEntries.length).toBeGreaterThan(0)

    // Verify structure
    for (const entry of flatEntries) {
      expect(entry).toHaveProperty('key')
      expect(entry).toHaveProperty('namespace')
      expect(entry).toHaveProperty('value')
      expect(entry).toHaveProperty('baseKey')
    }
  })

  it('mock-deepl-response.ts exports valid mock data', async () => {
    const { mockBatchResult, mockBatchResultWithErrors, mockAdapterStatusAvailable, mockAdapterStatusUnavailable } =
      await import('../fixtures/mock-deepl-response.js')

    expect(mockBatchResult.translations.length).toBeGreaterThan(0)
    expect(mockBatchResult.billedCharacters).toBeGreaterThan(0)

    expect(mockBatchResultWithErrors.errors).toBeDefined()
    expect(mockBatchResultWithErrors.errors!.length).toBeGreaterThan(0)

    expect(mockAdapterStatusAvailable.available).toBe(true)
    expect(mockAdapterStatusUnavailable.available).toBe(false)
  })
})
