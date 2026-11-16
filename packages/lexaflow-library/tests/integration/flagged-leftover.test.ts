import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { runPipeline } from '../../src/core/engine.js'
import { I18nextEmitter } from '../../src/emitters/i18next.js'
import { LockManager, withReviewed } from '../../src/lock/manager.js'
import { withAcceptedChecks } from '../../src/lock/review-memory.js'
import { createEngine } from '../../src/api/engine.js'
import type { TranslateBatchRequest, TranslationAdapter } from '../../src/types/adapter.js'
import type { AiConfig, LexaflowConfig } from '../../src/types/config.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'

const testDirs: string[] = []

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const translation = { concurrency: 1, retries: 2, failureMode: 'continue' } as const

function setup(review: AiConfig['review']): { dir: string; config: LexaflowConfig; ai: AiConfig } {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-flagged-leftover-'))
  testDirs.push(dir)
  writeFileSync(join(dir, 'common.json'), JSON.stringify({
    edit: 'Lieferung bearbeiten',
    open: 'Kran öffnen',
  }))
  const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review, batchSize: 10 })
  const config: LexaflowConfig = {
    sourceLocale: 'de',
    targetLocales: ['en'],
    sourceFiles: ['common.json'],
    outputFormat: 'i18next',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    interpolation: { prefix: '{{', suffix: '}}' },
    contextSeparator: ' > ',
    output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false },
    watch: { debounce: 500 },
    translation,
    validation: {
      keyCollisions: true,
      crossFileCollisions: true,
      requiredSuffixes: [],
      orphanedKeys: 'ignore',
      dollarCheck: true,
      consistentInterpolation: true,
    },
    adapter: 'ai',
    ai,
  }
  return { dir, config, ai }
}

function recordingAdapter(requests: TranslateBatchRequest[]): TranslationAdapter {
  return {
    name: 'ai',
    async translateBatch(request) {
      requests.push(request)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }
    },
    async checkStatus() {
      return { available: true }
    },
    validateConfig() {},
  }
}

describe('flagged review with the leftover check', () => {
  it('sends a value that keeps a source word to the review model and writes the correction', async () => {
    const { dir, config, ai } = setup('flagged')
    const model = scriptedModel([{
      json: { items: [{ id: '1', text: 'Edit Lieferung' }, { id: '2', text: 'Open crane' }] },
    }])
    const reviewModel = scriptedModel([{
      json: { corrections: [{ id: '1', text: 'Edit delivery', reason: 'German word left' }] },
    }])
    const adapter = new AiAdapter(ai, translation, { model, reviewModel, interpolation: config.interpolation })

    const result = await runPipeline({ config, adapter, emitter: new I18nextEmitter({ namespaceMode: 'merge' }), cwd: dir })

    expect(result).toMatchObject({ translated: 2, failed: 0, reviewFlagged: { en: { flagged: 1, total: 2 } } })
    expect(JSON.parse(readFileSync(join(dir, 'output', 'en.json'), 'utf8'))).toEqual({
      edit: 'Edit delivery',
      open: 'Open crane',
    })
    const prompt = JSON.stringify(reviewModel.doGenerateCalls[0]!.prompt)
    expect(prompt).toContain('leftover: source-language words: Lieferung')
    expect(prompt).not.toContain('Kran öffnen')
  })

  it('builds no leftover index with review true or false, or with the check off', async () => {
    for (const review of [true, false] as const) {
      const { dir, config } = setup(review)
      const requests: TranslateBatchRequest[] = []
      await runPipeline({ config, adapter: recordingAdapter(requests), emitter: new I18nextEmitter({ namespaceMode: 'merge' }), cwd: dir })
      expect(requests).toHaveLength(1)
      expect(requests[0]!.leftover).toBeUndefined()
    }
    const { dir, config } = setup('flagged')
    const requests: TranslateBatchRequest[] = []
    await runPipeline({
      config: { ...config, qa: { severity: { leftover: 'off' } } },
      adapter: recordingAdapter(requests),
      emitter: new I18nextEmitter({ namespaceMode: 'merge' }),
      cwd: dir,
    })
    expect(requests[0]!.leftover).toBeUndefined()
  })

  it('passes the index and the outputs of the other locales with review flagged', async () => {
    const { dir, config } = setup('flagged')
    writeFileSync(join(dir, 'common.json'), JSON.stringify({ edit: 'Lieferung bearbeiten', open: 'Kran öffnen' }))
    mkdirSync(join(dir, 'output'))
    writeFileSync(join(dir, 'output', 'fr.json'), JSON.stringify({ edit: 'Modifier la livraison' }))
    const requests: TranslateBatchRequest[] = []
    await runPipeline({
      config: { ...config, targetLocales: ['en', 'fr'] },
      adapter: recordingAdapter(requests),
      emitter: new I18nextEmitter({ namespaceMode: 'merge' }),
      cwd: dir,
    })
    expect(requests).toHaveLength(2)
    expect(requests[0]!.leftover?.index).toBeDefined()
    expect(requests[0]!.leftover?.otherTargets?.('common::edit::::')).toEqual(['Modifier la livraison'])
    expect(requests[1]!.leftover?.otherTargets?.('common::edit::::')).toEqual([])
  })
})

describe('flagged review with review memory', () => {
  it('does not send a retranslated value that equals a value the reviewer accepted with the same checks', async () => {
    const { dir, config, ai } = setup('flagged')
    writeFileSync(join(dir, 'common.json'), JSON.stringify({ edit: 'Lieferung bearbeiten' }))
    const emitter = new I18nextEmitter({ namespaceMode: 'merge' })
    const answer = { json: { items: [{ id: '1', text: 'Edit Lieferung' }] } }
    const first = new AiAdapter(ai, translation, {
      model: scriptedModel([answer]),
      reviewModel: scriptedModel([{ json: { corrections: [] } }]),
      interpolation: config.interpolation,
    })
    const initial = await runPipeline({ config, adapter: first, emitter, cwd: dir })
    expect(initial.reviewFlagged).toEqual({ en: { flagged: 1, total: 1 } })
    const manager = new LockManager(config.lockFile)
    const lock = await manager.read()
    const id = Object.keys(lock.entries)[0]!
    lock.entries[id] = withReviewed(lock.entries[id]!, 'en', 'Edit Lieferung', ['leftover'])
    await manager.write(lock)

    const reviewModel = scriptedModel([])
    const again = new AiAdapter(ai, translation, { model: scriptedModel([answer]), reviewModel, interpolation: config.interpolation })
    const result = await runPipeline({ config, adapter: again, emitter, cwd: dir }, { force: true })

    expect(result).toMatchObject({ translated: 1, failed: 0, reviewFlagged: { en: { flagged: 0, total: 1 } } })
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
  })
})

describe('flagged review writes the review memory', () => {
  it('a confirmed flagged value no longer fails qa --since and counts as reviewed', async () => {
    const { dir, config: base, ai: baseAi } = setup('flagged')
    const ai = { ...baseAi, glossary: { en: { Lieferung: 'delivery' } } }
    const config = { ...base, ai }
    writeFileSync(join(dir, 'common.json'), JSON.stringify({ edit: 'Lieferung bearbeiten' }))
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' })
    }
    git('init', '-q', '-b', 'main')
    git('add', '.')
    git('commit', '-q', '-m', 'source')

    const reviewModel = scriptedModel([{ json: { corrections: [] } }])
    const adapter = new AiAdapter(ai, translation, {
      model: scriptedModel([{ json: { items: [{ id: '1', text: 'Edit shipment' }] } }]),
      reviewModel,
      interpolation: config.interpolation,
    })
    const translated = await runPipeline({ config, adapter, emitter: new I18nextEmitter({ namespaceMode: 'merge' }), cwd: dir })
    expect(translated.reviewFlagged).toEqual({ en: { flagged: 1, total: 1 } })
    expect(reviewModel.doGenerateCalls).toHaveLength(1)

    const cwd = process.cwd()
    process.chdir(dir)
    try {
      const result = await createEngine(config).qa({ since: 'HEAD' })
      expect(result.newFindings?.map(finding => `${finding.check}:${finding.reviewed === true}`)).toEqual(['glossary:true'])
      expect(result).toMatchObject({ errors: 0, warnings: 0, reviewed: 1 })
    } finally {
      process.chdir(cwd)
    }
  })

  it('a corrected flagged value remembers the checks that still flag the correction', async () => {
    const { dir, config: base, ai: baseAi } = setup('flagged')
    const ai = { ...baseAi, glossary: { en: { Lieferung: 'delivery' } } }
    const config = { ...base, ai }
    writeFileSync(join(dir, 'common.json'), JSON.stringify({ edit: 'Lieferung bearbeiten' }))
    const adapter = new AiAdapter(ai, translation, {
      model: scriptedModel([{ json: { items: [{ id: '1', text: 'Edit shipment' }] } }]),
      reviewModel: scriptedModel([{ json: { corrections: [{ id: '1', text: 'edit delivery', reason: 'Glossary term' }] } }]),
      interpolation: config.interpolation,
    })
    await runPipeline({ config, adapter, emitter: new I18nextEmitter({ namespaceMode: 'merge' }), cwd: dir })
    const lock = await new LockManager(config.lockFile).read()
    expect(Object.values(lock.entries)[0]?.reviewed).toEqual({ en: withAcceptedChecks(undefined, 'edit delivery', ['capitalization']) })
  })
})

describe('flagged review with the inconsistent check', () => {
  it('flags a fresh translation that differs from the majority translation of its source', async () => {
    const { dir, config, ai } = setup('flagged')
    const emitter = new I18nextEmitter({ namespaceMode: 'merge' })
    const source = (keys: string[]): string => JSON.stringify(Object.fromEntries(keys.map(key => [key, 'Änderungen speichern'])))
    writeFileSync(join(dir, 'common.json'), source(['a', 'b', 'c']))
    const first = new AiAdapter(ai, translation, {
      model: scriptedModel([{ json: { items: [{ id: '1', text: 'Save changes' }] } }]),
      reviewModel: scriptedModel([]),
      interpolation: config.interpolation,
    })
    expect(await runPipeline({ config, adapter: first, emitter, cwd: dir })).toMatchObject({ translated: 3, failed: 0 })

    writeFileSync(join(dir, 'common.json'), source(['a', 'b', 'c', 'd']))
    const reviewModel = scriptedModel([{ json: { corrections: [{ id: '1', text: 'Save changes', reason: 'Align with the other values' }] } }])
    const second = new AiAdapter(ai, translation, {
      model: scriptedModel([{ json: { items: [{ id: '1', text: 'Store edits' }] } }]),
      reviewModel,
      interpolation: config.interpolation,
    })
    const result = await runPipeline({ config, adapter: second, emitter, cwd: dir })

    expect(result).toMatchObject({ translated: 1, reviewFlagged: { en: { flagged: 1, total: 1 } } })
    const userText = reviewModel.doGenerateCalls[0]!.prompt
      .filter(message => message.role === 'user')
      .flatMap(message => message.content)
      .flatMap(part => part.type === 'text' ? [part.text] : [])
      .join('')
    const items = z.object({ items: z.array(z.object({ flags: z.array(z.string()) })) }).parse(JSON.parse(userText)).items
    expect(items.map(item => item.flags)).toEqual([['inconsistent: same source is translated as "Save changes" in 3 other values']])
    expect(JSON.parse(readFileSync(join(dir, 'output', 'en.json'), 'utf8'))).toMatchObject({ d: 'Save changes' })
  })
})

describe('flagged review with accepted checks in the review memory', () => {
  it('sends only the flag of a new check in one request and then remembers both checks', async () => {
    const { dir, config: base, ai: baseAi } = setup('flagged')
    const ai = { ...baseAi, glossary: { en: { Lieferung: 'delivery' } } }
    const config = { ...base, ai }
    const emitter = new I18nextEmitter({ namespaceMode: 'merge' })
    writeFileSync(join(dir, 'common.json'), JSON.stringify({ edit: 'Lieferung bearbeiten' }))
    const answer = { json: { items: [{ id: '1', text: 'edit shipment' }] } }
    const first = new AiAdapter(ai, translation, {
      model: scriptedModel([answer]),
      reviewModel: scriptedModel([{ json: { corrections: [] } }]),
      interpolation: config.interpolation,
      qa: { severity: { capitalization: 'off' } },
    })
    await runPipeline({ config, adapter: first, emitter, cwd: dir })
    const manager = new LockManager(config.lockFile)
    const id = Object.keys((await manager.read()).entries)[0]!
    expect((await manager.read()).entries[id]?.reviewed).toEqual({ en: withAcceptedChecks(undefined, 'edit shipment', ['glossary']) })

    const reviewModel = scriptedModel([{ json: { corrections: [] } }])
    const again = new AiAdapter(ai, translation, { model: scriptedModel([answer]), reviewModel, interpolation: config.interpolation })
    await runPipeline({ config, adapter: again, emitter, cwd: dir }, { force: true })

    expect(reviewModel.doGenerateCalls).toHaveLength(1)
    const userText = reviewModel.doGenerateCalls[0]!.prompt
      .filter(message => message.role === 'user')
      .flatMap(message => message.content)
      .flatMap(part => part.type === 'text' ? [part.text] : [])
      .join('')
    const items = z.object({ items: z.array(z.object({ flags: z.array(z.string()) })) }).parse(JSON.parse(userText)).items
    expect(items.map(item => item.flags.map(flag => flag.split(':')[0]))).toEqual([['capitalization']])
    expect((await manager.read()).entries[id]?.reviewed).toEqual({ en: withAcceptedChecks(undefined, 'edit shipment', ['capitalization', 'glossary']) })
  })
})
