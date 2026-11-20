import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { importRuntimeCatalog, type SourceImportContext } from '../../../lexaflow-library/src/core/source-import.js'
import { parseSourceFile } from '../../../lexaflow-library/src/parsers/detect.js'
import { createGroupedCommandHandlers } from '../../src/cli/grouped-commands.js'
import { createJsonReporter } from '../../src/cli/json-reporter.js'

let root: string
beforeEach(async () => { root = await fs.mkdtemp(path.join(process.cwd(), '.grouped-import-')) })
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }) })

function harness(context: SourceImportContext = {}) {
  let stdout = ''
  const reporter = createJsonReporter({ json: true, env: {}, isTTY: false,
    stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }),
    stderr: new Writable({ write(_chunk, _encoding, done) { done() } }),
  })
  const engineFactory = vi.fn(async () => { throw new Error('Import must not construct an engine') })
  const baseline = { read: async (): Promise<ReadonlySet<string>> => new Set(), write: async () => {} }
  const handlers = createGroupedCommandHandlers({ cwd: root, reporter, baseline, engineFactory,
    env: { LEXAFLOW_CONFIG: '/missing/ambient.ts' }, globalConfig: '/missing/global.ts',
    importCatalog: options => importRuntimeCatalog(options, context),
  })
  return { handlers, engineFactory, json: (): unknown => JSON.parse(stdout), lines: () => stdout.trim().split('\n') }
}

describe('grouped import handler with standalone service', () => {
  it('ignores invalid ambient configuration and writes authoring arrays/tokens without an engine', async () => {
    await fs.writeFile(path.join(root, 'runtime.json'), '{"list":["Hi {name}",{},[]],"title_one":"one|other"}')
    await fs.writeFile(path.join(root, 'lexaflow.config.ts'), 'throw new Error("must not execute")')
    const test = harness()
    expect(await test.handlers.import({ format: 'vue-i18n', input: 'runtime.json', output: 'source.yaml', config: '/missing/explicit.ts' })).toBe(0)
    expect(test.json()).toEqual({ imported: 2, written: true, diagnostics: [] })
    expect(test.engineFactory).not.toHaveBeenCalled()
    expect(parseSourceFile('source.yaml', await fs.readFile(path.join(root, 'source.yaml'), 'utf8'))).toEqual({ list: ['Hi {{name}}', {}, []], title_one: 'one|other' })
    expect(test.lines()).toHaveLength(1)
  })

  it.each([
    { bytes: '{broken', output: 'source.json', code: 'SOURCE_INVALID' },
    { bytes: '{"x":null}', output: 'source.json', code: 'SOURCE_INVALID' },
    { bytes: '{"$context":"literal"}', output: 'source.json', code: 'IMPORT_LOSSY' },
    { bytes: '{"x":"Text"}', output: 'source.ts', code: 'INVALID_OPTIONS' },
  ])('reports typed input errors with exit 2: $code', async ({ bytes, output, code }) => {
    await fs.writeFile(path.join(root, 'runtime.json'), bytes)
    const test = harness()
    expect(await test.handlers.import({ format: 'vue-i18n', input: 'runtime.json', output })).toBe(2)
    expect(test.json()).toMatchObject({ error: { code } })
    expect(test.engineFactory).not.toHaveBeenCalled()
    expect(test.lines()).toHaveLength(1)
  })

  it('reports committed cleanup failure as written with exit 1 and one result', async () => {
    await fs.writeFile(path.join(root, 'runtime.json'), '{"hello":"Hello"}')
    const test = harness({ transactionBarrier: (point) => { if (point === 'committed') throw new Error('cleanup interrupted') } })
    expect(await test.handlers.import({ format: 'vue-i18n', input: 'runtime.json', output: 'source.json' })).toBe(1)
    expect(test.json()).toMatchObject({ imported: 1, written: true, diagnostics: [{ code: 'RECOVERY_REQUIRED', severity: 'error' }] })
    expect(JSON.parse(await fs.readFile(path.join(root, 'source.json'), 'utf8'))).toEqual({ hello: 'Hello' })
    expect(test.lines()).toHaveLength(1)
    expect(test.engineFactory).not.toHaveBeenCalled()
  })
})
