import { describe, expect, it, vi } from 'vitest'
import { composeGroupEngine, GroupEngineError, resolveGroupReviewPolicy } from '../../../src/api/group-engine.js'
import { GroupConfigSchema, GroupGatePolicySchema } from '../../../src/types/group-engine.js'
import type { GroupEngineServices } from '../../../src/types/group-engine.js'
import { reviewPolicyHash } from '../../../src/lock/review-policy.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import { buildRuntimeGroups, groupInputHash } from '../../../src/core/runtime-groups.js'

function fakeServices(): GroupEngineServices {
  return {
    translate: vi.fn(async () => ({ translated: 0, pending: 0, skipped: 0, failed: 0, errors: [], duration: 0, toTranslate: 0, protected: 0, untracked: 0, invalid: 0, sourceFilesWritten: 0, diagnostics: [] })),
    validate: vi.fn(async () => ({ errors: [], warnings: [], isValid: true })),
    status: vi.fn(async () => ({ totalKeys: 0, locales: [], diagnostics: [] })),
    qa: vi.fn(async () => ({ findings: [], checked: {}, missing: {}, errors: 0, warnings: 0, infos: 0, reviewed: 0, diagnostics: [] })),
    review: vi.fn(async () => ({ locales: [], correctedIds: {}, duration: 0 })),
    adopt: vi.fn(async () => ({ locales: [], cleared: 0, written: false, invalid: 0, diagnostics: [] })),
    suggestGlossary: vi.fn(async () => ({ terms: [], glossary: {}, added: {}, pending: 0, errors: [], warnings: [] })),
    mergeLocks: vi.fn(async () => ({ added: 0, unchanged: 0, conflicts: [], written: false })),
    watch: vi.fn(async () => ({ closed: Promise.resolve(), stop: async () => {} })),
    stopWatch: vi.fn(async () => {}),
  }
}

const configInput = { targetLocales: ['en', 'fr'], sourceFiles: ['source/*.json'], outputFormat: 'nuxt-i18n', adapter: 'ai', ai: { provider: 'anthropic' } }

describe('group engine facade', () => {
  it('constructs without invoking supplied work and forwards every method once', async () => {
    const services = fakeServices()
    const engine = composeGroupEngine(services)
    for (const method of Object.values(services)) expect(method).not.toHaveBeenCalled()
    const options = { mode: 'missing', humanEdits: 'replace', locales: ['en'] } as const
    const request = { ...options, locales: [...options.locales] }
    expect(await engine.translate(request)).toEqual(await fakeServices().translate())
    await engine.validate()
    await engine.status({ locales: ['fr'] })
    await engine.qa({ keys: 'navigation.*' })
    await engine.review({ checks: ['script'], dry: true })
    await engine.adopt({ locales: ['en'] })
    await engine.suggestGlossary({ locales: ['fr'] })
    await engine.mergeLocks({ sources: [{ file: 'other.lock', namespace: 'other' }] })
    await engine.watch(request)
    await engine.stopWatch()
    for (const method of Object.values(services)) expect(method).toHaveBeenCalledTimes(1)
    expect(services.translate).toHaveBeenCalledWith(request)
    expect(services.watch).toHaveBeenCalledWith(request)
  })

  it('preserves service receiver and typed failures', async () => {
    const services = fakeServices()
    const error = new GroupEngineError({ code: 'LOCK_VERSION_UNSUPPORTED', message: 'Rebuild the old lock.', exitCode: 2 })
    services.validate = async function () {
      expect(this).toBe(services)
      throw error
    }
    await expect(composeGroupEngine(services).validate()).rejects.toBe(error)
    expect(error.name).toBe('GroupCommandError')
    expect(() => new GroupEngineError({ code: 'unsafe code', message: '', exitCode: 0 })).toThrow()
  })
})

describe('group configuration and policy contracts', () => {
  it('defaults canonical grouped policy', () => {
    const config = GroupConfigSchema.parse(configInput)
    expect(config.translation).toMatchObject({ mode: 'incremental', humanEdits: 'preserve' })
    expect(config.handWrittenLocales).toEqual([])
    expect(config.validation).toMatchObject({ htmlMessages: 'reject', linkFallbackLocales: {} })
    expect(config.ai?.termNotes).toEqual({})
    expect(GroupConfigSchema.parse({ ...configInput, outputFormat: 'vue-i18n' }).validation.htmlMessages).toBe('allow')
    expect(GroupConfigSchema.parse({ ...configInput, validation: { htmlMessages: 'allow', linkFallbackLocales: { en: ['fr', 'fr', 'en'] } } }).validation.linkFallbackLocales).toEqual({ en: ['fr', 'en'] })
  })

  it('rejects invalid modes, policies, handwritten locales and QA boundaries', () => {
    for (const patch of [
      { translation: { mode: 'all' } }, { translation: { humanEdits: 'erase' } },
      { handWrittenLocales: ['de'] }, { qa: { pluralForms: { minLengthRatio: 0 } } },
      { validation: { htmlMessages: 'escape' } }, { ai: { provider: 'anthropic', termNotes: { job: { note: '' } } } },
    ]) expect(GroupConfigSchema.safeParse({ ...configInput, ...patch }).success).toBe(false)
  })

  it('resolves qa.severity per locale for the review policy hash', () => {
    const hash = (severity: unknown, locale: string) => reviewPolicyHash(resolveGroupReviewPolicy(GroupConfigSchema.parse({ ...configInput, qa: { severity } }), locale))
    const plain = hash({ glossary: 'error' }, 'en')
    expect(hash({ glossary: { '*': 'error' } }, 'en')).toBe(plain)
    expect(hash({ glossary: { '*': 'error', fr: 'info' } }, 'en')).toBe(plain)
    expect(hash({ glossary: { '*': 'error', en: 'info' } }, 'en')).not.toBe(plain)
    expect(hash({ glossary: { fr: 'info' } }, 'en')).toBe(hash({}, 'en'))
    expect(reviewPolicyHash(resolveGroupReviewPolicy(GroupConfigSchema.parse(configInput), 'en'))).toBe(hash({}, 'en'))
  })

  it('preserves normalized note forms and own prototype keys in locale review policy', () => {
    const notes = Object.fromEntries([['job', { note: '  A service visit  ', forms: [' jobs '] }], ['__proto__', ' A literal product term ']])
    const config = GroupConfigSchema.parse({
      ...configInput, handWrittenLocales: ['fr'],
      ai: { provider: 'anthropic', termNotes: notes, glossary: { en: { job: 'visit' } }, customInstructions: { '*': ['Keep names'], en: ['Use concise English'] }, formalityPerLocale: { en: 'less' } },
      qa: { script: { allow: { '*': ['漢'], en: ['К'] } }, pluralForms: { minLengthRatio: 0.6 }, severity: { script: 'info', 'plural-forms': 'warning' } },
    })
    const policy = resolveGroupReviewPolicy(config, 'en')
    expect(policy.termNotes).toEqual(Object.fromEntries([['job', { note: 'A service visit', forms: ['jobs'] }], ['__proto__', { note: 'A literal product term' }]]))
    expect(Object.hasOwn(policy.termNotes, '__proto__')).toBe(true)
    expect(policy.customInstructions).toEqual(['Keep names', 'Use concise English'])
    expect(policy.formality).toBe('less')
    expect(policy.glossary).toEqual({ job: 'visit' })
    const changed = GroupConfigSchema.parse({ ...config, ai: { ...config.ai, termNotes: { job: 'A different meaning' } } })
    expect(reviewPolicyHash(policy)).not.toBe(reviewPolicyHash(resolveGroupReviewPolicy(changed, 'en')))
    const catalog = buildSourceCatalog({ job: 'Service visit' }, { namespace: 'main', file: '/project/source.json' })
    const trees = new Map([[catalog.file, catalog.tree]])
    expect(buildRuntimeGroups(catalog.entries, trees, config).map(groupInputHash))
      .toEqual(buildRuntimeGroups(catalog.entries, trees, changed).map(groupInputHash))
    expect(GroupGatePolicySchema.parse({ producer: 'adopt', qa: config.qa }).producer).toBe('adopt')
    expect(GroupGatePolicySchema.parse({ producer: 'translation', qa: config.qa }).qa?.script?.allow).toEqual({ '*': ['漢'], en: ['К'] })
  })
})
