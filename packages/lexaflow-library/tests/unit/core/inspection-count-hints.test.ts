import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readInspectionSnapshot } from '../../../src/core/inspection-snapshot.js'
import { buildRuntimeGroups } from '../../../src/core/runtime-groups.js'
import { parseGroupedDocument } from '../../../src/emitters/grouped.js'

vi.mock('../../../src/core/runtime-groups.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/core/runtime-groups.js')>()
  return { ...original, buildRuntimeGroups: vi.fn(original.buildRuntimeGroups) }
})

vi.mock('../../../src/emitters/grouped.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/emitters/grouped.js')>()
  return { ...original, parseGroupedDocument: vi.fn(original.parseGroupedDocument) }
})

const directories: string[] = []
afterEach(async () => {
  vi.mocked(buildRuntimeGroups).mockClear()
  vi.mocked(parseGroupedDocument).mockClear()
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function inspect(en: string, pipePlurals = 'cldr') {
  const cwd = await mkdtemp(resolve('.inspection-count-hints-'))
  directories.push(cwd)
  await mkdir(join(cwd, 'out'))
  await writeFile(join(cwd, 'source.json'), JSON.stringify({ demo: { item: 'Anhänge', other: 'Ordner' } }))
  await writeFile(join(cwd, 'out/en.json'), JSON.stringify({ demo: { item: en, other: 'Folder' } }))
  const config = { sourceLocale: 'de', targetLocales: ['en'], sourceFiles: ['source.json'], outputDir: 'out',
    outputFormat: 'vue-i18n', adapter: 'fake', output: { pipePlurals } }
  return readInspectionSnapshot({ config, cwd, sources: [{ file: 'source.json', namespace: '' }], mode: 'lock-independent-validation' })
}

describe('inspection count hints', () => {
  it('builds target groups once when no target gives a hint', async () => {
    const snapshot = await inspect('Attachments')
    expect(snapshot.countHints.size).toBe(0)
    expect(buildRuntimeGroups).toHaveBeenCalledTimes(1)
  })

  it('rebuilds with the hints when a target gives one', async () => {
    const snapshot = await inspect('Attachment | Attachments')
    expect([...snapshot.countHints]).toEqual(['["",["demo","item"]]'])
    expect(buildRuntimeGroups).toHaveBeenCalledTimes(2)
    expect(vi.mocked(buildRuntimeGroups).mock.calls[1]?.[3]).toBe(snapshot.countHints)
    expect(snapshot.outputs.flatMap(output => output.groups).map(group => [group.id, group.countMessage]))
      .toEqual([['["",["demo","item"]]', true], ['["",["demo","other"]]', false]])
  })

  it('parses outputs for hints only when a group can take one', async () => {
    await inspect('Attachment | Attachments', 'source')
    expect(parseGroupedDocument).toHaveBeenCalledTimes(1)
    vi.mocked(parseGroupedDocument).mockClear()
    await inspect('Attachments')
    expect(parseGroupedDocument).toHaveBeenCalledTimes(2)
  })
})
