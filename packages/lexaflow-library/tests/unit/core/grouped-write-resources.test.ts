import { readFile, realpath, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { groupedWriteResources, runGroupedPipeline } from '../../../src/core/grouped-pipeline.js'
import { GroupConfigSchema } from '../../../src/types/group-engine.js'
import { cleanupProjects, project } from '../../integration/project-fixture.js'

afterEach(cleanupProjects)

async function resourcesFixture() {
  const fixture = await project({ text: 'Hello' }, { de: {}, fr: {} })
  const cwd = await realpath(fixture.cwd)
  const paths = {
    lockFile: join(cwd, '.lexaflow-lock.json'), outputDir: join(cwd, 'out'),
  }
  const config = GroupConfigSchema.parse({ ...fixture.config, ...paths })
  return { cwd, lockFile: paths.lockFile, config }
}

describe('grouped write resources', () => {
  it('canonicalizes relative source aliases and locks each repeated destination only once', async () => {
    const f = await resourcesFixture()
    await symlink('source.json', join(f.cwd, 'alias.json'))
    const sources = [{ file: 'alias.json', namespace: 'same' }, { file: './source.json', namespace: 'same' }]

    expect(await groupedWriteResources({ sources }, f.config, f.cwd)).toEqual({
      sources: sources.map(source => ({ ...source, file: join(f.cwd, 'source.json') })),
      configFiles: [], lockFile: f.lockFile,
      resources: [f.lockFile, join(f.cwd, 'out/de.json'), join(f.cwd, 'out/fr.json'), join(f.cwd, 'out/en.json')],
    })
  })

  it.each([
    { collision: 'source-config', file: 'settings.ts', configFile: 'settings.ts', error: 'Output, source, config and lock resource roles collide' },
    { collision: 'target-source', file: 'out/de.json', configFile: 'settings.ts', error: 'Output aliases source; resource roles collide' },
    { collision: 'reserved', file: 'journal.lexaflow-transaction.json', configFile: 'settings.ts', error: 'Output, source, config and lock resource roles collide' },
  ])('rejects a $collision collision even when other resources are ordinary', async ({ file, configFile, error }) => {
    const f = await resourcesFixture()
    const sources = [{ file: 'source.json', namespace: '' }, { file, namespace: 'common' }]
    await expect(groupedWriteResources({ sources, configFiles: [configFile] }, f.config, f.cwd)).rejects.toThrow(error)
  })

  it('allows a source file at the source-locale destination while retaining all target locks', async () => {
    const f = await resourcesFixture()
    expect(await groupedWriteResources({
      sources: [{ file: 'out/en.json', namespace: '' }], configFiles: ['settings.ts'],
    }, f.config, f.cwd)).toEqual({
      sources: [{ file: join(f.cwd, 'out/en.json'), namespace: '' }],
      configFiles: [join(f.cwd, 'settings.ts')], lockFile: f.lockFile,
      resources: [f.lockFile, join(f.cwd, 'out/de.json'), join(f.cwd, 'out/fr.json'), join(f.cwd, 'out/en.json')],
    })
  })

  it('keeps a partially translated nested append out of both arrays', async () => {
    const f = await project({ rows: [{ title: 'First', nested: ['Ready', 'Skipped'] }], label: 'Hello' }, { de: {} })
    f.respond(request => ({ translations: request.texts.filter(text => text.key !== 'rows.0.nested.1')
      .map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 1, pending: 3, failed: 3 })
    expect(await f.read()).toEqual({ label: 'DE Hello' })

    f.respond(request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 3, pending: 0, failed: 0 })
    expect(await f.read()).toEqual({ label: 'DE Hello', rows: [{ title: 'DE First', nested: ['DE Ready', 'DE Skipped'] }] })
  })

  it('reports the failing filesystem path when writing a target and a source artifact', async () => {
    const f = await project({ text: 'Hello' })
    const output = join(f.cwd, 'out/de.json')
    const sourceOutput = join(f.cwd, 'out/en.json')
    const reportedPaths = { target: `${output}.stage`, source: `${sourceOutput}.stage` }
    f.context.transactionBarrier = (point, journal) => {
      if (point === 'staged') throw Object.assign(new Error('Injected write failure'), {
        path: journal.locale === null ? reportedPaths.source : reportedPaths.target,
      })
    }
    expect(await runGroupedPipeline(f.context)).toMatchObject({
      translated: 0, sourceFilesWritten: 0,
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: 'WRITE_FAILED', file: reportedPaths.target, locale: 'de' }),
        expect.objectContaining({ code: 'WRITE_FAILED', file: reportedPaths.source }),
      ]),
    })
    for (const file of [output, sourceOutput, f.lockFile]) await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
