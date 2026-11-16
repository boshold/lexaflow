import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { runPipeline } from '../../src/core/engine.js'
import { I18nextEmitter } from '../../src/emitters/i18next.js'
import type { AiConfig, LexaflowConfig } from '../../src/types/config.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'

const testDirs: string[] = []

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const translation = { concurrency: 1, retries: 0, failureMode: 'continue' } as const
const emitter = new I18nextEmitter({ namespaceMode: 'merge' })

function setup(termNotes: Record<string, string>): { dir: string; config: LexaflowConfig; ai: AiConfig } {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-term-notes-'))
  testDirs.push(dir)
  const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, termNotes })
  writeFileSync(join(dir, 'common.json'), JSON.stringify({ pointer: 'Mouse', water: 'Water' }))
  const config: LexaflowConfig = {
    sourceLocale: 'en',
    targetLocales: ['de'],
    sourceFiles: ['common.json'],
    outputFormat: 'i18next',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    interpolation: { prefix: '{{', suffix: '}}' },
    contextSeparator: ' > ',
    output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false },
    watch: { debounce: 500 },
    translation,
    validation: { keyCollisions: true, crossFileCollisions: true, requiredSuffixes: [], orphanedKeys: 'ignore', dollarCheck: true, consistentInterpolation: true },
    adapter: 'ai',
    ai,
  }
  return { dir, config, ai }
}

describe('term notes', () => {
  it('a new note does not make translated values pending; --force with --keys applies it', async () => {
    const first = setup({})
    const model = scriptedModel([{ json: { items: [{ id: '1', text: 'Maus' }, { id: '2', text: 'Wasser' }] } }])
    await runPipeline({ config: first.config, adapter: new AiAdapter(first.ai, translation, { model }), emitter, cwd: first.dir })

    const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, termNotes: { Mouse: 'the pointing device, never the animal' } })
    const config = { ...first.config, ai }
    const idle = scriptedModel([])
    const unchanged = await runPipeline({ config, adapter: new AiAdapter(ai, translation, { model: idle }), emitter, cwd: first.dir })
    expect(unchanged).toMatchObject({ translated: 0 })
    expect(idle.doGenerateCalls).toHaveLength(0)

    const forced = scriptedModel([{ json: { items: [{ id: '1', text: 'Maus' }] } }])
    await runPipeline({ config, adapter: new AiAdapter(ai, translation, { model: forced }), emitter, cwd: first.dir }, { force: true, keys: ['pointer'] })
    expect(forced.doGenerateCalls).toHaveLength(1)
    expect(JSON.stringify(forced.doGenerateCalls[0]?.prompt)).toContain('the pointing device, never the animal')
  })
})
