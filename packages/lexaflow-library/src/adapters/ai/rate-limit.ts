import { QuotaExhaustedError } from './errors.js'

export interface RateLimits {
  rpm: number
  tpm: number
  rpd?: number
}

export interface RateLimitClock {
  now(): number
  sleep(ms: number): Promise<void>
}

export interface RateLimiter {
  acquire(estimatedTokens: number): Promise<void>
  record(actualTokens: number, reservation?: RateLimitReservation): void
  onRateLimited(waitMs: number): void
  readonly requestsToday: number
}

export interface RateLimitReservation {
  readonly id: number
}

export interface TrackedRateLimiter extends RateLimiter {
  acquireTracked(estimatedTokens: number): Promise<RateLimitReservation>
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
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
}

export function createRateLimiter(
  limits: RateLimits,
  clock: RateLimitClock = systemClock,
  onWait?: (waitMs: number) => void,
): TrackedRateLimiter {
  const entries: Entry[] = []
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

  async function acquireSlot(estimatedTokens: number): Promise<RateLimitReservation> {
    const tokens = Math.min(limits.tpm, Math.max(0, Math.ceil(estimatedTokens)))
    while (true) {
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
        await clock.sleep(waitMs)
        continue
      }

      const reservation = { id: nextId++ }
      entries.push({ ...reservation, at: now, tokens, pending: true })
      requestCount++
      return reservation
    }
  }

  function enqueue(estimatedTokens: number): Promise<RateLimitReservation> {
    const acquired = serial.then(() => acquireSlot(estimatedTokens))
    serial = acquired.then(() => undefined, () => undefined)
    return acquired
  }

  return {
    acquire(estimatedTokens) {
      return enqueue(estimatedTokens).then(() => undefined)
    },
    acquireTracked(estimatedTokens) {
      return enqueue(estimatedTokens)
    },
    record(actualTokens, reservation) {
      const entry = reservation === undefined
        ? entries.find(candidate => candidate.pending)
        : entries.find(candidate => candidate.id === reservation.id && candidate.pending)
      if (!entry) return
      entry.tokens = Math.max(0, Math.ceil(actualTokens))
      entry.pending = false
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
