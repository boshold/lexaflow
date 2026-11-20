import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { OutputSnapshotError, readOutputSnapshot, readSourceSnapshot, type SnapshotIO } from '../../../src/core/output-snapshot.js'
import { buildRuntimeGroups } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog, parseSourceCatalog } from '../../../src/core/source-catalog.js'
import { readGroupedValue } from '../../../src/emitters/grouped.js'
import type { LexaflowConfig } from '../../../src/types/config.js'
import type { RuntimeGroup } from '../../../src/types/runtime-group.js'

function plan(input: unknown, change?: (config: LexaflowConfig) => void): RuntimeGroup[] {
  const config: LexaflowConfig = { ...buildDefaultConfig(), sourceLocale: 'de', targetLocales: ['en'], outputFormat: 'vue-i18n', outputDir: '/project/output' }
  change?.(config)
  const catalog = buildSourceCatalog(input, { file: '/project/source.de.json', namespace: '' })
  return buildRuntimeGroups(catalog.entries, new Map([[catalog.file, catalog.tree]]), config)
}

function file(groups: readonly RuntimeGroup[]): string {
  const first = groups[0]
  if (!first) throw new Error('Missing fixture group')
  return first.outputPath
}

function io(content: string | Uint8Array): SnapshotIO {
  return { readFile: vi.fn(async () => typeof content === 'string' ? Buffer.from(content) : content) }
}

function hash(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

async function snapshot(input: unknown, output: string) {
  const groups = plan(input)
  return readOutputSnapshot(file(groups), groups, { io: io(output) })
}

describe('strict output snapshots', () => {
  it('treats only ENOENT as an absent file and never fabricates a document', async () => {
    const groups = plan({ message: 'Hello' })
    const read = vi.fn(async () => { throw Object.assign(new Error('Absent'), { code: 'ENOENT' }) })
    const result = await readOutputSnapshot(file(groups), groups, { io: { readFile: read } })
    expect(result.present).toBe(false)
    expect(result.document).toBeUndefined()
    expect(result.bytes).toBeUndefined()
    expect(result.hash).toBeUndefined()
    expect(result.groups).toMatchObject([{ present: false, valid: false }])
    expect(result.diagnostics).toEqual([])
    expect(read).toHaveBeenCalledExactlyOnceWith(file(groups))
  })

  it.each(['EACCES', 'EPERM', 'EISDIR', 'EIO', 'ENOTDIR', 'ELOOP'])('rejects %s rather than treating output as missing', async (code) => {
    const groups = plan({ message: 'Hello' })
    const cause = Object.assign(new Error('Read failed'), { code })
    await expect(readOutputSnapshot(file(groups), groups, {
      io: { readFile: async () => { throw cause } },
    })).rejects.toMatchObject({ code: 'OUTPUT_INVALID', file: file(groups), cause })
  })

  it('rejects errors without a filesystem code', async () => {
    const groups = plan({ message: 'Hello' })
    await expect(readOutputSnapshot(file(groups), groups, { io: { readFile: async () => { throw 'ENOENT' } } }))
      .rejects.toBeInstanceOf(OutputSnapshotError)
  })

  it.each(['', '{', '{"message":', '{"message":"Hello",}', '{"message":NaN}', 'undefined'])('rejects malformed JSON %j at file level', async (content) => {
    await expect(snapshot({ message: 'Hello' }, content)).rejects.toMatchObject({ code: 'OUTPUT_INVALID' })
  })

  it.each(['null', '17', 'false', '"scalar"', '[]'])('keeps root blocker %s present and invalid', async (content) => {
    const result = await snapshot({ message: 'Hello' }, content)
    expect(result.present).toBe(true)
    expect(result.document).toEqual(JSON.parse(content))
    expect(result.groups).toMatchObject([{ present: true, valid: false }])
    expect([...result.observations.values()]).toEqual([{ present: true, value: JSON.parse(content), blockedAt: [] }])
    expect(result.diagnostics.map(item => item.code)).toEqual(['OUTPUT_PATH_BLOCKED'])
  })

  it.each([null, 0, false, [], {}, ['kept']])('retains occupied non-string leaf %j', async (value) => {
    const result = await snapshot({ message: 'Hello' }, JSON.stringify({ message: value }))
    expect(result.groups).toMatchObject([{ present: true, valid: false }])
    expect(result.groups[0]?.observedValue).toBeUndefined()
    expect(result.groups[0]?.observedHash).toBeUndefined()
    expect([...result.observations.values()]).toEqual([{ present: true, value }])
    expect(result.diagnostics.map(item => item.code)).toEqual(['OUTPUT_VALUE_INVALID'])
  })

  it.each(['', ' ', 'Hello {name', 'Hello'])('keeps invalid string %j present and fingerprinted', async (message) => {
    const result = await snapshot({ message: 'Hello {{name}}' }, JSON.stringify({ message }))
    expect(result.groups).toMatchObject([{ present: true, valid: false, observedValue: message, observedHash: hash(message) }])
    expect(result.diagnostics.some(item => item.severity === 'error')).toBe(true)
  })

  it('retains absent leaves separately from scalar ancestors and mismatched container kinds', async () => {
    const result = await snapshot({ scalar: { message: 'Hello' }, array: ['Hello'], absent: 'Hello' }, '{"scalar":"keep","array":{"0":"keep"}}')
    expect(result.groups.map(group => [group.runtimeKey, group.present, group.valid])).toEqual(expect.arrayContaining([
      [['array', 0], true, false], [['scalar', 'message'], true, false], [['absent'], false, false],
    ]))
    expect([...result.observations.values()].filter(value => value.blockedAt !== undefined).map(value => value.blockedAt)).toEqual([['array'], ['scalar']])
  })

  it('reads dotted, numeric and prototype-like object keys without conflating typed paths', async () => {
    const input: unknown = JSON.parse('{"a.b":"Flat","numeric":{"0":"Object"},"array":[["Index"]],"__proto__":"Prototype","constructor":"Constructor"}')
    const content = '{"a.b":"Flat","a":{"b":"Nested"},"numeric":{"0":"Object"},"array":[["Index"]],"__proto__":"Prototype","constructor":"Constructor","orphan":{"toString":null,"other":[42,false]}}'
    const groups = [...plan(input), ...plan({ a: { b: 'Nested' } })]
    const result = await readOutputSnapshot(file(groups), groups, { io: io(content) })
    expect(result.groups.every(group => group.present && group.valid)).toBe(true)
    expect(result.groups.map(group => group.runtimeKey)).toEqual(expect.arrayContaining([['a.b'], ['a', 'b'], ['numeric', '0'], ['array', 0, 0], ['__proto__'], ['constructor']]))
    expect(result.document).toEqual(JSON.parse(content))
    const document = result.document
    if (typeof document !== 'object' || document === null || Array.isArray(document)) throw new Error('Expected an object document')
    expect(Object.hasOwn(document, '__proto__')).toBe(true)
    expect(readGroupedValue(document, ['orphan', 'other', 0])).toEqual({ present: true, value: 42 })
  })

  it('does not mistake inherited object members for present leaves', async () => {
    const result = await snapshot(JSON.parse('{"constructor":"Text","__proto__":"Text","toString":"Text"}'), '{}')
    expect(result.groups.every(group => !group.present)).toBe(true)
  })

  it('reports collapsed count messages separately from structural validity', async () => {
    const groups = plan({ message: '{{count}} files' }, config => { config.output.pipePlurals = 'cldr' })
    expect(groups[0]?.countMessage).toBe(true)
    const result = await readOutputSnapshot(file(groups), groups, { io: io('{"message":"{count} files"}') })
    expect(result.groups).toMatchObject([{ present: true, valid: true, observedValue: '{count} files' }])
    expect(result.diagnostics.map(item => item.code)).toContain('COUNT_MESSAGE_UNVERIFIED')
    expect([...result.observations.values()]).toMatchObject([{ formCount: 1, collapsedCount: true }])
    const complete = await readOutputSnapshot(file(groups), groups, { io: io('{"message":"One file | {count} files"}') })
    expect(complete.groups[0]?.valid).toBe(true)
  })

  it('keeps genuinely wrong plural form counts present and structurally invalid', async () => {
    const groups = plan({ message: '{{count}} files' }, config => {
      config.output.pipePlurals = 'cldr'
      config.targetLocales = ['pl']
      config.output.pluralDecimals = 'last'
    })
    expect(groups[0]?.render.targetForms).toBe(3)
    const result = await readOutputSnapshot(file(groups), groups, { io: io('{"message":"{count} file | {count} files"}') })
    expect(result.groups).toMatchObject([{ present: true, valid: false }])
    expect(result.diagnostics.map(item => item.code)).toContain('MESSAGE_FORMS_INVALID')
    expect([...result.observations.values()]).toMatchObject([{ formCount: 2, collapsedCount: false }])
  })

  it('uses structural validation for human, raw and authored blank values', async () => {
    const result = await snapshot({ human: 'Text', raw: { $value: 'Raw', $raw: true }, blank: '' }, '{"human":"مرحبا Ã¤","raw":"漢字 Ã¤","blank":""}')
    expect(result.groups.every(group => group.present && group.valid)).toBe(true)
    expect(result.diagnostics).toEqual([])
  })

  it('checks runtime HTML policy without decoding or rewriting the output tree', async () => {
    const groups = plan({ message: '<b>Hello</b>' }, config => { config.outputFormat = 'nuxt-i18n' })
    const content = '{"message":"<b>Translated</b>"}'
    const rejected = await readOutputSnapshot(file(groups), groups, { io: io(content) })
    expect(rejected.groups[0]?.valid).toBe(false)
    const allowed = await readOutputSnapshot(file(groups), groups, { io: io(content), policy: { htmlMessages: 'allow' } })
    expect(allowed.groups[0]?.valid).toBe(true)
    expect(allowed.content).toBe(content)
  })

  it('hashes original bytes rather than decoded UTF-8 and retains a private copy', async () => {
    const bytes = Buffer.concat([Buffer.from('{"message":"'), Buffer.from([0xff]), Buffer.from('"}\r\n')])
    const groups = plan({ message: 'Text' })
    const read = vi.fn(async () => bytes)
    const result = await readOutputSnapshot(file(groups), groups, { io: { readFile: read } })
    expect(result.hash).toBe(hash(bytes))
    expect(result.hash).not.toBe(hash(result.content ?? ''))
    const original = Uint8Array.from(bytes)
    bytes.fill(0)
    expect(result.bytes).toEqual(original)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('rejects mismatched output files and duplicate identities before reading', async () => {
    const groups = plan({ message: 'Text' })
    const reader = io('{}')
    await expect(readOutputSnapshot('/different.json', groups, { io: reader })).rejects.toMatchObject({ code: 'OUTPUT_INVALID' })
    await expect(readOutputSnapshot(file(groups), [...groups, ...groups], { io: reader })).rejects.toMatchObject({ code: 'OUTPUT_INVALID' })
    expect(reader.readFile).not.toHaveBeenCalled()
  })
})

describe('original source capture', () => {
  it('supplies content for source parsing from the same original read and writes nothing', async () => {
    const directory = await mkdtemp(resolve(process.cwd(), '.output-snapshot-test-'))
    try {
      const source = resolve(directory, 'source.de.json')
      const output = resolve(directory, 'en.json')
      const sourceBytes = Buffer.from('{ "message": "Hello" }\r\n')
      const outputBytes = Buffer.from('{"message":"Translated","orphan":null}\n')
      await writeFile(source, sourceBytes)
      await writeFile(output, outputBytes)
      const captured = await readSourceSnapshot(source)
      const catalog = parseSourceCatalog(captured.file, captured.content, { namespace: '' })
      expect(catalog.entries[0]?.value).toBe('Hello')
      const definitions = plan({ message: 'Hello' }).map(group => ({ ...group, outputPath: output }))
      const result = await readOutputSnapshot(output, definitions)
      expect(captured.hash).toBe(hash(sourceBytes))
      expect(result.hash).toBe(hash(outputBytes))
      await writeFile(source, '{"message":"Changed after planning"}')
      expect(captured.content).toBe(sourceBytes.toString('utf8'))
      expect(captured.hash).toBe(hash(sourceBytes))
      expect(await readFile(output)).toEqual(outputBytes)
      expect((await readdir(directory)).sort()).toEqual(['en.json', 'source.de.json'])
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('does not swallow missing or unreadable source errors', async () => {
    const cause = Object.assign(new Error('Absent source'), { code: 'ENOENT' })
    await expect(readSourceSnapshot('/project/source.de.json', { readFile: async () => { throw cause } })).rejects.toBe(cause)
  })
})
