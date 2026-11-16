import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { createEngine } from '../../src/api/engine.js'
import { runPipeline } from '../../src/core/engine.js'
import { runReview } from '../../src/core/review.js'
import { I18nextEmitter } from '../../src/emitters/i18next.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import type { QaResult } from '../../src/types/engine.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'
import type { ScriptedResponse } from '../unit/adapters/ai/mock-model.js'

const testDirs: string[] = []

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const translation = { concurrency: 1, retries: 2, failureMode: 'continue' } as const
const emitter = new I18nextEmitter({ namespaceMode: 'merge' })
const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, batchSize: 10 })

function setup(): { dir: string; config: LexaflowConfig; output(values: Record<string, string>): void; values(): Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-encoding-script-'))
  testDirs.push(dir)
  writeFileSync(join(dir, 'common.json'), JSON.stringify({ pear: 'Birne' }))
  const config: LexaflowConfig = {
    sourceLocale: 'de',
    targetLocales: ['cs'],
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
  const file = join(dir, 'output', 'cs.json')
  return {
    dir,
    config,
    output: values => writeFileSync(file, JSON.stringify(values)),
    values: () => z.record(z.string(), z.string()).parse(JSON.parse(readFileSync(file, 'utf8'))),
  }
}

async function qa(dir: string, config: LexaflowConfig, since?: string): Promise<QaResult> {
  const cwd = process.cwd()
  process.chdir(dir)
  try {
    return await createEngine(config).qa(since === undefined ? {} : { since })
  }
  finally {
    process.chdir(cwd)
  }
}

function reviewer(responses: ScriptedResponse[]): AiAdapter {
  return new AiAdapter(ai, translation, { model: scriptedModel([]), reviewModel: scriptedModel(responses), interpolation: { prefix: '{{', suffix: '}}' } })
}

const findings = (result: QaResult): string[] => result.findings.map(finding => `${finding.check}:${finding.reviewed === true}`)

describe('encoding and script checks', () => {
  it('translate retries a mis-decoded answer and writes the clean one', async () => {
    const p = setup()
    const model = scriptedModel([{ json: { items: [{ id: '1', text: 'HruĹˇka' }] } }, { json: { items: [{ id: '1', text: 'Hruška' }] } }])
    const result = await runPipeline({ config: p.config, adapter: new AiAdapter(ai, translation, { model, interpolation: p.config.interpolation }), emitter, cwd: p.dir })

    expect(result).toMatchObject({ translated: 1, failed: 0 })
    expect(p.values()).toEqual({ pear: 'Hruška' })
  })

  it.each([
    { check: 'script' as const, broken: 'Hruška 梨' },
    { check: 'encoding' as const, broken: 'HruĹˇka' },
  ])('review --checks $check corrects the value, and a confirmed value counts as reviewed', async ({ check, broken }) => {
    const p = setup()
    const write = async (): Promise<void> => {
      // With the check off, translate writes the value
      const adapter = new AiAdapter(ai, translation, { model: scriptedModel([{ json: { items: [{ id: '1', text: broken }] } }]), qa: { severity: { [check]: 'off' } } })
      await runPipeline({ config: p.config, adapter, emitter, cwd: p.dir }, { force: true })
      expect(p.values()).toEqual({ pear: broken })
    }
    await write()
    expect(findings(await qa(p.dir, p.config))).toEqual([`${check}:false`])

    const corrected = await runReview({ config: p.config, adapter: reviewer([{ json: { corrections: [{ id: '1', text: 'Hruška', reason: 'Wrong characters' }] } }]), emitter, cwd: p.dir }, { checks: [check] })
    expect(corrected.locales[0]).toMatchObject({ selected: 1, corrected: 1, dropped: 0 })
    expect(p.values()).toEqual({ pear: 'Hruška' })

    await write()
    const confirmed = await runReview({ config: p.config, adapter: reviewer([{ json: { corrections: [] } }]), emitter, cwd: p.dir }, { checks: [check] })
    expect(confirmed.locales[0]).toMatchObject({ selected: 1, corrected: 0 })
    const result = await qa(p.dir, p.config)
    expect(result).toMatchObject({ warnings: 0, reviewed: 1 })
  })

  it('qa --since reports a script finding of a value changed since the ref', async () => {
    const p = setup()
    await runPipeline({ config: p.config, adapter: new AiAdapter(ai, translation, { model: scriptedModel([{ json: { items: [{ id: '1', text: 'Hruška' }] } }]) }), emitter, cwd: p.dir })
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args], { cwd: p.dir, stdio: 'ignore' })
    }
    git('init', '-q', '-b', 'main')
    git('add', '.')
    git('commit', '-q', '-m', 'translations')
    expect((await qa(p.dir, p.config, 'HEAD')).newFindings).toEqual([])

    p.output({ pear: 'Hruška 梨' })
    expect((await qa(p.dir, p.config, 'HEAD')).newFindings?.map(finding => finding.check)).toEqual(['script'])
  })
})
