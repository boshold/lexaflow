import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import type { AiConfig, LexaflowConfig } from '../../src/types/config.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'
import { testConfig, translationConfig, validationConfig } from '../support/config.js'

const testDirs: string[] = []

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const translation = translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' })
const sources = [{ file: 'common.json', namespace: 'common' }]
function readyAdapter(ai: AiConfig, model: ReturnType<typeof scriptedModel>): AiAdapter {
  const adapter = new AiAdapter(ai, translation, { model })
  adapter.checkStatus = async () => ({ available: true })
  return adapter
}

function setup(termNotes: Record<string, string>): { dir: string; config: LexaflowConfig; ai: AiConfig } {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-term-notes-'))
  testDirs.push(dir)
  const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, termNotes })
  writeFileSync(join(dir, 'common.json'), JSON.stringify({ pointer: 'Mouse', water: 'Water' }))
  const config = testConfig({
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
    validation: validationConfig({ keyCollisions: true, crossFileCollisions: true, requiredSuffixes: [], orphanedKeys: 'ignore', dollarCheck: true, consistentInterpolation: true }),
    adapter: 'ai',
    ai,
  })
  return { dir, config, ai }
}

describe('term notes', () => {
  it('a new note does not make translated values pending; --force with --keys applies it', async () => {
    const first = setup({})
    const model = scriptedModel([{ json: { items: [{ id: '1', text: 'Maus' }, { id: '2', text: 'Wasser' }] } }])
    await runGroupedPipeline({ config: first.config, adapter: readyAdapter(first.ai, model), sources, cwd: first.dir })

    const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, termNotes: { Mouse: 'the pointing device, never the animal' } })
    const config = { ...first.config, ai }
    const idle = scriptedModel([])
    const unchanged = await runGroupedPipeline({ config, adapter: readyAdapter(ai, idle), sources, cwd: first.dir })
    expect(unchanged).toMatchObject({ translated: 0 })
    expect(idle.doGenerateCalls).toHaveLength(0)

    const forced = scriptedModel([{ json: { items: [{ id: '1', text: 'Maus' }] } }])
    await runGroupedPipeline({ config, adapter: readyAdapter(ai, forced), sources, cwd: first.dir }, { force: true, keys: 'pointer' })
    expect(forced.doGenerateCalls).toHaveLength(1)
    expect(JSON.stringify(forced.doGenerateCalls[0]?.prompt)).toContain('the pointing device, never the animal')
  })
})
