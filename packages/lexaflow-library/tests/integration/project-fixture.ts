import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { z } from 'zod'
import type { GroupedAdoptContext } from '../../src/core/grouped-adopt.js'
import type { GroupedPipelineContext } from '../../src/core/grouped-pipeline.js'
import { parseGroupLock } from '../../src/lock/v8-codec.js'
import type { TranslateBatchRequest, TranslateBatchResult, TranslationAdapter } from '../../src/types/adapter.js'

const directories: string[] = []
export async function cleanupProjects(): Promise<void> {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true })
}

/** Real-fs project in the OS temp dir with a scripted adapter (`<LOCALE> <source>`). */
export async function project(source: unknown, targets: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'lexaflow-project-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  await mkdir(join(cwd, 'out'))
  for (const [locale, value] of Object.entries(targets)) await writeFile(join(cwd, `out/${locale}.json`), JSON.stringify(value, null, 2) + '\n')
  const config = { sourceLocale: 'en', targetLocales: Object.keys(targets).length ? Object.keys(targets) : ['de'], sourceFiles: ['source.json'],
    outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'fake', ...overrides }
  const calls: TranslateBatchRequest[] = []
  let run = (request: TranslateBatchRequest): TranslateBatchResult | Promise<TranslateBatchResult> => ({
    translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale.toUpperCase()} ${text.value}` })),
  })
  const adapter: TranslationAdapter = {
    name: 'fake', checkStatus: vi.fn(async () => ({ available: true })), validateConfig: vi.fn(),
    translateBatch: vi.fn(async request => { calls.push(request); return run(request) }),
  }
  const sources = [{ file: 'source.json', namespace: '' }]
  const context: GroupedPipelineContext = { config, sources, cwd, createAdapter: () => adapter }
  const adoptContext: GroupedAdoptContext = { config, sources, cwd }
  const lockFile = join(cwd, '.lexaflow-lock.json')
  const read = async (locale = 'de') => z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(cwd, `out/${locale}.json`), 'utf8')))
  const lock = async () => parseGroupLock(await readFile(lockFile, 'utf8'), lockFile)
  const writeSource = (value: unknown) => writeFile(join(cwd, 'source.json'), JSON.stringify(value))
  const respond = (next: typeof run) => { run = next }
  return { cwd, config, context, adoptContext, adapter, calls, lockFile, read, lock, writeSource, respond }
}
