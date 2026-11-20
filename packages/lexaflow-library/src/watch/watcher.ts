import { watch as chokidarWatch, type FSWatcher } from 'chokidar'
import type { LexaflowConfig } from '../types/config.js'
import type { GroupEngine, GroupTranslateOptions, GroupTranslateResult, WatchSession } from '../types/group-engine.js'
import { createExecutionControl, ExecutionCleanupError, ExecutionStoppedError, executionShutdownDeadline, isExecutionStopped } from '../core/execution-control.js'
import { RunStoppedError, UsageError } from '../core/errors.js'
import { SourceCatalogError } from '../core/source-catalog.js'
import { OutputSnapshotError } from '../core/output-snapshot.js'
import { InspectionSnapshotError } from '../core/inspection-snapshot.js'
import { WriteResourceError } from '../lock/coordinator.js'
import { TransactionError } from '../lock/transaction.js'
import { GroupLockError } from '../lock/v8-errors.js'
import { createDebounce } from './debounce.js'
import { createLogger } from '../utils/logger.js'
import { isExcludedPath, isSourceFile, resolveWatchRoots } from '../utils/glob.js'

const logger = createLogger('watch')

export interface WatcherOptions {
  config: LexaflowConfig
  translate: GroupEngine['translate']
  cwd: string
  translateOptions?: GroupTranslateOptions
  /** Stop on SIGINT/SIGTERM. Off by default: a library does not own process signals. */
  handleSignals?: boolean
}

const RETRY_ATTEMPTS = 5

/** Another writer or a mid-merge lock: the change is retried instead of ending the session. A lock of another version never heals, so it ends it. */
function isContention(error: unknown): boolean {
  return error instanceof WriteResourceError || error instanceof GroupLockError && error.code !== 'LOCK_UNSUPPORTED_VERSION'
    || error instanceof TransactionError && error.code === 'TRANSACTION_BUSY'
    || error instanceof InspectionSnapshotError && error.code === 'CONCURRENT_MODIFICATION'
}

export function createWatcher(options: WatcherOptions): { start(): Promise<WatchSession>; stop(): Promise<void> } {
  const { config, translate, cwd } = options
  const snapshot = { ...options.translateOptions, ...(options.translateOptions?.locales === undefined ? {} : { locales: [...options.translateOptions.locales] }) }
  const handleSignals = options.handleSignals === true
  const retryDelayMs = Math.max(config.watch.debounce, 1000)
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retries = 0
  const debounce = createDebounce(config.watch.debounce)
  let fsWatcher: FSWatcher | undefined
  let startPromise: Promise<WatchSession> | undefined
  let stopping: Promise<void> | undefined
  let active: Promise<void> | undefined
  let queued = false
  let failure: unknown
  let failed = false
  let resolveReady: (() => void) | undefined
  let rejectReady: ((error: unknown) => void) | undefined
  let control: ReturnType<typeof createExecutionControl> | undefined
  const controller = new AbortController()
  let resolveClosed!: () => void
  let rejectClosed!: (error: unknown) => void
  const closed = new Promise<void>((resolve, reject) => { resolveClosed = resolve; rejectClosed = reject })
  // Consumers still receive the rejection, including when startup never exposes the session.
  void closed.catch(() => {})
  const session: WatchSession = { closed, stop }

  function fail(error: unknown): void {
    if (!failed) { failed = true; failure = error }
    void stop().catch(() => {})
  }

  function report(result: GroupTranslateResult): void {
    const usage = result.usage?.total
    const usageSummary = usage ? `, usage ${usage.requests} requests, ${usage.inputTokens} input / ${usage.outputTokens} output tokens` : ''
    if (result.stopped) logger.warn(`Stopped (${result.stopped.reason}), ${result.pending} pending: ${result.stopped.message}${usageSummary}`)
    else logger.info(`Translated ${result.translated}, skipped ${result.skipped}, failed ${result.failed}${usageSummary}`)
  }

  function schedule(): void {
    if (stopping !== undefined) return
    if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
    queued = true
    if (active !== undefined) return
    active = (async () => {
      while (queued && stopping === undefined) {
        queued = false
        try {
          report(await translate({ ...snapshot, signal: control?.signal }))
          retries = 0
        } catch (error) {
          if (error instanceof ExecutionCleanupError && error.result !== undefined && 'translated' in error.result) {
            report(error.result)
            fail(error)
            return
          }
          if (isExecutionStopped(error)) {
            if (error.code === 'DEADLINE_EXCEEDED') fail(error)
            else void stop().catch(() => {})
            return
          }
          if (error instanceof RunStoppedError) report(error.result)
          else if (isContention(error)) retryLater(error)
          else if (error instanceof SourceCatalogError || error instanceof OutputSnapshotError
            || (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')) logger.warn(error instanceof Error ? error.message : 'Source changed during watch cycle')
          else { fail(error); return }
        }
      }
    })().finally(() => { active = undefined })
    void active.catch(fail)
  }

  function retryLater(error: unknown): void {
    const message = error instanceof Error ? error.message : 'Write contention'
    if (retries >= RETRY_ATTEMPTS) {
      retries = 0
      logger.warn(`${message}; gave up after ${RETRY_ATTEMPTS} retries, the next change triggers a new run`)
      return
    }
    retries++
    logger.warn(`${message}; retrying in ${retryDelayMs} ms (${retries}/${RETRY_ATTEMPTS})`)
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    retryTimer = setTimeout(() => { retryTimer = undefined; schedule() }, retryDelayMs)
  }

  function handleFileEvent(action: string, path: string): void {
    if (stopping !== undefined || !isSourceFile(path, config.sourceFiles)) return
    logger.info(`File ${action}: ${path}`)
    debounce(schedule)
  }

  function onSignal(): void { void stop().catch(() => {}) }
  function onAbort(): void {
    const reason: unknown = control?.signal.reason
    if (isExecutionStopped(reason) && reason.code === 'DEADLINE_EXCEEDED') fail(reason)
    else onSignal()
  }

  function stop(): Promise<void> {
    if (stopping !== undefined) return stopping
    // Set stopping before abort dispatch or queued callbacks can re-enter shutdown.
    stopping = Promise.resolve().then(async () => {
      debounce.cancel()
      queued = false
      if (retryTimer !== undefined) clearTimeout(retryTimer)
      if (handleSignals) {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
      }
      control?.signal.removeEventListener('abort', onAbort)
      controller.abort(new ExecutionStoppedError('CANCELLED'))
      rejectReady?.(failed ? failure : new ExecutionStoppedError('CANCELLED'))
      const deadline = executionShutdownDeadline(control ?? snapshot)
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const drained = Promise.allSettled([Promise.resolve().then(() => fsWatcher?.close()), active]).then(results => {
          for (const result of results) if (result.status === 'rejected') throw result.reason
        })
        await Promise.race([drained, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Watcher shutdown timed out')), Math.max(0, deadline - Date.now()))
        })])
      } catch (error) {
        if (!failed) { failed = true; failure = error }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        control?.dispose()
      }
      logger.info('Watcher stopped')
      if (failed) { rejectClosed(failure); throw failure }
      resolveClosed()
    })
    void stopping.catch(() => {})
    return stopping
  }

  return {
    start(): Promise<WatchSession> {
      if (startPromise !== undefined) return startPromise
      startPromise = (async () => {
        if (stopping !== undefined) throw new ExecutionStoppedError('CANCELLED')
        const upstream = snapshot.signal
        if (upstream !== undefined && !(upstream instanceof AbortSignal)) throw new UsageError('signal must be an AbortSignal')
        const onUpstreamAbort = () => controller.abort(upstream?.reason)
        upstream?.addEventListener('abort', onUpstreamAbort, { once: true })
        if (upstream?.aborted) onUpstreamAbort()
        try {
          control = createExecutionControl({ ...snapshot, signal: controller.signal })
          const originalDispose = control.dispose
          control.dispose = () => { upstream?.removeEventListener('abort', onUpstreamAbort); originalDispose() }
          control.throwIfStopped()
          const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
          void ready.catch(() => {})
          fsWatcher = chokidarWatch(resolveWatchRoots(config.sourceFiles, cwd), {
            ignoreInitial: true, cwd, ignored: path => isExcludedPath(path, cwd),
          })
          fsWatcher.on('change', path => handleFileEvent('changed', path))
          fsWatcher.on('add', path => handleFileEvent('added', path))
          fsWatcher.on('unlink', path => handleFileEvent('removed', path))
          fsWatcher.on('error', fail)
          fsWatcher.on('ready', () => resolveReady?.())
          if (handleSignals) {
            process.on('SIGINT', onSignal)
            process.on('SIGTERM', onSignal)
          }
          control.signal.addEventListener('abort', onAbort, { once: true })
          await ready
          control.throwIfStopped()
          logger.info('Watching for changes...')
          return session
        } catch (error) {
          upstream?.removeEventListener('abort', onUpstreamAbort)
          if (stopping === undefined) fail(error)
          await stop().catch(() => {})
          throw error
        }
      })()
      return startPromise
    },
    stop,
  }
}
