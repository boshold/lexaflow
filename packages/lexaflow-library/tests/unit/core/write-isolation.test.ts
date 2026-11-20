import { describe, expect, it } from 'vitest'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { buildRuntimeGroups } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import { isolateWriteFailures } from '../../../src/core/write-isolation.js'
import type { RuntimeTransactionOutput } from '../../../src/lock/transaction.js'
import type { LexaflowConfig } from '../../../src/types/config.js'

function groups(source: Record<string, unknown>) {
  const config: LexaflowConfig = { ...buildDefaultConfig(), sourceLocale: 'en', targetLocales: ['de'], outputFormat: 'vue-i18n', outputDir: '/project/out' }
  const parsed = buildSourceCatalog(source, { file: '/project/source.json', namespace: '' })
  return buildRuntimeGroups(parsed.entries, new Map([[parsed.file, parsed.tree]]), config)
}

function output(source: Record<string, unknown>, extra: Partial<RuntimeTransactionOutput> = {}): RuntimeTransactionOutput {
  const list = groups(source)
  return { kind: 'runtime', snapshot: { file: '/project/out/de.json', hash: null }, groups: list,
    values: new Map(list.map(group => [group.id, `DE ${group.runtimeKey.join('.')}`])), ...extra }
}

describe('isolateWriteFailures', () => {
  it('fails only the group at the error path', () => {
    const failures = isolateWriteFailures({ panel: { manual: 'Hand' } }, output({ panel: 'Panel', title: 'Title' }))
    expect(failures).toEqual([expect.objectContaining({ id: '["",["panel"]]', code: 'OUTPUT_COLLISION' })])
  })

  it('narrows an error without a path to the value that fails on its own', () => {
    const failures = isolateWriteFailures({ old: 'Old' }, output({ old: 'Old', title: 'Title' }, { prunes: [{ kind: 'property', path: ['old'] }] }))
    expect(failures).toEqual([expect.objectContaining({ id: '["",["old"]]', code: 'TRANSACTION_INVALID' })])
    expect(failures[0]?.message).not.toContain('every value')
  })

  it('withholds every value and says so when no single value fails', () => {
    const failures = isolateWriteFailures({ x: 'X' }, output({ title: 'Title', name: 'Name' }, { prunes: [{ kind: 'property', path: ['x', 'y'] }] }))
    expect(failures.map(failure => failure.id).sort()).toEqual(['["",["name"]]', '["",["title"]]'])
    expect(failures.every(failure => failure.message.includes('every value of this file was withheld'))).toBe(true)
  })

  it('returns nothing when the output renders', () => {
    expect(isolateWriteFailures(undefined, output({ title: 'Title' }))).toEqual([])
  })
})
