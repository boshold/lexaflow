import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecutionStoppedError } from '../../src/core/execution-control.js'
import { adoptGroupedOutputs } from '../../src/core/grouped-adopt.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { providerReceiptSuffix } from '../../src/core/provider-receipt.js'
import { cleanupProjects, project } from './project-fixture.js'

afterEach(cleanupProjects)
const hello = '["",["hello"]]'

describe('--reset-lock is scoped to the selected locales', () => {
  it('adopt --reset-lock --locales fr keeps de state and counts cleared states', async () => {
    const f = await project({ hello: 'Hello' }, { de: {}, fr: {} })
    await runGroupedPipeline(f.context)
    const before = await f.lock()
    const result = await adoptGroupedOutputs(f.adoptContext, { locales: ['fr'], resetLock: true })
    expect(result).toMatchObject({ written: true, cleared: 1, locales: [{ locale: 'fr', adopted: 1 }] })
    const after = await f.lock()
    expect(after.groups[hello]?.targets.de).toEqual(before.groups[hello]?.targets.de)
    expect(after.groups[hello]?.targets.fr?.origin).toBe('baseline')
  })

  it('translate --reset-lock --locales fr keeps de state', async () => {
    const f = await project({ hello: 'Hello', bye: 'Bye' }, { de: {}, fr: {} })
    await runGroupedPipeline(f.context)
    const before = await f.lock()
    await runGroupedPipeline(f.context, { resetLock: true, locales: ['fr'] })
    const after = await f.lock()
    expect(after.groups[hello]?.targets.de).toEqual(before.groups[hello]?.targets.de)
    expect(after.groups[hello]?.targets.fr).toBeUndefined()
    expect(after.revision).toBe(before.revision + 1)
  })

  it('replaces an unreadable lock wholesale and reports which locales lost state', async () => {
    const f = await project({ hello: 'Hello' }, { de: { hello: 'Hallo' }, fr: { hello: 'Bonjour' } })
    await writeFile(f.lockFile, '{"version":7,"entries":{}}')
    const result = await adoptGroupedOutputs(f.adoptContext, { locales: ['fr'], resetLock: true })
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'LOCK_REPLACED', severity: 'warning',
      message: expect.stringContaining('de now have no recorded state') })]))
    expect(Object.keys((await f.lock()).groups[hello]?.targets ?? {})).toEqual(['fr'])
  })

  it('keeps the translations of a cancelled run that replaces an unreadable lock', async () => {
    const f = await project({ hello: 'Hello' }, { de: {} })
    await writeFile(f.lockFile, '{"version":7,"entries":{}}')
    const controller = new AbortController()
    f.respond((request) => {
      controller.abort()
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }
    })
    const result = await runGroupedPipeline(f.context, { resetLock: true, signal: controller.signal })
    expect(result).toMatchObject({ translated: 1, failed: 0 })
    expect(result.diagnostics.map(diagnostic => diagnostic.code)).not.toContain('WRITE_FAILED')
    expect(await f.read('de')).toEqual({ hello: 'DE Hello' })
    expect((await f.lock()).groups[hello]?.targets.de?.origin).toBe('machine')
  })

  it.each(['CANCELLED', 'DEADLINE_EXCEEDED'] as const)('preserves the readable lock and skips pruning after a partial %s run', async code => {
    const f = await project({ hello: 'Hello', obsolete: 'Old' }, { de: {}, fr: {}, es: {} })
    await runGroupedPipeline(f.context)
    const before = await f.lock()
    const outputFiles = ['en', 'fr', 'es'].map(locale => join(f.cwd, 'out', `${locale}.json`))
    const outputBytes = await Promise.all(outputFiles.map(file => readFile(file)))
    await f.writeSource({ hello: 'Updated' })
    f.calls.length = 0
    f.respond(request => {
      if (request.targetLocale === 'fr') throw new ExecutionStoppedError(code)
      return { translations: request.texts.map(({ id }) => ({ id, translatedValue: 'DE Updated' })) }
    })

    const stopped = await runGroupedPipeline(f.context, { resetLock: true, prune: true, humanEdits: 'replace', locales: ['de', 'fr'] })
    expect(stopped).toMatchObject({ translated: 1, pending: 1, failed: 0, sourceFilesWritten: 0 })
    expect(stopped.cancelled).toBe(code === 'CANCELLED' ? true : undefined)
    expect(stopped.deadlineExceeded).toBe(code === 'DEADLINE_EXCEEDED' ? true : undefined)
    expect(f.calls.map(request => [request.targetLocale, request.texts.map(text => text.value)])).toEqual([
      ['de', ['Updated']], ['fr', ['Updated']],
    ])
    expect(await f.read()).toEqual({ hello: 'DE Updated', obsolete: 'DE Old' })
    expect(await Promise.all(outputFiles.map(file => readFile(file)))).toEqual(outputBytes)
    const lock = await f.lock()
    expect(lock.revision).toBe(before.revision + 1)
    expect(lock.groups['["",["obsolete"]]']).toEqual(before.groups['["",["obsolete"]]'])
    const target = lock.groups[hello]?.targets.de
    expect(target?.origin).toBe('machine')
    expect(target?.inputHash).not.toBe(before.groups[hello]?.targets.de?.inputHash)
    expect(lock.groups[hello]?.targets).toEqual({ ...before.groups[hello]?.targets, de: target })
    expect(stopped.diagnostics).toContainEqual(expect.objectContaining({ code: 'PROVIDER_COST_UNKNOWN', severity: 'warning' }))
    expect(await readFile(f.lockFile + providerReceiptSuffix, 'utf8')).toBe('')
    expect((await readdir(f.cwd)).sort()).toEqual(['.lexaflow-lock.json', `.lexaflow-lock.json${providerReceiptSuffix}`, 'out', 'source.json'])
    expect((await readdir(join(f.cwd, 'out'))).sort()).toEqual(['de.json', 'en.json', 'es.json', 'fr.json'])
  })
})
