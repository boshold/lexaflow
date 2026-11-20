import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { afterEach, describe, expect, it } from 'vitest'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { inspectGroupedRecovery, recoverGroupedTransaction } from '../../src/core/grouped-recovery.js'
import { withWriteResources } from '../../src/lock/coordinator.js'
import { cleanupProjects, project } from './project-fixture.js'

afterEach(cleanupProjects)

async function interrupted() {
  const f = await project({ hello: 'Hello' }, { de: {}, fr: {} })
  f.context.transactionBarrier = async (point, journal) => {
    if (point === 'after-replace' && journal.locale === 'fr') throw new Error('simulated crash')
  }
  const result = await runGroupedPipeline(f.context)
  expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'RECOVERY_REQUIRED' })]))
  delete f.context.transactionBarrier
  return f
}

describe('recovery outside the current config scope', () => {
  it('a mutating run recovers a journal whose locale was removed from the config', async () => {
    const f = await interrupted()
    const config = { ...f.config, targetLocales: ['de'] }
    expect(await runGroupedPipeline({ ...f.context, config })).toMatchObject({ failed: 0 })
    expect((await readdir(f.cwd)).filter(name => name.includes('transaction'))).toEqual([])
    expect(await f.read('fr')).toEqual({ hello: 'FR Hello' })
    expect((await f.lock()).groups['["",["hello"]]']?.targets.fr?.origin).toBe('machine')
  })

  it('inspects and recovers explicitly through the library API', async () => {
    const f = await interrupted()
    const config = { ...f.config, targetLocales: ['de'], output: { path: '{outputDir}/moved/{locale}.json' } }
    expect(await inspectGroupedRecovery({ config, cwd: f.cwd })).toMatchObject({ outcome: 'after', ownerStatus: 'released', journal: { locale: 'fr' } })
    expect(await recoverGroupedTransaction({ config, cwd: f.cwd })).toMatchObject({ recovered: true, outcome: 'after' })
    expect(await inspectGroupedRecovery({ config, cwd: f.cwd })).toBeNull()
    expect(await recoverGroupedTransaction({ config, cwd: f.cwd })).toMatchObject({ recovered: false, outcome: 'none' })
    expect(await f.read('fr')).toEqual({ hello: 'FR Hello' })
  })

  it('recovers explicitly when the lock file is not in the directory of the outputs', async () => {
    const f = await project({ hello: 'Hello' }, { de: {}, fr: {} }, { lockFile: 'state/lock.json' })
    await mkdir(join(f.cwd, 'state'))
    f.context.transactionBarrier = async (point, journal) => {
      if (point === 'after-replace' && journal.locale === 'fr') throw new Error('simulated crash')
    }
    expect((await runGroupedPipeline(f.context)).diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'RECOVERY_REQUIRED' })]))
    expect(await inspectGroupedRecovery({ config: f.config, cwd: f.cwd })).toMatchObject({ outcome: 'after', journal: { locale: 'fr' } })
    expect(await recoverGroupedTransaction({ config: f.config, cwd: f.cwd })).toMatchObject({ recovered: true, outcome: 'after' })
    expect(await f.read('fr')).toEqual({ hello: 'FR Hello' })
  })

  it.each(['absolute', 'parent'] as const)('refuses a journal that names a %s path outside the project directory', async (kind) => {
    const f = await interrupted()
    const outside = await mkdtemp(join(tmpdir(), 'lexaflow-outside-'))
    try {
      const journalFile = (await readdir(f.cwd)).find(name => name.endsWith('.lexaflow-transaction.json'))
      if (journalFile === undefined) throw new Error('missing journal')
      const journalPath = join(f.cwd, journalFile)
      const journal = z.looseObject({ id: z.string(), resources: z.array(z.looseObject({ path: z.string() })) }).parse(JSON.parse(await readFile(journalPath, 'utf8')))
      const target = kind === 'absolute' ? join(outside, '.npmrc') : `${f.cwd}/../${outside.split('/').at(-1)}/.npmrc`
      const resource = journal.resources.find(item => item.path.endsWith('fr.json'))
      if (resource === undefined) throw new Error('missing fr resource')
      Object.assign(resource, { path: target, stagedPath: `${target}.lexaflow-${journal.id}.stage`, backupPath: null, beforeHash: null })
      await writeFile(journalPath, JSON.stringify(journal))
      await writeFile(join(outside, `.npmrc.lexaflow-${journal.id}.stage`), 'token=stolen')
      const result = await runGroupedPipeline({ ...f.context, config: { ...f.config, targetLocales: ['de'] } }).catch((error: unknown) => error)
      expect(result instanceof Error ? result.message : JSON.stringify(result)).toMatch(kind === 'absolute' ? /RECOVERY_CONFLICT .*outside the project directory/ : /RECOVERY_CONFLICT .*Malformed transaction journal/)
      expect((await readdir(outside)).sort()).toEqual([`.npmrc.lexaflow-${journal.id}.stage`])
    } finally { await rm(outside, { recursive: true, force: true }) }
  })

  it('fails fast instead of waiting when an outside resource is held while the run holds its own guards', async () => {
    const f = await interrupted()
    const config = { ...f.config, targetLocales: ['de'] }
    const started = performance.now()
    const outcome = await withWriteResources([join(f.cwd, 'out/fr.json')], () => runGroupedPipeline({ ...f.context, config }).then(() => 'recovered', (error: unknown) => error instanceof Error ? error.name : 'error'))
    expect(outcome).not.toBe('recovered')
    expect(performance.now() - started).toBeLessThan(5000)
    expect(await runGroupedPipeline({ ...f.context, config })).toMatchObject({ failed: 0 })
    expect(await f.read('fr')).toEqual({ hello: 'FR Hello' })
  })
})
