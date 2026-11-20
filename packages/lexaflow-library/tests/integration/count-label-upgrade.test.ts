import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { adoptGroupedOutputs } from '../../src/core/grouped-adopt.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { createGroupedInspectionServices } from '../../src/core/grouped-status.js'
import { parseGroupLock } from '../../src/lock/v8-codec.js'
import type { TranslationAdapter } from '../../src/types/adapter.js'

const directories: string[] = []
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }) })

const loans = '["",["loans"]]'
const marked = { loans: { $value: 'Loans ({count})', $countMessage: true } }

/** A label that 0.8.4 expanded to plural forms, adopted as it is */
async function adoptedPluralTarget() {
  const cwd = await mkdtemp(resolve('.count-label-upgrade-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(marked))
  await mkdir(join(cwd, 'out'))
  await writeFile(join(cwd, 'out/es.json'), JSON.stringify({ loans: 'Préstamo | Préstamos ({count})' }))
  const config = { sourceLocale: 'en', targetLocales: ['es'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n',
    adapter: 'fake', interpolation: { prefix: '{', suffix: '}' }, output: { pipePlurals: 'cldr' } }
  const sources = [{ file: 'source.json', namespace: '' }]
  await adoptGroupedOutputs({ cwd, config, sources }, { locales: ['es'] })
  const lockFile = join(cwd, '.lexaflow-lock.json')
  expect(parseGroupLock(await readFile(lockFile, 'utf8'), lockFile).groups[loans]?.targets.es?.origin).toBe('baseline')
  const adapter: TranslationAdapter = { name: 'fake', validateConfig: vi.fn(), checkStatus: async () => ({ available: true }),
    translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Préstamos (<x id="1">count</x>)' })) })) }
  const context = { cwd, config, sources, createAdapter: () => adapter }
  const validate = () => createGroupedInspectionServices({ cwd, config, sources }).validate()
  const output = async () => z.record(z.string(), z.string()).parse(JSON.parse(await readFile(join(cwd, 'out/es.json'), 'utf8')))
  return { cwd, adapter, context, validate, output }
}

describe('upgrading a count label with an adopted plural target', () => {
  it('keeps the protected target and names the two ways out', async () => {
    const f = await adoptedPluralTarget()
    await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ loans: 'Loans ({count})' }))
    await runGroupedPipeline(f.context, {})
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect((await f.output()).loans).toBe('Préstamo | Préstamos ({count})')
    const result = await f.validate()
    expect(result.errors).toEqual([expect.objectContaining({ rule: 'MESSAGE_FORMS_INVALID', locale: 'es',
      message: expect.stringContaining("translate --human-edits replace --keys 'loans'") })])
    expect(result.errors[0]?.message).toContain('$countMessage: true')
  })

  it('replaces it as one form with --human-edits replace', async () => {
    const f = await adoptedPluralTarget()
    await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ loans: 'Loans ({count})' }))
    await runGroupedPipeline(f.context, { humanEdits: 'replace', keys: 'loans' })
    expect(f.adapter.translateBatch).toHaveBeenCalledOnce()
    expect((await f.output()).loans).toBe('Préstamos ({count})')
    expect((await f.validate()).errors).toEqual([])
  })

  it('keeps its forms valid and unchanged with $countMessage: true', async () => {
    const f = await adoptedPluralTarget()
    await runGroupedPipeline(f.context, {})
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect((await f.output()).loans).toBe('Préstamo | Préstamos ({count})')
    expect((await f.validate()).errors).toEqual([])
  })
})
