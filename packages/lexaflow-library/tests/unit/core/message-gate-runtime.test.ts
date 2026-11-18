import { describe, expect, it, vi } from 'vitest'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { validateCandidateGroup } from '../../../src/core/message-gate.js'
import { buildRuntimeGroups } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'

vi.mock('vue', () => { throw new Error('Host Vue must not be loaded by the message gate') })
vi.mock('vue-i18n', () => { throw new Error('Host Vue i18n must not be loaded by the message gate') })

describe('standalone compiler dependency', () => {
  it('validates a restored message while host Vue modules are unavailable', () => {
    const source = buildSourceCatalog({ hello: 'Hello {{name}}' }, { file: '/project/source.json', namespace: '' })
    const groups = buildRuntimeGroups(source.entries, new Map([[source.file, source.tree]]), {
      ...buildDefaultConfig(), sourceLocale: 'en', targetLocales: ['de'], outputFormat: 'vue-i18n',
    })
    const group = groups[0]
    if (!group) throw new Error('Missing test group')
    expect(validateCandidateGroup(group, 'Hallo {name}', {}).accepted).toBe(true)
    expect(validateCandidateGroup(group, 'Hallo {name', {}).accepted).toBe(false)
  })
})
