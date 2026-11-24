import { spawn } from 'node:child_process'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Command, CommanderError } from 'commander'
import { toReportedError } from '../../src/cli/errors.js'
import { describe, expect, it } from 'vitest'
import {
  createJsonReporter,
  installJsonErrorHandling,
  rawArgumentsRequestJson,
  runReportedCommand,
} from '../../src/cli/json-reporter.js'

function capture() {
  const chunks: string[] = []
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString())
      callback()
    },
  })
  return { stream, text: () => chunks.join('') }
}

function context(json = true, env: NodeJS.ProcessEnv = {}, isTTY = true) {
  const stdout = capture()
  const stderr = capture()
  const reporter = createJsonReporter({ json, stdout: stdout.stream, stderr: stderr.stream, env, isTTY })
  return { stdout, stderr, reporter }
}

class SafeError extends Error {
  override readonly name = 'GroupCommandError'
  readonly code = 'CONFIG_INVALID'
  readonly exitCode = 2
  readonly file = 'lexaflow.config.ts'
  readonly key = 'sourceLocale'
  readonly locale = 'en'
}

describe('rawArgumentsRequestJson', () => {
  it.each([
    [['status', '--json'], true],
    [['--json', 'status'], true],
    [['status', '--json=true'], true],
    [['status', '--', '--json'], false],
    [['status', '--json', '--', 'value'], true],
    [['status', '--jsonish'], false],
    [[], false],
  ])('detects JSON intent before option parsing: %j', (args, expected) => {
    expect(rawArgumentsRequestJson(args)).toBe(expected)
  })
})

describe('createJsonReporter', () => {
  it.each([true, false])('routes redacted progress with JSON mode %s', async json => {
    const { reporter, stdout, stderr } = context(json, { TEST_TOKEN: 'fixture-progress-secret' })
    await reporter.log('Progress fixture-progress-secret', 'stdout')
    expect(stdout.text()).toBe(json ? '' : 'Progress [redacted]\n')
    expect(stderr.text()).toBe(json ? 'Progress [redacted]\n' : '')
  })

  it('writes the original result once without an envelope and keeps logs on stderr', async () => {
    const { reporter, stdout, stderr } = context()
    const result = { totalKeys: 2, locales: [{ locale: 'en', missing: 1, handWritten: true }] }
    await reporter.log('Inspecting locales')
    await reporter.result(result)
    await reporter.result({ ignored: true })
    expect(await reporter.error(new SafeError('Config cannot be read.'))).toBe(2)
    expect(stdout.text()).toBe(`${JSON.stringify(result)}\n`)
    expect(stderr.text()).toBe('Inspecting locales\n')
    expect(stdout.stream.listenerCount('error')).toBe(0)
    expect(stderr.stream.listenerCount('error')).toBe(0)
  })

  it('serializes only safe typed error fields, including Error properties', async () => {
    const { reporter, stdout, stderr } = context()
    const error = new SafeError('Config cannot be read.')
    Object.assign(error, { headers: { authorization: 'secret' }, prompt: 'private prompt' })
    expect(await reporter.error(error)).toBe(2)
    expect(JSON.parse(stdout.text())).toEqual({
      error: {
        code: 'CONFIG_INVALID', message: 'Config cannot be read.',
        file: 'lexaflow.config.ts', key: 'sourceLocale', locale: 'en',
      },
    })
    expect(stderr.text()).toBe('')
  })

  it.each([
    new Error('sk-ant-secret request failed'),
    { code: 'AUTHENTICATION_ERROR', message: 'Bearer secret', exitCode: 2 },
    { name: 'GroupCommandError', code: 'bad code', message: 'secret', exitCode: 2 },
    { name: 'GroupCommandError', code: 'CONFIG_INVALID', message: 'secret', exitCode: 0 },
    'secret',
    null,
  ])('does not expose arbitrary thrown values', async (error) => {
    const { reporter, stdout, stderr } = context()
    expect(await reporter.error(error)).toBe(1)
    expect(JSON.parse(stdout.text())).toEqual({ error: { code: 'INTERNAL_ERROR', message: expect.stringMatching(/^Internal error \(\w+\)\. Rerun with --verbose for details\.$/) } })
    expect(stdout.text()).not.toMatch(/secret/i)
    expect(stderr.text()).toBe('')
  })

  it.each([
    [false, {}, true, true],
    [true, {}, true, false],
    [false, {}, false, false],
    [false, { NO_COLOR: '' }, true, false],
    [false, { TERM: 'dumb' }, true, false],
  ])('disables progress for JSON, non-TTY and colorless terminals', (json, env, isTTY, expected) => {
    expect(context(json, env, isTTY).reporter.progressEnabled).toBe(expected)
  })

  it('prints terminal errors and logs without control sequences', async () => {
    const { reporter, stdout, stderr } = context(false)
    await reporter.log('\u001b[31mInspecting\u001b[0m')
    expect(await reporter.error(new SafeError('\u001b[31mConfig cannot be read.\u001b[0m'))).toBe(2)
    expect(stdout.text()).toBe('')
    expect(stderr.text()).toBe('Inspecting\nCONFIG_INVALID: Config cannot be read.\n  at lexaflow.config.ts\n')
  })

  it('uses an injected terminal summary while preserving the JSON result', async () => {
    const terminal = context(false)
    const json = context(true)
    await terminal.reporter.result({ missing: 2 }, '\u001b[31m2 translations missing\u001b[0m')
    await json.reporter.result({ missing: 2 }, '2 translations missing')
    expect(terminal.stdout.text()).toBe('2 translations missing\n')
    expect(json.stdout.text()).toBe('{"missing":2}\n')
  })

  it('awaits a large buffered write and removes its listener', async () => {
    const chunks: string[] = []
    const stdout = new Writable({
      highWaterMark: 32,
      write(chunk: Buffer, _encoding, callback) {
        setImmediate(() => { chunks.push(chunk.toString()); callback() })
      },
    })
    const reporter = createJsonReporter({ json: true, stdout, stderr: capture().stream })
    const data = 'x'.repeat(1024 * 1024)
    await reporter.result({ data })
    expect(JSON.parse(chunks.join(''))).toEqual({ data })
    expect(stdout.listenerCount('error')).toBe(0)
  })

  it('drops broken-pipe output and preserves command error codes', async () => {
    const stdout = new Writable({
      write(_chunk, _encoding, callback) {
        callback(Object.assign(new Error('Reader closed'), { code: 'EPIPE' }))
      },
    })
    const stderr = capture()
    const reporter = createJsonReporter({ json: true, stdout, stderr: stderr.stream })
    await expect(reporter.result({ data: 'x' })).resolves.toBeUndefined()
    expect(await reporter.error(new SafeError('Config cannot be read.'))).toBe(2)
    await reporter.log('Still reported on stderr')
    expect(stderr.text()).toBe('Still reported on stderr\n')
    expect(stdout.listenerCount('error')).toBe(0)
  })

  it('propagates other stream failures without trying to print a second object', async () => {
    let writes = 0
    const failure = Object.assign(new Error('Disk failed'), { code: 'EIO' })
    const stdout = new Writable({
      write(_chunk, _encoding, callback) { writes++; callback(failure) },
    })
    const reporter = createJsonReporter({ json: true, stdout, stderr: capture().stream })
    await expect(reporter.result({ result: true })).rejects.toBe(failure)
    await expect(reporter.error(failure)).rejects.toBe(failure)
    expect(writes).toBe(1)
    expect(stdout.listenerCount('error')).toBe(0)
  })

  it('does not claim an invalid result was emitted before reporting failure', async () => {
    const { reporter, stdout } = context()
    const program = new Command().option('--json').action(async () => reporter.result(undefined))
    expect(await runReportedCommand(program, ['--json'], reporter)).toBe(1)
    expect(JSON.parse(stdout.text())).toMatchObject({ error: { code: 'INTERNAL_ERROR', message: expect.stringContaining('TypeError') } })
  })

  it('refuses a toJSON method that would remove the result object', async () => {
    const { reporter, stdout } = context()
    const program = new Command().option('--json').action(async () => reporter.result({ toJSON: () => undefined }))
    expect(await runReportedCommand(program, ['--json'], reporter)).toBe(1)
    expect(JSON.parse(stdout.text())).toMatchObject({ error: { code: 'INTERNAL_ERROR', message: expect.stringContaining('TypeError') } })
  })
})

describe('runReportedCommand', () => {
  it.each([
    [['status', '--json', '--unknown-option'], "unknown option '--unknown-option'"],
    [['status', '--config', '--json'], "option '--config <path>' argument missing"],
    [['translate', '--json'], "required option '--locales <locales>' not specified"],
    [['private-command', '--json'], "unknown command 'private-command'"],
  ])('reports parse failure once before actions: %j', async (args, message) => {
    const { reporter, stdout, stderr } = context(rawArgumentsRequestJson(args))
    let called = false
    const program = new Command().name('lexaflow').option('--json')
    program.command('status').option('--json').option('--config <path>').action(() => { called = true })
    program.command('translate').option('--json').requiredOption('--locales <locales>').action(() => { called = true })
    expect(await runReportedCommand(program, args, reporter)).toBe(2)
    expect(JSON.parse(stdout.text())).toEqual({ error: { code: 'INVALID_OPTIONS', message } })
    expect(stderr.text()).toBe('')
    expect(called).toBe(false)
  })

  it('handles nested commands and installation before future command creation', async () => {
    const { reporter, stdout, stderr } = context()
    const program = new Command()
    installJsonErrorHandling(program, reporter)
    program.command('lock').command('merge').option('--json').requiredOption('--config <path>')
    expect(await runReportedCommand(program, ['lock', 'merge', '--json'], reporter)).toBe(2)
    expect(JSON.parse(stdout.text())).toEqual({ error: { code: 'INVALID_OPTIONS', message: "required option '--config <path>' not specified" } })
    expect(stderr.text()).toBe('')
  })

  it('reports a pre-action config error without invoking the action', async () => {
    const { reporter, stdout, stderr } = context()
    let called = false
    const program = new Command().option('--json')
      .hook('preAction', () => { throw new SafeError('Config cannot be read.') })
      .action(() => { called = true })
    expect(await runReportedCommand(program, ['--json'], reporter)).toBe(2)
    expect(JSON.parse(stdout.text())).toMatchObject({ error: { code: 'CONFIG_INVALID' } })
    expect(called).toBe(false)
    expect(stderr.text()).toBe('')
  })

  it('preserves a structured partial result and its captured action exit', async () => {
    const { reporter, stdout } = context()
    let code = 0
    const program = new Command().option('--json').action(async () => {
      await reporter.result({ translated: 1, failed: 1, pending: 1, errors: [{ key: 'nav', locale: 'en', error: 'Refused' }] })
      code = 3
    })
    expect(await runReportedCommand(program, ['--json'], reporter, () => code)).toBe(3)
    expect(JSON.parse(stdout.text())).toMatchObject({ translated: 1 })
    expect(stdout.text().trim().split('\n')).toHaveLength(1)
  })

  it('does not turn a stream failure into a command error', async () => {
    const failure = Object.assign(new Error('Disk failed'), { code: 'EIO' })
    const stdout = new Writable({ write(_chunk, _encoding, callback) { callback(failure) } })
    const reporter = createJsonReporter({ json: true, stdout, stderr: capture().stream })
    const program = new Command().option('--json').action(async () => reporter.result({ result: true }))
    await expect(runReportedCommand(program, ['--json'], reporter)).rejects.toBe(failure)
  })

  it('keeps the selected exit when a real pipe reader closes early', async () => {
    const reporterModule = fileURLToPath(new URL('../../src/cli/json-reporter.ts', import.meta.url))
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
import { registerHooks } from 'node:module'
import { Command } from 'commander'
// Source files import siblings as .js
registerHooks({ resolve(specifier, context, next) { try { return next(specifier, context) } catch (error) { if (specifier.startsWith('.') && specifier.endsWith('.js')) return next(specifier.slice(0, -3) + '.ts', context); throw error } } })
const { createJsonReporter, runReportedCommand } = await import(${JSON.stringify(reporterModule)})
const reporter = createJsonReporter({json:true,stdout:process.stdout,stderr:process.stderr})
const program = new Command().action(async()=>reporter.result({data:'x'.repeat(1024*1024)}))
process.exitCode = await runReportedCommand(program,[],reporter,()=>3)
`], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.stdout.once('data', () => child.stdout.destroy())
    const exitCode = await new Promise<number | null>(resolve => child.on('close', resolve))
    expect(stderr).toBe('')
    expect(exitCode).toBe(3)
  })
})

describe('command error diagnostics', () => {
  it('keeps public error locations and bounds very long messages', () => {
    const message = 'x'.repeat(4001)
    const result = toReportedError({ name: 'ConfigError', code: 'BAD_SETTING', message, file: 'cfg.json', key: 'mode', locale: 'pl', line: 2, column: 8 })
    expect(result).toEqual({ name: 'GroupCommandError', code: 'BAD_SETTING', exitCode: 2,
      message: 'x'.repeat(4000) + '…', file: 'cfg.json', key: 'mode', locale: 'pl', line: 2, column: 8 })
    expect(toReportedError({ name: 'UsageError' })).toMatchObject({ code: 'INVALID_OPTIONS', message: 'INVALID_OPTIONS' })
    expect(toReportedError({ name: 'GroupCommandError', code: 'FAILED', exitCode: 3, message: 'Failed' }).exitCode).toBe(1)
  })

  it('keeps cause chains bounded and omits private values outside verbose mode', () => {
    const err = new Error('outer', { cause: 'private cause' })
    delete err.stack
    expect(toReportedError(err, { verbose: true }).details).toEqual(['Error: outer', 'Caused by: private cause'])
    err.cause = err
    expect(toReportedError(err, { verbose: true }).details).toEqual(['Error: outer'])
    expect(toReportedError(err).details).toBeUndefined()
    expect(toReportedError({ name: 'WriteResourceError', code: 'LOCK_CONTENDED' }).code).toBe('INTERNAL_ERROR')
    expect(toReportedError({ name: 'ExecutionCleanupError' })).toMatchObject({ code: 'CLEANUP_TIMEOUT', exitCode: 1 })
    expect(toReportedError(new CommanderError(1, 'commander.invalidArgument', 'error: ')).message).toBe('Invalid command arguments.')
  })
})

it('renders a location once and supplies column one when only a line is available', async () => {
  for (const [extra, expected] of [
    [{ file: 'config.json', line: 4 }, '\n  at config.json:4:1'],
    [{ file: 'config.json', line: 4, column: 3 }, '\n  at config.json:4:3'],
    [{ file: 'config.json', message: 'Inspect config.json' }, 'Inspect config.json'],
  ] as const) {
    const { reporter, stderr } = context(false)
    await reporter.error({ name: 'GroupCommandError', code: 'CONFIG_INVALID', exitCode: 2, message: 'Invalid field', ...extra })
    expect(stderr.text().trimEnd()).toContain(expected)
    expect(stderr.text().match(/config\.json/g)).toHaveLength(1)
  }
})

it('pretty-prints a terminal result when the command has no text summary', async () => {
  const { reporter, stdout } = context(false)
  await reporter.result({ missing: 2 })
  expect(stdout.text()).toBe('{\n  "missing": 2\n}\n')
})
