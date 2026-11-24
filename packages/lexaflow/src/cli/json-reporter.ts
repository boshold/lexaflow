import { Writable } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import { Command, CommanderError } from 'commander'
import type { ReportedError } from './errors.js'
import { createSecretRedactor } from './redact.js'
import type { SecretRedactor } from './redact.js'

export interface JsonReporterOptions {
  json: boolean
  stdout: Writable
  stderr: Writable
  env?: NodeJS.ProcessEnv
  isTTY?: boolean
  /** Adds the cause chain and stack of internal errors */
  verbose?: boolean
}

export interface JsonReporter {
  readonly json: boolean
  readonly verbose: boolean
  readonly progressEnabled: boolean
  readonly redact: SecretRedactor
  result(value: unknown, terminalText?: string): Promise<void>
  error(error: unknown): Promise<number>
  log(message: string, stream?: 'stdout' | 'stderr'): Promise<void>
}

function renderErrorText(error: ReportedError): string {
  const message = error.message.startsWith(`${error.code}:`) ? error.message : `${error.code}: ${error.message}`
  const location = error.file === undefined || message.includes(error.file) ? '' : `\n  at ${error.file}${error.line === undefined ? '' : `:${error.line}:${error.column ?? 1}`}`
  return [`${message}${location}`, ...error.details ?? []].join('\n')
}

function rawFlag(args: readonly string[], flag: string): boolean {
  for (const arg of args) {
    if (arg === '--') return false
    if (arg === flag || arg.startsWith(`${flag}=`)) return true
  }
  return false
}

export function rawArgumentsRequestVerbose(args: readonly string[]): boolean {
  return rawFlag(args, '--verbose')
}

export function rawArgumentsRequestJson(args: readonly string[]): boolean {
  return rawFlag(args, '--json')
}

export function createJsonReporter(options: JsonReporterOptions): JsonReporter {
  const broken = new WeakSet<Writable>()
  const writeErrors = new WeakSet<Error>()
  const env = options.env ?? process.env
  const redact = createSecretRedactor(env)
  const verbose = options.verbose === true
  let emitted = false

  async function write(stream: Writable, raw: string): Promise<void> {
    const text = redact(raw)
    if (broken.has(stream)) return
    if (stream.destroyed) {
      if (stream.errored && !('code' in stream.errored && stream.errored.code === 'EPIPE')) {
        writeErrors.add(stream.errored)
        throw stream.errored
      }
      return
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let fallback: NodeJS.Immediate | undefined
      function cleanup(): void {
        stream.removeListener('error', onError)
        if (fallback) clearImmediate(fallback)
      }
      function finish(error?: Error | null): void {
        if (settled) return
        settled = true
        cleanup()
        if (error && 'code' in error && error.code === 'EPIPE') {
          broken.add(stream)
          resolve()
        } else if (error) {
          writeErrors.add(error)
          reject(error)
        } else {
          resolve()
        }
      }
      function onError(error: Error): void {
        finish(error)
      }
      stream.on('error', onError)
      try {
        stream.write(text, (error) => {
          if (settled) return
          if (error) {
            // Writable emits its error after the write callback.
            fallback = setImmediate(() => finish(error))
          } else {
            finish()
          }
        })
      } catch (error) {
        if (error instanceof Error) finish(error)
        else finish(new Error('Output write failed.'))
      }
    })
  }

  return {
    json: options.json,
    verbose,
    redact,
    progressEnabled: !options.json && options.isTTY === true && env.NO_COLOR === undefined && env.TERM !== 'dumb',
    async result(value, terminalText) {
      if (emitted) return
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError('Command result must be an object.')
      }
      const text = options.json || terminalText === undefined
        ? JSON.stringify(value, null, options.json ? undefined : 2)
        : stripVTControlCharacters(terminalText)
      if (text === undefined || (options.json && !text.startsWith('{'))) {
        throw new TypeError('Command result must serialize to an object.')
      }
      emitted = true
      await write(options.stdout, `${text}\n`)
    },
    async error(error) {
      if (error instanceof Error && writeErrors.has(error)) throw error
      const { toReportedError } = await import('./errors.js')
      const safe = toReportedError(error, { verbose })
      if (!emitted) {
        emitted = true
        const { code, message, file, key, locale, line, column, details } = safe
        if (options.json) {
          await write(options.stdout, `${JSON.stringify({ error: { code, message, file, key, locale, line, column, details } })}\n`)
        } else {
          await write(options.stderr, `${stripVTControlCharacters(renderErrorText(safe))}\n`)
        }
      }
      return safe.exitCode
    },
    async log(message, stream = 'stderr') {
      await write(stream === 'stdout' && !options.json ? options.stdout : options.stderr, `${stripVTControlCharacters(message)}\n`)
    },
  }
}

export function installJsonErrorHandling(program: Command, reporter: JsonReporter, captured: string[] = []): void {
  program.configureOutput({ writeErr: () => {}, ...(reporter.json ? { writeOut: (text: string) => { captured.push(text) } } : {}) })
  program.showHelpAfterError(false).showSuggestionAfterError(false).exitOverride()
  for (const child of program.commands) installJsonErrorHandling(child, reporter, captured)
}

export async function runReportedCommand(
  program: Command,
  args: readonly string[],
  reporter: JsonReporter,
  actionExit: () => number = () => 0,
): Promise<number> {
  const captured: string[] = []
  installJsonErrorHandling(program, reporter, captured)
  try {
    await program.parseAsync([...args], { from: 'user' })
    return actionExit()
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) {
      // --json keeps stdout one JSON document, also for --help and --version
      const text = stripVTControlCharacters(captured.join('')).trimEnd()
      if (reporter.json && text !== '') await reporter.result(error.code === 'commander.version' ? { version: text } : { help: text })
      return 0
    }
    return reporter.error(error)
  }
}
