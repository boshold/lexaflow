import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { createEngine } from '../../src/api/engine.js'
import { runReview } from '../../src/core/review.js'
import { I18nextEmitter } from '../../src/emitters/i18next.js'
import { hash } from '../../src/lock/hasher.js'
import { LockManager } from '../../src/lock/manager.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import type { QaResult } from '../../src/types/qa.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const LOCALES = ['fr', 'es', 'it', 'nl', 'pl']
const translation = { concurrency: 1, retries: 0, failureMode: 'continue' } as const

/** `dashboard` stays "Dashboard" in every locale; `report` is translated except in fr */
async function project(): Promise<{ dir: string; config: LexaflowConfig }> {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-qa-unchanged-'))
  dirs.push(dir)
  const source = { dashboard: 'Dashboard', report: 'Monthly report' }
  writeFileSync(join(dir, 'app.json'), JSON.stringify(source))
  const reports: Record<string, string> = { fr: 'Monthly report', es: 'Informe mensual', it: 'Rapporto mensile', nl: 'Maandrapport', pl: 'Raport miesięczny' }
  const lock = new LockManager(join(dir, 'lock.json'))
  const value = await lock.read()
  for (const locale of LOCALES) {
    mkdirSync(join(dir, 'output', locale), { recursive: true })
    writeFileSync(join(dir, 'output', locale, 'app.json'), JSON.stringify({ dashboard: 'Dashboard', report: reports[locale] }))
  }
  for (const [key, text] of Object.entries(source)) {
    value.entries[`app::${key}::::`] = {
      sourceHash: hash(text),
      targets: Object.fromEntries(LOCALES.map(locale => [locale, hash(key === 'dashboard' ? 'Dashboard' : reports[locale]!)])),
    }
  }
  await lock.write(value)
  const config: LexaflowConfig = {
    sourceLocale: 'en',
    targetLocales: LOCALES,
    sourceFiles: ['app.json'],
    outputFormat: 'i18next',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, 'lock.json'),
    interpolation: { prefix: '{{', suffix: '}}' },
    contextSeparator: ' > ',
    output: { namespaceMode: 'separate', indent: 2, sortKeys: true, flatKeys: false },
    watch: { debounce: 500 },
    translation,
    validation: { keyCollisions: true, crossFileCollisions: false, requiredSuffixes: [], orphanedKeys: 'ignore', dollarCheck: true, consistentInterpolation: true },
    adapter: 'ai',
    ai: AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false }),
    qa: { severity: { leftover: 'off' } },
  }
  return { dir, config }
}

async function qa(dir: string, config: LexaflowConfig): Promise<QaResult> {
  const cwd = process.cwd()
  process.chdir(dir)
  try {
    return await createEngine(config).qa()
  } finally {
    process.chdir(cwd)
  }
}

describe('ranked unchanged', () => {
  it('reports an international word as info with leftover off and a value unchanged in one locale as warning', async () => {
    const { dir, config } = await project()
    const result = await qa(dir, config)
    const unchanged = result.findings.filter(finding => finding.check === 'unchanged').map(finding => `${finding.locale} ${finding.key} ${finding.severity}: ${finding.message}`)
    expect(unchanged).toEqual([
      ...LOCALES.map(locale => `${locale} dashboard info: same as the source (also in 4 of 4 other locales)`),
      'fr report warning: same as the source',
    ].sort((a, b) => LOCALES.indexOf(a.split(' ')[0]!) - LOCALES.indexOf(b.split(' ')[0]!)))
    expect(result).toMatchObject({ warnings: 1, infos: 5 })
  })

  it('review sends the info findings of unchanged only when the check is named', async () => {
    const { dir, config } = await project()
    const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false })
    const adapter = (responses: Array<{ json: unknown }>) => new AiAdapter(ai, translation, {
      model: scriptedModel([]),
      reviewModel: scriptedModel(responses),
      interpolation: config.interpolation,
    })
    const emitter = new I18nextEmitter({ namespaceMode: 'separate' })
    const byDefault = await runReview({ config, adapter: adapter([]), emitter, cwd: dir }, { locales: ['es'] })
    expect(byDefault.locales[0]).toMatchObject({ selected: 0 })
    const named = await runReview({ config, adapter: adapter([{ json: { corrections: [] } }]), emitter, cwd: dir }, { locales: ['es'], checks: ['unchanged'] })
    expect(named.locales[0]).toMatchObject({ selected: 1, reviewed: 1 })
  })

  it('review with minSeverity warning sends the unchanged warning and not the international word', async () => {
    const { dir, config } = await project()
    const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false })
    const reviewModel = scriptedModel([{ json: { corrections: [] } }])
    const adapter = new AiAdapter(ai, translation, { model: scriptedModel([]), reviewModel, interpolation: config.interpolation })
    const emitter = new I18nextEmitter({ namespaceMode: 'separate' })
    const result = await runReview({ config, adapter, emitter, cwd: dir }, { locales: ['fr'], checks: ['unchanged'], minSeverity: 'warning' })
    expect(result.locales[0]).toMatchObject({ selected: 1, reviewed: 1 })
    const text = reviewModel.doGenerateCalls[0]!.prompt
      .filter(message => message.role === 'user')
      .flatMap(message => message.content)
      .flatMap(part => part.type === 'text' ? [part.text] : [])
      .join('')
    const items = z.object({ items: z.array(z.object({ source: z.string(), flags: z.array(z.string()) })) }).parse(JSON.parse(text)).items
    expect(items).toEqual([{ source: 'Monthly report', flags: ['unchanged: same as the source'] }])
  })
})
