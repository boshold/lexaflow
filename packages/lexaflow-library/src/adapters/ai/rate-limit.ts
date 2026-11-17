import { QuotaExhaustedError } from './errors.js'
import { abortableDelay, createExecutionControl, type ExecutionControlOptions, type ExecutionControl } from '../../core/execution-control.js'

export interface RateLimits {
  rpm: number
  tpm: number
  rpd?: number
}

export interface RateLimitClock {
  now(): number
  sleep(ms: number, control?: ExecutionControlOptions): Promise<void>
}

export interface RateLimiter {
  acquire(estimatedTokens: number, control?: ExecutionControlOptions): Promise<void>
  record(actualTokens: number, reservation?: RateLimitReservation): void
  onRateLimited(waitMs: number): void
  readonly requestsToday: number
}

export interface RateLimitReservation {
  readonly id: number
}

export interface TrackedRateLimiter extends RateLimiter {
  acquireTracked(estimatedTokens: number, control?: ExecutionControlOptions): Promise<RateLimitReservation>
  release(reservation: RateLimitReservation): void
}

interface Entry {
  id: number
  at: number
  tokens: number
  pending: boolean
}

const WINDOW_MS = 60_000

const systemClock: RateLimitClock = {
  now: () => Date.now(),
  sleep: (ms, control) => abortableDelay(ms, control),
}

export function createRateLimiter(
  limits: RateLimits,
  clock: RateLimitClock = systemClock,
  onWait?: (waitMs: number) => void,
): TrackedRateLimiter {
  const entries: Entry[] = []
  const reservations = new WeakMap<RateLimitReservation, Entry>()
  let blockedUntil = 0
  let requestCount = 0
  let day = dayKey(clock.now())
  let serial = Promise.resolve()
  let nextId = 1

  function refreshDay(): void {
    const currentDay = dayKey(clock.now())
    if (currentDay === day) return
    day = currentDay
    requestCount = 0
  }

  function prune(now: number): void {
    while (entries[0] && entries[0].at <= now - WINDOW_MS) entries.shift()
  }

  async function acquireSlot(estimatedTokens: number, control: ExecutionControl, onReserved: (reservation: RateLimitReservation) => void): Promise<RateLimitReservation> {
    const tokens = Math.min(limits.tpm, Math.max(0, Math.ceil(estimatedTokens)))
    while (true) {
      control.throwIfStopped()
      refreshDay()
      if (limits.rpd !== undefined && requestCount >= limits.rpd) {
        throw new QuotaExhaustedError(`explicit daily request limit of ${limits.rpd} exhausted`, 'rpd')
      }

      const now = clock.now()
      prune(now)
      let readyAt = Math.max(now, blockedUntil)
      if (entries.length >= limits.rpm) readyAt = Math.max(readyAt, entries[0]!.at + WINDOW_MS)

      let excess = entries.reduce((sum, entry) => sum + entry.tokens, 0) + tokens - limits.tpm
      if (excess > 0) {
        for (const entry of entries) {
          excess -= entry.tokens
          if (excess <= 0) {
            readyAt = Math.max(readyAt, entry.at + WINDOW_MS)
            break
          }
        }
      }

      if (readyAt > now) {
        const waitMs = readyAt - now
        onWait?.(waitMs)
        await control.wait(clock.sleep(waitMs, control))
        continue
      }

      const reservation = { id: nextId++ }
      const entry = { ...reservation, at: now, tokens, pending: true }
      entries.push(entry)
      reservations.set(reservation, entry)
      requestCount++
      onReserved(reservation)
      return reservation
    }
  }

  function release(reservation: RateLimitReservation): void {
    const entry = reservations.get(reservation) ?? entries.find(candidate => candidate.id === reservation.id)
    if (!entry?.pending) return
    entry.pending = false
    reservations.delete(reservation)
    const index = entries.indexOf(entry)
    if (index >= 0) entries.splice(index, 1)
    refreshDay()
    if (dayKey(entry.at) === day) requestCount = Math.max(0, requestCount - 1)
  }

  function enqueue(estimatedTokens: number, options: ExecutionControlOptions = {}): Promise<RateLimitReservation> {
    const control = createExecutionControl(options)
    const previous = serial
    let owned: RateLimitReservation | undefined
    const acquired = previous.then(() => acquireSlot(estimatedTokens, control, reservation => { owned = reservation }))
    const delivered = (async () => {
      try {
        const reservation = await control.wait(acquired)
        control.throwIfStopped()
        owned = undefined
        return reservation
      } catch (error) {
        if (owned !== undefined) release(owned)
        throw error
      } finally { control.dispose() }
    })()
    const settled = delivered.then(() => undefined, () => undefined)
    serial = previous.then(() => settled)
    return delivered
  }

  return {
    acquire(estimatedTokens, control) {
      return enqueue(estimatedTokens, control).then(() => undefined)
    },
    acquireTracked(estimatedTokens, control) {
      return enqueue(estimatedTokens, control)
    },
    release,
    record(actualTokens, reservation) {
      const entry = reservation === undefined
        ? entries.find(candidate => candidate.pending)
        : reservations.get(reservation) ?? entries.find(candidate => candidate.id === reservation.id)
      if (!entry?.pending) return
      entry.tokens = Math.max(0, Math.ceil(actualTokens))
      entry.pending = false
      if (reservation !== undefined) reservations.delete(reservation)
    },
    onRateLimited(waitMs) {
      blockedUntil = Math.max(blockedUntil, clock.now() + Math.max(0, waitMs))
    },
    get requestsToday() {
      refreshDay()
      return requestCount
    },
  }
}

function dayKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10)
}
