import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AiAdapter, AiConfigSchema, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { LexaflowConfig, TranslationConfig } from '@bosdev/lexaflow-library'
import { translateHandler } from '../../src/cli/commands/translate.js'

vi.mock('@bosdev/lexaflow-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bosdev/lexaflow-library')>()
  return { ...actual, loadLexaflowConfig: vi.fn() }
})

interface PromptItem {
  id: string
  text: string
}

const PayloadSchema = z.object({ items: z.array(z.object({ id: z.string(), text: z.string() })) })
const CallSchema = z.object({
  prompt: z.array(z.object({ role: z.string(), content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }))]) })),
})

/** Minimal language model (AI SDK spec v4) that answers each request with `answer(items)`. */
function fakeModel(answer: (items: PromptItem[]) => PromptItem[]) {
  const calls: PromptItem[][] = []
  return {
    calls,
    model: {
      specificationVersion: 'v4' as const,
      provider: 'fake',
      modelId: 'fake-model',
      supportedUrls: {},
      doGenerate: async (options: unknown) => {
        const user = CallSchema.parse(options).prompt.find(message => message.role === 'user')
        const content = user?.content ?? ''
        const text = typeof content === 'string' ? content : content.map(part => part.text ?? '').join('')
        const { items } = PayloadSchema.parse(JSON.parse(text))
        calls.push(items)
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ items: answer(items) }) }],
          finishReason: { unified: 'stop' as const, raw: 'stop' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
          warnings: [],
        }
      },
      doStream: async () => {
        throw new Error('not supported')
      },
    },
  }
}

const testDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function translateWith(answer: (items: PromptItem[]) => PromptItem[]) {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-cli-echo-'))
  testDirs.push(dir)
  writeFileSync(join(dir, 'common.json'), JSON.stringify({ edit: 'Lieferung bearbeiten', order: 'Kran {{count}} bestellen' }))
  vi.spyOn(process, 'cwd').mockReturnValue(dir)
  const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, rateLimit: { rpm: 100_000, tpm: 100_000_000 } })
  const translation: TranslationConfig = { concurrency: 1, retries: 1, failureMode: 'continue' }
  const fake = fakeModel(answer)
  const config: LexaflowConfig = {
    sourceLocale: 'de',
    targetLocales: ['es'],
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
    adapter: new AiAdapter(ai, translation, { model: fake.model }),
    ai,
  }
  vi.mocked(loadLexaflowConfig).mockResolvedValue(config)
  const code = await translateHandler({ nonInteractive: true })
  return { code, calls: fake.calls, dir }
}

describe('translate with a provider that echoes the source', () => {
  it('writes echoes that survive a single-item request and exits with 0', async () => {
    const { code, calls, dir } = await translateWith(items => items)

    expect(code).toBe(0)
    // 1 batch, then one single-item request with the echo hint per item
    expect(calls.map(items => items.length)).toEqual([2, 1, 1])
    expect(JSON.parse(readFileSync(join(dir, 'output', 'es.json'), 'utf8'))).toEqual({
      edit: 'Lieferung bearbeiten',
      order: 'Kran {{count}} bestellen',
    })
  })

  it('exits with 3 for real verify failures', async () => {
    const { code } = await translateWith(items => items.map(item => ({ id: item.id, text: 'Pedir grúa' })))

    expect(code).toBe(3)
  })
})
