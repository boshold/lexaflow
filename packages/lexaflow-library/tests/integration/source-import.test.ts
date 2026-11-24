import { promises as fs } from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { importRuntimeCatalog } from '../../src/core/source-import.js'
import { parseSourceFile, serializeSourceFile } from '../../src/parsers/detect.js'
import { transactionJournalPath, TransactionJournalSchema } from '../../src/lock/transaction.js'
import { buildSourceCatalog } from '../../src/core/source-catalog.js'
import { buildSourceRuntimeGroups } from '../../src/core/runtime-groups.js'
import { buildDefaultConfig } from '../../src/config/defaults.js'
import { emitSourceGroupedDocument, parseGroupedDocument } from '../../src/emitters/grouped.js'
import type { GroupImportOptions } from '../../src/types/group-engine.js'

let root: string
let input: string
let output: string
let bundleRoot: string | undefined
let importDriver: Promise<string> | undefined
const children: ChildProcess[] = []

async function buildImportDriver(): Promise<string> {
  const { build } = await import('tsdown')
  bundleRoot = await fs.mkdtemp(path.join(process.cwd(), '.source-import-driver-'))
  await build({ config: false, entry: [fileURLToPath(new URL('../../src/core/source-import.ts', import.meta.url))], outDir: bundleRoot, format: 'esm', dts: false, fixedExtension: false, logLevel: 'silent' })
  return pathToFileURL(path.join(bundleRoot, 'source-import.js')).href
}

afterAll(async () => { if (bundleRoot) await fs.rm(bundleRoot, { recursive: true, force: true }) })
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(process.cwd(), '.source-import-'))
  input = path.join(root, 'runtime.json')
  output = path.join(root, 'source.json')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }))
  await fs.rm(root, { recursive: true, force: true })
})

function options(format: GroupImportOptions['format'] = 'vue-i18n'): GroupImportOptions {
  return { format, input, output, cwd: root, locale: 'de' }
}

async function rendered(format: GroupImportOptions['format'] = 'vue-i18n') {
  const source = parseSourceFile(output, await fs.readFile(output, 'utf8'))
  const catalog = buildSourceCatalog(source, { file: output, namespace: '', cwd: root })
  const config = { ...buildDefaultConfig(), sourceLocale: 'de', targetLocales: [], outputFormat: format, outputDir: root, output: { ...buildDefaultConfig().output, flatKeys: false, sortKeys: false } }
  const groups = buildSourceRuntimeGroups(catalog.entries, new Map([[output, catalog.tree]]), config)
  return parseGroupedDocument(emitSourceGroupedDocument(groups, [catalog.tree]))
}

describe('standalone runtime catalog import', () => {
  it.each(['vue-i18n', 'nuxt-i18n', 'i18next'] as const)('retains runtime identity for %s without ambient config or lock state', async (format) => {
    const interpolation = format === 'i18next' ? '{{name}}' : '{name}'
    const runtime: unknown = JSON.parse(`{"0":"number key","__proto__":"own proto","constructor":"own constructor","a.b":"literal dot","nested":{"arr":["Hi ${interpolation}",{"0":"numeric child"},[],{}]},"title_one":"One|Other","title_male":"Opaque","literal":"{'|'}","link":"@:title_one"}`)
    const bytes = JSON.stringify(runtime)
    await fs.writeFile(input, bytes)
    await fs.writeFile(path.join(root, 'lexaflow.config.ts'), 'throw new Error("must not load")')
    expect(await importRuntimeCatalog(options(format))).toEqual({ imported: 10, written: true, diagnostics: [] })
    expect(await rendered(format)).toEqual(runtime)
    expect(await fs.readFile(input, 'utf8')).toBe(bytes)
    expect((await fs.readdir(root)).sort()).toEqual(['lexaflow.config.ts', 'runtime.json', 'source.json'])
  })

  it.each(['.json', '.json5', '.yaml', '.yml'])('writes authoring interpolation using %s serialization', async (extension) => {
    output = path.join(root, `source${extension}`)
    const runtime = { greeting: 'Hello {name}', list: ['{1} then {0}', "literal {'{'} and {'|'}"], empty: {} }
    await fs.writeFile(input, JSON.stringify(runtime))
    expect((await importRuntimeCatalog(options())).written).toBe(true)
    expect(parseSourceFile(output, await fs.readFile(output, 'utf8'))).toMatchObject({ greeting: 'Hello {{name}}' })
    expect(await rendered()).toEqual(runtime)
  })

  it.each([{}, { empty: {}, array: [], nested: [{ empty: [] }] }])('preserves zero-leaf containers %j', async (runtime) => {
    await fs.writeFile(input, JSON.stringify(runtime))
    expect(await importRuntimeCatalog(options())).toEqual({ imported: 0, written: true, diagnostics: [] })
    expect(await rendered()).toEqual(runtime)
  })

  it.each(['null', '42', 'true', '"text"', '[]', '{"x":null}', '{"x":1}', '{"x":false}', '{"x":[null]}', '{"x":'])('rejects unsupported runtime %s before touching destination', async (bytes) => {
    await fs.writeFile(input, bytes)
    await fs.writeFile(output, 'original bytes')
    await expect(importRuntimeCatalog(options())).rejects.toMatchObject({ code: 'SOURCE_INVALID' })
    expect(await fs.readFile(output, 'utf8')).toBe('original bytes')
    expect(await fs.readFile(input, 'utf8')).toBe(bytes)
    expect((await fs.readdir(root)).sort()).toEqual(['runtime.json', 'source.json'])
  })

  it.each([{ $context: 'Runtime text' }, { x: { $value: 'Runtime text' } }, { 'x.$one': 'Literal directive' }, { 'a.b': 'First', a: { b: 'Second' } }])('refuses ambiguous source intent %j', async (runtime) => {
    await fs.writeFile(input, JSON.stringify(runtime))
    await fs.writeFile(output, 'original')
    await expect(importRuntimeCatalog(options())).rejects.toMatchObject({ code: 'IMPORT_LOSSY' })
    expect(await fs.readFile(output, 'utf8')).toBe('original')
  })

  it('supports explicit proven source mappings only', async () => {
    await fs.writeFile(input, JSON.stringify({ item_one: '{{count}} item', item_other: '{{count}} items' }))
    const knownSource = { item: { $one: '{{count}} item', $other: '{{count}} items' } }
    expect(await importRuntimeCatalog(options('i18next'), { knownSource })).toEqual({ imported: 2, written: true, diagnostics: [] })
    expect(await rendered('i18next')).toEqual({ item_one: '{{count}} item', item_other: '{{count}} items' })
    const original = await fs.readFile(output, 'utf8')
    await expect(importRuntimeCatalog(options('i18next'), { knownSource: { item: 'changed' } })).rejects.toMatchObject({ code: 'IMPORT_LOSSY' })
    expect(await fs.readFile(output, 'utf8')).toBe(original)
  })

  it('preserves a genuine byte no-op without creating transaction state', async () => {
    await fs.writeFile(input, '{"hello":"Hello"}')
    const bytes = serializeSourceFile(output, { hello: 'Hello' })
    await fs.writeFile(output, bytes)
    const barrier = vi.fn()
    expect(await importRuntimeCatalog(options(), { transactionBarrier: barrier })).toEqual({ imported: 1, written: false, diagnostics: [] })
    expect(barrier).not.toHaveBeenCalled()
    expect(await fs.readFile(output, 'utf8')).toBe(bytes)
  })

  it.each(['input', 'output'] as const)('rejects original %s snapshot changes without rebasing', async (changed) => {
    await fs.writeFile(input, '{"hello":"Hello {name}"}')
    await fs.writeFile(output, 'original')
    await expect(importRuntimeCatalog(options(), { transactionBarrier: async (point) => {
      if (point === 'staged') await fs.writeFile(changed === 'input' ? input : output, 'external edit')
    } })).rejects.toMatchObject({ code: changed === 'input' ? 'SOURCE_CHANGED' : 'OUTPUT_CHANGED' })
    expect(await fs.readFile(output, 'utf8')).toBe(changed === 'output' ? 'external edit' : 'original')
    expect((await fs.readdir(root)).sort()).toEqual(['runtime.json', 'source.json'])
  })

  it.each(['prepared', 'after-replace', 'committed'] as const)('recovers destination-only interruption at %s before replanning', async (stop) => {
    await fs.writeFile(input, '{"hello":"Hello {name}"}')
    await fs.writeFile(output, '{"original":"Original"}')
    const result = await importRuntimeCatalog(options(), { transactionBarrier: (point) => { if (point === stop) throw new Error('interrupted') } })
    expect(result).toMatchObject({ imported: 1, written: stop === 'committed', diagnostics: [{ code: 'RECOVERY_REQUIRED' }] })
    const journal = TransactionJournalSchema.parse(JSON.parse(await fs.readFile(transactionJournalPath(output), 'utf8')))
    expect(journal).toMatchObject({ locale: null, projectLockPath: null, beforeRevision: null, afterRevision: null })
    expect(journal.resources.map(resource => resource.path)).toEqual([output])
    expect((await importRuntimeCatalog(options())).diagnostics).toEqual([])
    expect(await rendered()).toEqual({ hello: 'Hello {name}' })
    expect((await fs.readdir(root)).sort()).toEqual(['runtime.json', 'source.json'])
  })

  it('fails closed on corrupt journals and unknown destination edits', async () => {
    await fs.writeFile(input, '{"hello":"Hello"}')
    await fs.writeFile(output, 'original')
    await fs.writeFile(transactionJournalPath(output), '{broken')
    await expect(importRuntimeCatalog(options())).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(await fs.readFile(output, 'utf8')).toBe('original')
    expect(await fs.readFile(transactionJournalPath(output), 'utf8')).toBe('{broken')
    await fs.rm(transactionJournalPath(output))
    await importRuntimeCatalog(options(), { transactionBarrier: (point) => { if (point === 'prepared') throw new Error('interrupted') } })
    await fs.writeFile(output, 'external edit')
    await expect(importRuntimeCatalog(options())).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(await fs.readFile(output, 'utf8')).toBe('external edit')
  })

  it.each(['prepared', 'after-replace', 'committed'] as const)('restarts after SIGKILL at %s with destination-only recovery', async (point) => {
    await fs.writeFile(input, '{"hello":"Hello {name}"}')
    const importUrl = await (importDriver ??= buildImportDriver())
    const script = `
      import { importRuntimeCatalog } from ${JSON.stringify(importUrl)};
      process.on('message', () => {});
      try {
        await importRuntimeCatalog(${JSON.stringify(options())}, { transactionBarrier: async (event) => {
          if (event === ${JSON.stringify(point)}) { process.send('ready'); await new Promise(() => {}); }
        } });
        process.send('unexpected completion');
      } catch { process.send('child failed'); }
      process.disconnect();
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    children.push(child)
    await new Promise<void>((resolveReady, reject) => {
      const cleanup = () => { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); child.off('error', onError) }
      const onMessage = (message: unknown) => { cleanup(); if (message === 'ready') resolveReady(); else reject(new Error('Child failed before barrier')) }
      const onExit = () => { cleanup(); reject(new Error('Child exited before barrier')) }
      const onError = (error: Error) => { cleanup(); reject(error) }
      const timer = setTimeout(() => { cleanup(); reject(new Error('Child barrier timeout')) }, 12000)
      child.on('message', onMessage); child.on('exit', onExit); child.on('error', onError)
    })
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
    expect((await importRuntimeCatalog(options())).diagnostics).toEqual([])
    expect(await rendered()).toEqual({ hello: 'Hello {name}' })
    expect((await fs.readdir(root)).sort()).toEqual(['runtime.json', 'source.json'])
  })

  it('retains a committed receipt when guard cleanup fails', async () => {
    await fs.writeFile(input, '{"hello":"Hello"}')
    const rmdir = fs.rmdir.bind(fs)
    let failed = false
    vi.spyOn(fs, 'rmdir').mockImplementation(async (file, ...rest) => {
      if (!failed && String(file) === `${output}.lexaflow-write`) { failed = true; throw new Error('cleanup failed') }
      return rmdir(file, ...rest)
    })
    expect(await importRuntimeCatalog(options())).toMatchObject({ imported: 1, written: true, diagnostics: [{ code: 'RECOVERY_REQUIRED' }] })
    expect(await rendered()).toEqual({ hello: 'Hello' })
  })

  it('preserves destination symlinks and refuses input aliases', async () => {
    await fs.writeFile(input, '{"hello":"Hello"}')
    const target = path.join(root, 'target.json')
    await fs.writeFile(target, 'original')
    await fs.symlink(target, output)
    expect((await importRuntimeCatalog(options())).written).toBe(true)
    expect((await fs.lstat(output)).isSymbolicLink()).toBe(true)
    expect(await fs.readFile(output, 'utf8')).toBe(await fs.readFile(target, 'utf8'))
    await fs.rm(output)
    await fs.symlink(input, output)
    await expect(importRuntimeCatalog(options())).rejects.toMatchObject({ code: 'INVALID_OPTIONS' })
    await fs.rm(output)
    await fs.link(input, output)
    await expect(importRuntimeCatalog(options())).rejects.toMatchObject({ code: 'INVALID_OPTIONS' })
  })

  it('rejects unsupported source extensions and reserved metadata paths', async () => {
    await fs.writeFile(input, '{"hello":"Hello"}')
    await expect(importRuntimeCatalog({ ...options(), output: path.join(root, 'source.ts') })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' })
    const reserved = path.join(root, 'data.lexaflow-write', 'source.json')
    await expect(importRuntimeCatalog({ ...options(), output: reserved })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' })
    await expect(fs.stat(path.dirname(reserved))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
