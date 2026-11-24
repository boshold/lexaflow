import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createGroupedInspectionServices, inspectGrouped, type GroupedInspectionContext } from '../../src/core/grouped-status.js'
import { createGroupedQaService } from '../../src/core/grouped-qa.js'
import { adoptGroupedOutputs } from '../../src/core/grouped-adopt.js'
import { parseGroupLock, serializeGroupLock } from '../../src/lock/v8-codec.js'
import { resolveGroupReviewPolicy } from '../../src/api/group-engine.js'
import { acceptedGroupChecks, reviewPolicyHash, withAcceptedGroupChecks } from '../../src/lock/review-policy.js'
import { groupInputHash } from '../../src/core/runtime-groups.js'
import { qaFindingFingerprint, newQaFindings, serializeQaBaseline, parseQaBaseline } from '../../src/core/qa-baseline.js'
import { leftoverWordCounts } from '../../src/core/qa.js'
import { PLURAL_FORMS_CASES } from '../unit/core/plural-forms-cases.js'
import { ENCODING_CASES } from '../unit/core/encoding-cases.js'
import { SCRIPT_CASES } from '../unit/core/script-cases.js'
import { GroupConfigSchema, type LexaflowEngine } from '../../src/types/group-engine.js'
import { createGroupedCommandHandlers } from '../../../lexaflow/src/cli/grouped-commands.js'
import { createJsonReporter } from '../../../lexaflow/src/cli/json-reporter.js'

const directories: string[] = []
afterEach(async () => { for (const cwd of directories.splice(0)) await rm(cwd, { recursive: true, force: true }) })
async function fixture(source: unknown = { hello: 'Hello' }, target: unknown = { hello: 'Hallo' }, overrides: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(resolve('.grouped-inspection-'))
  directories.push(cwd)
  await mkdir(join(cwd, 'out'))
  const sourceFile = join(cwd, 'source.json')
  const outputFile = join(cwd, 'out/de.json')
  const lockFile = join(cwd, '.lexaflow-lock.json')
  await writeFile(sourceFile, JSON.stringify(source))
  await writeFile(outputFile, JSON.stringify(target))
  const context: GroupedInspectionContext = { cwd, sources: [{ file: 'source.json', namespace: '' }], config: {
    sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'fake', ...overrides } }
  const config = GroupConfigSchema.parse(context.config)
  if (config.targetLocales[0] !== 'de') await writeFile(join(cwd, `out/${config.targetLocales[0]}.json`), JSON.stringify(target))
  return { cwd, context, sourceFile, outputFile, lockFile, services: createGroupedInspectionServices(context), qa: createGroupedQaService(context) }
}

describe('grouped inspection', () => {
  it('rejects unknown status/QA locales and preserves empty selection semantics', async () => {
    const f = await fixture()
    for (const locales of [['unknown'], ['de', 'unknown'], ['']]) {
      await expect(f.services.status({ locales })).rejects.toThrow('status: not a target locale:')
      await expect(f.qa({ locales })).rejects.toThrow('qa: not a target locale:')
    }
    expect(await f.services.status({ locales: [] })).toMatchObject({ totalKeys: 1, locales: [] })
    expect(await f.qa({ locales: [] })).toMatchObject({ checked: {}, missing: {}, findings: [] })
    expect(await f.services.status()).toMatchObject({ locales: [{ locale: 'de' }] })
    expect(await f.qa()).toMatchObject({ checked: { de: 1 } })
  })
  it('checks structured plural maximum lengths per actual target form', async () => {
    const f = await fixture({ files: { $one: 'One', $other: 'Files', $maxLength: 6 } }, { files: 'Eine | Andere' })
    const fitting = await f.qa()
    expect(fitting.findings.filter(finding => finding.check === 'max-length')).toEqual([])
    expect(fitting.diagnostics.filter(diagnostic => diagnostic.code === 'MESSAGE_MAX_LENGTH')).toEqual([])
    await writeFile(f.outputFile, JSON.stringify({ files: 'Eine | Anderen' }))
    const overlong = await f.qa()
    expect(overlong.findings.filter(finding => finding.check === 'max-length')).toEqual([expect.objectContaining({ id: '["",["files"]]', message: '7 characters, limit is 6' })])
    expect(overlong.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'MESSAGE_MAX_LENGTH', form: 1 })]))
  })
  it('reports generated i18next plural categories rather than the source anchor category', async () => {
    const f = await fixture({ files: { $one: 'One file', $other: 'Files' } },
      { files_one: 'One file', files_few: 'Files', files_many: 'Files', files_other: 'Files' }, { outputFormat: 'i18next', targetLocales: ['ru'] })
    const findings = (await f.qa()).findings.filter(finding => finding.check === 'unchanged')
    for (const pluralForm of ['few', 'many', 'other']) expect(findings).toEqual(expect.arrayContaining([expect.objectContaining({ id: JSON.stringify(['', [`files_${pluralForm}`]]), pluralForm })]))
  })
  it('counts presence including stale/drift/invalid values and preserves bytes without inventing state', async () => {
    const f = await fixture({ a: 'A', b: 'B', c: 'C', d: 'D' }, { a: 'Ein', b: 'Bee', c: 'Cee' })
    await adoptGroupedOutputs(f.context, { locales: ['de'] })
    await writeFile(f.sourceFile, JSON.stringify({ a: 'A changed', b: 'B', c: 'C', d: 'D' }))
    await writeFile(f.outputFile, JSON.stringify({ a: 'Ein', b: 'Hand edit', c: 42 }))
    const before = await Promise.all([readFile(f.lockFile), readFile(f.outputFile), readFile(f.sourceFile)])
    const status = await f.services.status()
    expect(status).toMatchObject({ totalKeys: 4, locales: [{ translated: 3, missing: 1, outdated: 1, drifted: 2, invalid: 1, protected: 3, untracked: 0, coverage: 75 }] })
    await f.qa()
    expect(await Promise.all([readFile(f.lockFile), readFile(f.outputFile), readFile(f.sourceFile)])).toEqual(before)
    expect(await readdir(f.cwd)).toEqual(expect.arrayContaining(['source.json', 'out', '.lexaflow-lock.json']))
  })
  it('keeps typed arrays, literal dots and numeric object keys distinct', async () => {
    const f = await fixture({ list: [{ name: 'Hello' }], 'literal.dot': 'Welcome', numeric: { '0': 'Goodbye' } },
      { list: [{ name: 'Hello' }], 'literal.dot': 'Welcome', numeric: { '0': 'Goodbye' } })
    const qa = await f.qa()
    expect(qa.findings.filter(finding => finding.check === 'unchanged').map(finding => finding.id)).toEqual([
      '["",["list",0,"name"]]', '["",["literal.dot"]]', '["",["numeric","0"]]',
    ])
    expect(await f.services.status()).toMatchObject({ totalKeys: 3, locales: [{ translated: 3, coverage: 100, untracked: 3 }] })
    expect((await f.services.validate()).isValid).toBe(true)
    expect(await readdir(f.cwd)).toEqual(['out', 'source.json'])
  })
  it('reports unused leaf hints at their authored paths only during validation', async () => {
    const f = await fixture({
      'literal.dot': 'Alpha',
      'literal.dot.$note': 'Valid dotted hint',
      'pane.title.$raw': false, 'literal.dot.$maxLength': 12,
      actor: { $female: 'Pilot', $male: 'Pilot', $note: 'Role label' },
      'literal.typo.$note': 'Lost note',
      pane: { $context: 'Screen', $example: 'Inherited example', title: 'Title', 'titel.$maxLength': 12,
        files: { $one: 'One', $other: 'Files', $countMessage: true }, 'files.$note': 'Valid plural hint' },
      rows: [{ label: 'Name', 'lable.$raw': false, typo: { $note: 'Missing value' } }],
      'rowCount.$countMessage': false,
    }, {})
    const before = await readFile(f.sourceFile)
    const result = await f.services.validate()
    expect(result.isValid).toBe(true)
    const warnings = result.warnings.filter(issue => issue.rule === 'SOURCE_HINT_UNUSED')
    expect(warnings.map(issue => [issue.key, issue.file]).sort()).toEqual([
      ['literal.typo', 'source.json'], ['pane.titel', 'source.json'],
      ['rowCount', 'source.json'], ['rows.0.lable', 'source.json'], ['rows.0.typo', 'source.json'],
    ])
    for (const [key, path] of [
      ['literal.typo', '["literal.typo.$note"]'], ['pane.titel', '["pane","titel.$maxLength"]'],
      ['rowCount', '["rowCount.$countMessage"]'], ['rows.0.lable', '["rows",0,"lable.$raw"]'],
      ['rows.0.typo', '["rows",0,"typo","$note"]'],
    ]) expect(warnings.find(issue => issue.key === key)?.message).toContain(path)
    expect((await f.services.status()).diagnostics.some(issue => issue.code === 'SOURCE_HINT_UNUSED')).toBe(false)
    expect(await readFile(f.sourceFile)).toEqual(before)
    expect(await readdir(f.cwd)).toEqual(['out', 'source.json'])
  })
  it('counts source runtime leaves once even when target i18next plural expansion differs', async () => {
    const f = await fixture({ files: { $one: '{{count}} file', $other: '{{count}} files' } },
      { files_one: '{{count}} Datei', files_other: '{{count}} Dateien' }, { outputFormat: 'i18next', targetLocales: ['de', 'ru'] })
    await writeFile(join(f.cwd, 'out/ru.json'), JSON.stringify({ files_one: '{{count}} файл', files_few: '{{count}} файла', files_many: '{{count}} файлов', files_other: '{{count}} файла' }))
    expect(await f.services.status()).toMatchObject({ totalKeys: 2, locales: [{ locale: 'de', translated: 2, coverage: 100 }, { locale: 'ru', translated: 4, coverage: 100 }] })
  })
  it('keeps handwritten edited candidates current without accepting; stale matching and invalid stay visible', async () => {
    const f = await fixture({ a: 'A', b: 'B', c: 'C' }, { a: 'Ein', b: 'Bee', c: 'Cee' }, { handWrittenLocales: ['de'] })
    await adoptGroupedOutputs(f.context, { locales: ['de'] })
    await writeFile(f.sourceFile, JSON.stringify({ a: 'A changed', b: 'B changed', c: 'C' }))
    await writeFile(f.outputFile, JSON.stringify({ a: 'Ein', b: 'B changed', c: '' }))
    const before = await readFile(f.lockFile)
    expect(await f.services.status()).toMatchObject({ locales: [{ handWritten: true, outdated: 1, drifted: 0, invalid: 1, protected: 3, countPending: 0 }] })
    expect((await f.qa()).findings).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'b', check: 'unchanged' }), expect.objectContaining({ key: 'c', check: 'empty' })]))
    expect(await readFile(f.lockFile)).toEqual(before)
  })
  it('requires accepted current count evidence; accepted constants do not stay pending', async () => {
    const f = await fixture({ count: '{count} files' }, { count: '{count} Dateien' }, { interpolation: { prefix: '{', suffix: '}' }, output: { pipePlurals: 'cldr' } })
    expect(await f.services.status()).toMatchObject({ locales: [{ countPending: 1 }] })
    await adoptGroupedOutputs(f.context, { locales: ['de'] })
    expect(await f.services.status()).toMatchObject({ locales: [{ countPending: 0 }] })
    expect((await f.qa()).diagnostics.some(diagnostic => diagnostic.code === 'COUNT_MESSAGE_UNVERIFIED')).toBe(false)
    await writeFile(f.outputFile, JSON.stringify({ count: '{count} andere Dateien' }))
    expect(await f.services.status()).toMatchObject({ locales: [{ countPending: 1 }] })
  })
  it('validates without trusting legacy/invalid lock; status and QA reject it', async () => {
    const f = await fixture()
    for (const lock of ['{"version":7}', 'invalid']) {
      await writeFile(f.lockFile, lock)
      expect((await f.services.validate()).isValid).toBe(true)
      await expect(f.services.status()).rejects.toThrow()
      await expect(f.qa()).rejects.toThrow()
    }
  })
  it('rejects corrupt output rather than substituting empty catalogs', async () => {
    const f = await fixture()
    await writeFile(f.outputFile, '{')
    await expect(f.qa()).rejects.toMatchObject({ code: 'OUTPUT_INVALID' })
    await expect(f.services.status()).rejects.toMatchObject({ code: 'OUTPUT_INVALID' })
  })
  it('retries coherent reads and rejects continuously changing snapshots', async () => {
    const f = await fixture()
    let reads = 0
    f.context.io = { readFile: async file => file === f.outputFile ? Buffer.from(JSON.stringify({ hello: ++reads % 2 ? 'Hallo' : 'Guten Tag' })) : readFile(file) }
    await expect(createGroupedQaService(f.context)()).rejects.toMatchObject({ code: 'CONCURRENT_MODIFICATION' })
    reads = 0
    f.context.io = { readFile: async file => file === f.outputFile ? Buffer.from(JSON.stringify({ hello: ++reads === 1 ? 'Old' : 'Hello' })) : readFile(file) }
    expect((await createGroupedQaService(f.context)()).findings).toEqual(expect.arrayContaining([expect.objectContaining({ check: 'unchanged', target: 'Hello' })]))
  })
  it('preserves exact authored blank exception, arbitrary blanks and empty plural errors', async () => {
    const f = await fixture({ blank: '', text: 'Text', plural: '{count} file | {count} files' }, { blank: '', text: '', plural: '{count} Datei | ' }, { interpolation: { prefix: '{', suffix: '}' } })
    const qa = await f.qa()
    expect(qa.findings.filter(finding => finding.check === 'empty').map(finding => finding.key)).toEqual(['text'])
    expect(qa.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'MESSAGE_SYNTAX_INVALID', key: 'plural' }), expect.objectContaining({ code: 'MESSAGE_EMPTY', key: 'text' })]))
    expect((await f.services.validate()).warnings).toEqual(expect.arrayContaining([expect.objectContaining({ rule: 'emptyValues', key: 'blank' })]))
  })
  it('uses only i18next nesting syntax when detecting stored link cycles', async () => {
    const messages = { a: 'Type @:b', b: 'Type @:a', c: '$t(d)', d: '$t(c)', e: '$t(a)' }
    const f = await fixture(messages, messages, { outputFormat: 'i18next' })
    const result = await f.services.validate()
    expect(result.warnings.filter(issue => issue.rule === 'LINK_CYCLE').map(issue => issue.key).sort()).toEqual(['c', 'd'])
  })
  it('preserves source diagnostics and treats static cycles/missing links as advisory', async () => {
    const f = await fixture({ a: '@:b', b: '@:a', missing: '@:external', blank: '' }, { a: '@:b', b: '@:a', missing: '@:external', blank: '' })
    const qa = await f.qa()
    expect(qa.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'LINK_CYCLE', severity: 'warning' }),
      expect.objectContaining({ code: 'LINK_TARGET_MISSING', severity: 'warning' }), expect.objectContaining({ code: 'SOURCE_VALUE_EMPTY', severity: 'warning' })]))
    expect(qa.errors).toBe(0)
    await writeFile(f.outputFile, JSON.stringify({ a: '@:other', b: '@:a', missing: '@:external', blank: '' }))
    expect((await f.qa()).diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'MESSAGE_LINKS_INVALID', severity: 'error' })]))
    await writeFile(f.sourceFile, JSON.stringify({ a: { $one: '', $other: 'Other' } }))
    expect((await f.qa()).diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'SOURCE_MESSAGE_INVALID', severity: 'error' })]))
  })
  it('skips raw heuristics while retaining structural validation; placeholders remain a shared QA check', async () => {
    const f = await fixture({ raw: { $value: 'Hello {{name}}', $raw: true }, token: 'Hello {{name}}' }, { raw: 'Hallo', token: 'Hallo' })
    const qa = await f.qa()
    expect(qa.findings.filter(finding => finding.check === 'placeholders').map(finding => finding.key)).toEqual(['token'])
    expect(qa.diagnostics.filter(diagnostic => diagnostic.severity === 'error').map(diagnostic => diagnostic.key)).toContain('raw')
    expect((await f.services.validate()).isValid).toBe(false)
  })
  it('retains structured source branch differences and configured count/decimal profiles', async () => {
    const f = await fixture({ files: { $zero: 'None', $one: 'One file', $other: '{amount} files. Saved.' } },
      { files: 'Keine | Eine Datei | {amount} Dateien. Gespeichert.' },
      { interpolation: { prefix: '{', suffix: '}' }, output: { pipePlurals: 'cldr', countVariables: ['amount'], pluralDecimals: 'cldr' } })
    expect((await f.qa()).findings.filter(finding => finding.check === 'plural-forms')).toEqual([])
    expect(await f.services.status()).toMatchObject({ totalKeys: 1 })
    await writeFile(f.outputFile, JSON.stringify({ files: 'Keine | {amount} Datei. Gespeichert. | Dateien.' }))
    expect((await f.qa()).findings).toEqual(expect.arrayContaining([expect.objectContaining({ check: 'plural-forms', id: '["",["files"]]' })]))
  })
  it('returns structural validation failures for invalid source, config and output without lock trust', async () => {
    const f = await fixture()
    await writeFile(f.outputFile, '{')
    expect(await f.services.validate()).toMatchObject({ isValid: false, errors: [expect.objectContaining({ rule: 'OUTPUT_INVALID' })] })
    await writeFile(f.outputFile, '{}')
    await writeFile(f.sourceFile, '{')
    expect(await f.services.validate()).toMatchObject({ isValid: false, errors: [expect.objectContaining({ rule: 'SOURCE_INVALID' })] })
    expect(await createGroupedInspectionServices({ ...f.context, config: {} }).validate()).toMatchObject({ isValid: false })
  })
  it.each(PLURAL_FORMS_CASES)('plural regression: $name', async test => {
    const f = await fixture({ message: test.source }, { message: test.target }, { sourceLocale: test.sourceLocale, targetLocales: [test.targetLocale],
      interpolation: { prefix: '{', suffix: '}' }, output: { pipePlurals: 'cldr', pluralForms: test.pluralForms } })
    const findings = (await f.qa()).findings.filter(finding => finding.check === 'plural-forms')
    expect(findings.length > 0).toBe(test.report)
    if (test.report) expect(findings[0]).toMatchObject({ id: '["",["message"]]', severity: 'warning' })
  })
  it.each(ENCODING_CASES)('encoding regression: $name', async test => {
    const f = await fixture({ message: test.source ?? 'Some text here' }, { message: test.target }, { sourceLocale: 'zz', targetLocales: [test.locale] })
    const findings = (await f.qa()).findings.filter(finding => finding.check === 'encoding')
    expect(findings.map(finding => finding.message)).toEqual(test.reported === null ? [] : [`mis-decoded characters "${test.reported}"`])
  })
  it.each(SCRIPT_CASES)('script regression: $name', async test => {
    const f = await fixture({ message: test.source }, { message: test.target }, { sourceLocale: 'zz', targetLocales: [test.locale], interpolation: { prefix: '{', suffix: '}' }, qa: { script: { allow: test.allow } } })
    expect((await f.qa()).findings.filter(finding => finding.check === 'script').map(finding => finding.message)).toEqual(test.reported === null ? [] : [test.reported])
  })
  it('builds full-catalog evidence before key filtering, retaining grouped identities', async () => {
    const source = { a: 'Save', b: 'Save', c: 'Save', odd: 'Save', translated: 'The widget', leftover: 'A widget' }
    const target = { a: 'Speichern', b: 'Speichern', c: 'Speichern', odd: 'Sichern', translated: 'Das Ding', leftover: 'Ein widget' }
    const f = await fixture(source, target)
    expect((await f.qa({ keys: 'odd' })).findings).toEqual(expect.arrayContaining([expect.objectContaining({ check: 'inconsistent', id: '["",["odd"]]' })]))
    const qa = await f.qa({ keys: 'leftover' })
    expect(qa.findings).toEqual(expect.arrayContaining([expect.objectContaining({ check: 'leftover', id: '["",["leftover"]]' })]))
    expect(leftoverWordCounts(qa.findings, 'en')).toEqual([{ word: 'widget', findings: 1, locales: ['de'] }])
  })
  it('reuses remaining direct checks and severity/off without waiving mandatory gate', async () => {
    const f = await fixture({ token: 'Hello {{name}}', literal: "Hello {'@'}", pipe: 'one | other', max: { $value: 'Short', $maxLength: 3 },
      glossary: 'Save', unchanged: 'Hello', length: 'A very long descriptive sentence about a task', caps: 'Hello' },
    { token: 'Hallo', literal: 'Hallo', pipe: 'eins | zwei | drei', max: 'Lange', glossary: 'Sichern', unchanged: 'Hello', length: 'X', caps: 'hallo' },
    { ai: { provider: 'openai', glossary: { de: { Save: 'Speichern' } } }, qa: { severity: { capitalization: 'error', placeholders: 'off' } } })
    const qa = await f.qa()
    for (const check of ['literal', 'pipe-plurals', 'max-length', 'glossary', 'unchanged', 'length', 'capitalization']) expect(qa.findings.some(finding => finding.check === check)).toBe(true)
    expect(qa.findings.some(finding => finding.check === 'placeholders')).toBe(false)
    expect(qa.findings.find(finding => finding.check === 'capitalization')?.severity).toBe('error')
    expect(qa.diagnostics.some(diagnostic => diagnostic.severity === 'error')).toBe(true)
  })
  it('reviews warning/info only with exact group value/input/policy context; policy edits do not create work', async () => {
    const f = await fixture({ hello: 'Hello' }, { hello: 'Hello' })
    await adoptGroupedOutputs(f.context, { locales: ['de'] })
    const { config, snapshot } = await inspectGrouped(f.context, 'require-current-lock')
    const group = snapshot.outputs[0]?.groups[0]
    if (!group?.observedHash) throw new Error('Missing group')
    const lock = parseGroupLock(await readFile(f.lockFile, 'utf8'), f.lockFile)
    const state = lock.groups[group.id]?.targets.de
    if (!state) throw new Error('Missing state')
    const review = { valueHash: group.observedHash, inputHash: groupInputHash(group), policyHash: reviewPolicyHash(resolveGroupReviewPolicy(config, 'de')), structurallyValid: true }
    lock.groups[group.id]!.targets.de = withAcceptedGroupChecks(state, review, ['unchanged'])
    await writeFile(f.lockFile, serializeGroupLock(lock))
    expect(await f.qa()).toMatchObject({ reviewed: 1, findings: [expect.objectContaining({ reviewed: true })] })
    const changed = { ...f.context, config: { ...config, qa: { severity: { unchanged: 'info' } } } }
    expect(await createGroupedQaService(changed)()).toMatchObject({ reviewed: 0 })
    expect(await createGroupedInspectionServices(changed).status()).toMatchObject({ locales: [{ outdated: 0, drifted: 0 }] })
    expect(acceptedGroupChecks(state, { ...review, structurallyValid: false }).size).toBe(0)
    await writeFile(f.sourceFile, '{"hello":"Hello again"}')
    expect((await f.qa()).reviewed).toBe(0)
  })
  it('invalidates pre-portability encoding acceptance without changing translation freshness', async () => {
    const f = await fixture({ hello: 'Palette' }, { hello: 'PaÅ‚eta' })
    await adoptGroupedOutputs(f.context, { locales: ['de'] })
    const { config, snapshot } = await inspectGrouped(f.context, 'require-current-lock')
    const group = snapshot.outputs[0]?.groups[0]
    if (!group?.observedHash) throw new Error('Missing group')
    const lock = parseGroupLock(await readFile(f.lockFile, 'utf8'), f.lockFile)
    const storedGroup = lock.groups[group.id]
    const state = storedGroup?.targets.de
    if (!storedGroup || !state) throw new Error('Missing state')
    const policy = resolveGroupReviewPolicy(config, 'de')
    const oldPolicyHash = reviewPolicyHash({ ...policy, checkRevision: '3' })
    const review = { valueHash: group.observedHash, inputHash: groupInputHash(group), policyHash: oldPolicyHash, structurallyValid: true }
    const reviewed = withAcceptedGroupChecks(state, review, ['encoding'])
    expect([...acceptedGroupChecks(reviewed, review)]).toEqual(['encoding'])
    storedGroup.targets.de = reviewed
    await writeFile(f.lockFile, serializeGroupLock(lock))
    const before = await Promise.all([readFile(f.lockFile), readFile(f.outputFile)])
    expect(reviewPolicyHash(policy)).not.toBe(oldPolicyHash)
    const qa = await f.qa()
    expect(qa.findings.filter(finding => finding.check === 'encoding')).toEqual([
      expect.objectContaining({ message: 'mis-decoded characters "Å‚"', severity: 'warning' }),
    ])
    expect(qa.findings.find(finding => finding.check === 'encoding')?.reviewed).not.toBe(true)
    expect(qa.reviewed).toBe(0)
    expect(await f.services.status()).toMatchObject({ locales: [{ outdated: 0, drifted: 0 }] })
    expect(await Promise.all([readFile(f.lockFile), readFile(f.outputFile)])).toEqual(before)
  })
  it('fingerprints GroupIds and checks every value with local pinned since filtering', async () => {
    const f = await fixture({ hello: 'Hello', other: 'Other' }, { hello: 'Hello', other: 'Other' })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.cwd, stdio: 'pipe' })
    git('init'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture')
    const qa = await f.qa()
    const baseline = parseQaBaseline(serializeQaBaseline(qa.findings))
    expect(newQaFindings(qa.findings, baseline)).toEqual([])
    expect(qa.findings.every(finding => baseline.has(qaFindingFingerprint(finding)))).toBe(true)
    await writeFile(f.outputFile, '{"hello":"Hello","other":"other"}')
    const since = await f.qa({ since: 'HEAD' })
    expect(since.checked).toEqual({ de: 2 })
    expect(since.findings.some(finding => finding.key === 'hello')).toBe(true)
    expect(since.newFindings?.every(finding => finding.key === 'other')).toBe(true)
    await writeFile(f.outputFile, '{')
    git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'corrupt')
    await writeFile(f.outputFile, '{"hello":"Hello","other":"Other"}')
    await expect(f.qa({ since: 'HEAD' })).rejects.toMatchObject({ code: 'OUTPUT_INVALID' })
  })
  it('names locale, form and file of target diagnostics in validate text and --json output', async () => {
    const f = await fixture({ demo: { section: { item: 'Item' } } }, { demo: { section: { item: 'A | B' } } }, { targetLocales: ['de', 'fr'] })
    await writeFile(join(f.cwd, 'out/fr.json'), JSON.stringify({ demo: { section: { item: 'A | B' } } }))
    const errors = (await f.services.validate()).errors.filter(issue => issue.rule === 'MESSAGE_FORMS_INVALID')
    expect(errors).toEqual([
      expect.objectContaining({ key: 'demo.section.item', locale: 'de', file: join('out', 'de.json') }),
      expect.objectContaining({ key: 'demo.section.item', locale: 'fr', file: join('out', 'fr.json') }),
    ])
    const unavailable = async (): Promise<never> => { throw new Error('Unexpected service') }
    const engine: LexaflowEngine = { ...f.services, qa: f.qa, translate: unavailable, review: unavailable, adopt: unavailable,
      suggestGlossary: unavailable, mergeLocks: unavailable, watch: unavailable, async stopWatch() {} }
    const run = async (json: boolean) => {
      let stdout = ''
      let stderr = ''
      const sink = (append: (text: string) => void) => new Writable({ write(chunk: Buffer, _encoding, done) { append(chunk.toString()); done() } })
      const reporter = createJsonReporter({ json, stdout: sink(text => { stdout += text }), stderr: sink(text => { stderr += text }), env: {}, isTTY: false })
      const handlers = createGroupedCommandHandlers({ engineFactory: async () => ({ engine, sourceLocale: 'en' }), importCatalog: unavailable, reporter, cwd: f.cwd, env: {} })
      expect(await handlers.validate(json ? { json: true } : {})).toBe(2)
      return { stdout, stderr }
    }
    const json = await run(true)
    expect(JSON.parse(json.stdout).errors.filter((issue: { rule: string }) => issue.rule === 'MESSAGE_FORMS_INVALID').map((issue: { locale?: string }) => issue.locale)).toEqual(['de', 'fr'])
    const text = await run(false)
    const lines = `${text.stdout}${text.stderr}`.split('\n').filter(line => line.includes('MESSAGE_FORMS_INVALID'))
    expect(lines).toEqual([expect.stringContaining('[MESSAGE_FORMS_INVALID] [de] out/de.json:demo.section.item'), expect.stringContaining('[MESSAGE_FORMS_INVALID] [fr] out/fr.json:demo.section.item')])
  })

  it('names the form of a one-form placeholder error in validate text and --json output', async () => {
    const f = await fixture({ demo: { section: { item: 'Hello {{name}}' } } }, { demo: { section: { item: 'Hallo' } } })
    const unavailable = async (): Promise<never> => { throw new Error('Unexpected service') }
    const engine: LexaflowEngine = { ...f.services, qa: f.qa, translate: unavailable, review: unavailable, adopt: unavailable,
      suggestGlossary: unavailable, mergeLocks: unavailable, watch: unavailable, async stopWatch() {} }
    const run = async (json: boolean) => {
      let stdout = ''
      let all = ''
      const sink = (toStdout: boolean) => new Writable({ write(chunk: Buffer, _encoding, done) { if (toStdout) stdout += chunk.toString(); all += chunk.toString(); done() } })
      const reporter = createJsonReporter({ json, stdout: sink(true), stderr: sink(false), env: {}, isTTY: false })
      const handlers = createGroupedCommandHandlers({ engineFactory: async () => ({ engine, sourceLocale: 'en' }), importCatalog: unavailable, reporter, cwd: f.cwd, env: {} })
      expect(await handlers.validate(json ? { json: true } : {})).toBe(2)
      return json ? stdout : all
    }
    const ValidateOutput = z.object({ errors: z.array(z.object({ rule: z.string(), locale: z.string().optional(), form: z.number().optional() })) })
    const placeholder = ValidateOutput.parse(JSON.parse(await run(true))).errors.filter(issue => issue.rule === 'MESSAGE_PLACEHOLDERS_INVALID')
    expect(placeholder).toEqual([expect.objectContaining({ locale: 'de', form: 0 })])
    expect((await run(false)).split('\n').filter(line => line.includes('MESSAGE_PLACEHOLDERS_INVALID')))
      .toEqual([expect.stringContaining(`[de] ${join('out', 'de.json')}:demo.section.item (form 0): `)])
  })

  it.each([{ baseline: 'baseline.json' }, { writeBaseline: 'baseline.json' }])('real CLI keeps structural failures nonzero: %j', async options => {
    const f = await fixture({ hello: 'Hello {{name}}' }, { hello: 'Hello' })
    const unavailable = async (): Promise<never> => { throw new Error('Unexpected service') }
    const engine: LexaflowEngine = { ...f.services, qa: f.qa, translate: unavailable, review: unavailable, adopt: unavailable,
      suggestGlossary: unavailable, mergeLocks: unavailable, watch: unavailable, async stopWatch() {} }
    let output = ''
    let written = false
    const reporter = createJsonReporter({ json: true, stdout: new Writable({ write(chunk: Buffer, _encoding, done) { output += chunk.toString(); done() } }), stderr: new Writable({ write(_chunk, _encoding, done) { done() } }), env: {}, isTTY: false })
    const handlers = createGroupedCommandHandlers({ engineFactory: async () => ({ engine, sourceLocale: 'en' }), importCatalog: unavailable, reporter,
      cwd: f.cwd, env: {}, baseline: { read: async () => new Set((await f.qa()).findings.map(qaFindingFingerprint)), write: async () => { written = true } } })
    expect(await handlers.qa(options)).toBe(1)
    expect(JSON.parse(output)).toMatchObject({ diagnostics: expect.arrayContaining([expect.objectContaining({ severity: 'error' })]) })
    expect(written).toBe('writeBaseline' in options)
  })
})
