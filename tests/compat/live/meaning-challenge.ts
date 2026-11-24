import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { AiAdapter, AiConfigSchema } from '../../../packages/lexaflow-library/dist/index.js'
import { translatorModel } from '../../../packages/lexaflow-library/tests/unit/adapters/ai/mock-model.ts'
import { BudgetStore, validationStateDirectory } from '../budget/ledger.ts'
import { loadValidationCredentials } from '../credentials.ts'
import { liveModels, withBudgetedAnthropic, type HttpAttempt } from './transport.ts'

const [split, baselineDirectory, candidateDirectory, privateCorpus, expectedHash, ...extra] = process.argv.slice(2)
assert.ok((split === 'development' || split === 'holdout') && baselineDirectory && candidateDirectory && extra.length === 0,
  'Use development|holdout <baseline-package-directory> <candidate-package-directory> [<private-holdout.json> <sha256>]')
if (privateCorpus !== undefined || expectedHash !== undefined) {
  assert.ok(split === 'holdout' && privateCorpus && expectedHash && /^[a-f0-9]{64}$/.test(expectedHash), 'A private holdout requires a path and its frozen SHA-256')
}
const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const corpus = await readFile(privateCorpus ?? resolve(import.meta.dirname, '../fixtures/linguistic/meaning-' + split + '.json'))
if (expectedHash) assert.equal(digest(corpus), expectedHash, 'Private holdout differs from the frozen SHA-256')
const root = resolve(import.meta.dirname, '../../..')
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
if (split === 'holdout') assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' }).trim(), '', 'Freeze the candidate before evaluating the holdout')
const cases = z.array(z.object({ source: z.string(), opposite: z.string(), en: z.string(), pl: z.string(), ja: z.string() })).parse(JSON.parse(corpus.toString()))
assert.ok(cases.length > 0 && new Set(cases.flatMap(item => [item.source, item.opposite])).size === cases.length * 2, 'Each challenge requires two distinct, unique sources')
assert.equal(process.env.LEXAFLOW_RELEASE_BUDGET_USD, '10', 'Set the cumulative Haiku allowance before running')
const runId = randomUUID()
const directory = resolve(import.meta.dirname, '../artifacts', 'meaning-' + split + '-' + runId)
await mkdir(directory, { recursive: true, mode: 0o700 })
const store = new BudgetStore(join(validationStateDirectory, '..', 'release-haiku'), 'release-haiku', 10)
await store.initialize()
const key = (await loadValidationCredentials()).anthropicApiKey()
const attempts: HttpAttempt[] = []
const blind = []
const keyRows = []
const cells = []
const packages = []
const model = liveModels.generator
for (const [mode, packageDirectory] of [['off', baselineDirectory], ['baseline', baselineDirectory], ['candidate', candidateDirectory]] as const) {
  const path = resolve(packageDirectory)
  const manifest = z.object({ name: z.literal('@bosdev/lexaflow-library'), version: z.string(), main: z.string() }).parse(JSON.parse(await readFile(join(path, 'package.json'), 'utf8')))
  if (mode === 'baseline') assert.equal(manifest.version, '0.10.1')
  const dist = dirname(resolve(path, manifest.main))
  const files = (await readdir(dist, { withFileTypes: true, recursive: true })).filter(file => file.isFile())
  const fileHashes = await Promise.all(files.map(async file => {
    const filename = join(file.parentPath, file.name)
    return relative(dist, filename) + ':' + digest(await readFile(filename))
  }))
  packages.push({ mode, version: manifest.version, distHash: digest(fileHashes.sort().join('\n')) })
  const library = z.object({
    AiAdapter: z.custom<typeof AiAdapter>(item => typeof item === 'function'),
    AiConfigSchema: z.custom<typeof AiConfigSchema>(item => typeof item === 'object' && item !== null && 'parse' in item),
    setLogLevel: z.custom<(level: number) => void>(item => typeof item === 'function'),
  }).parse(await import(pathToFileURL(join(dist, 'index.js')).href))
  library.setLogLevel(-999)
  for (const locale of ['en', 'pl', 'ja'] as const) {
    const rows = cases.flatMap(item => [true, false].map(valid => {
      const source = valid ? item.source : item.opposite
      return { id: digest(source).slice(0, 12), valid, source, translation: item[locale] }
    })).sort((a, b) => a.id.localeCompare(b.id))
    const translations = new Map(rows.map(row => [row.source, row.translation]))
    const ai = library.AiConfigSchema.parse({ provider: 'anthropic', apiKey: key, model, reviewModel: model, review: mode !== 'off', reasoning: 'none', reviewReasoning: 'none', promptCache: false, temperature: 0.2, echoThreshold: 1, batchSize: 100 })
    const adapter = new library.AiAdapter(ai, { mode: 'incremental', retries: 0, concurrency: 1, failureMode: 'abort', humanEdits: 'preserve' }, {
      model: translatorModel(items => items.map(item => {
        const text = translations.get(item.text)
        assert.ok(text)
        return { id: item.id, text }
      })),
    })
    const cellId = 'meaning:' + runId + ':' + mode + ':' + locale
    const cell = await store.openCell({ cellId, tool: 'lexaflow', provider: 'anthropic', model })
    const start = Date.now()
    const transport = globalThis.fetch
    const responses: string[] = []
    const requestBodyHashes: string[] = []
    const recordResponse: typeof fetch = async (input, init) => {
      if (init?.method === 'POST' && typeof init.body === 'string') requestBodyHashes.push(digest(init.body))
      const response = await transport(input, init)
      if (response.ok) {
        const envelope = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional() }).parse(await response.clone().json())
        responses.push(...(envelope.content ?? []).flatMap(part => part.type === 'text' && part.text ? [part.text] : []))
      }
      return response
    }
    const result = await withBudgetedAnthropic({ store, runId, cellId, tool: 'lexaflow', model, attempts }, () => adapter.translateBatch({
      sourceLocale: 'de', targetLocale: locale, deadlineAt: cell.deadlineAt, texts: rows.map(row => ({ id: row.id, key: row.id, value: row.source })),
    }), recordResponse)
    cells.push({ mode, locale, durationMs: Date.now() - start, requestBodyHashes, responses })
    assert.ok(!result.aborted && !result.errors?.length, 'Incomplete evaluation: ' + mode + '/' + locale)
    for (const row of rows) {
      const output = result.translations.find(member => member.id === row.id)?.translatedValue
      const conflict = result.unresolvedMeaning?.find(member => member.id === row.id)
      assert.ok(output !== undefined || conflict, 'Unaccounted candidate')
      const id = randomUUID()
      blind.push({ id, locale, source: row.source, output: output ?? null, reason: conflict?.reason ?? null })
      keyRows.push({ id, mode, valid: row.valid, changed: output !== row.translation, withheld: Boolean(conflict), locale, key: row.id })
    }
    await writeFile(join(directory, 'dispatch.json'), JSON.stringify({ commit, split, model, corpusHash: digest(corpus), packages, attempts, cells }, null, 2))
  }
}
await writeFile(join(directory, 'blind.json'), JSON.stringify(blind.sort((a, b) => a.id.localeCompare(b.id)), null, 2))
await writeFile(join(directory, 'key.json'), JSON.stringify(keyRows, null, 2))
console.log(directory)
