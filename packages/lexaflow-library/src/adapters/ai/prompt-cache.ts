import { createHash } from 'node:crypto'

/** Cache entries of the default (5-minute) TTL, counted from the start of the request; a read refreshes it */
export const PROMPT_CACHE_TTL_MS = 5 * 60_000

/** Longest wait for the first request of a prefix; after it, a waiting request goes ahead and writes the prefix itself */
export const PROMPT_CACHE_WAIT_MS = 120_000

// Minimum cacheable prefix per Anthropic model, prompt caching docs 2026-11; shorter prefixes are not cached
const CACHE_MINIMUMS: ReadonlyArray<[RegExp, number]> = [
  [/claude-sonnet-5(?:-\d{8})?$/, 1024],
  [/claude-(?:opus|sonnet|haiku|fable|mythos)-5(?:-|$)/, 512],
  [/claude-opus-4-[56](?:-|$)|claude-haiku-4-5(?:-|$)|claude-opus-4-5(?:-|$)/, 4096],
  [/claude-opus-4-7(?:-|$)|claude-mythos-preview|claude-3-5-haiku|claude-haiku-3-5/, 2048],
  [/claude-opus-4-8(?:-|$)|claude-sonnet-4(?:-|$)|claude-opus-4(?:-[01])?(?:-\d{8})?$|claude-opus-4-1(?:-|$)/, 1024],
]

/** Minimum prefix length (tokens) that `model` caches; undefined for an unknown model */
export function cacheMinimumTokens(model: string): number | undefined {
  return CACHE_MINIMUMS.find(([pattern]) => pattern.test(model))?.[1]
}

/** Whether a prefix of `prefixTokens` is worth a cache marker on `model` (unknown models get one; it costs nothing when too short) */
export function cachesPrefix(model: string, prefixTokens: number): boolean {
  const minimum = cacheMinimumTokens(model)
  return minimum === undefined || prefixTokens >= minimum
}

/** Whether cache reads count toward the input token rate limit of `model` (on the Claude API only for Haiku 3.5) */
export function cacheReadsRateLimited(model: string): boolean {
  return /claude-3-5-haiku|claude-haiku-3-5/.test(model)
}

export function promptCacheKey(model: string, schema: string, instructions: string): string {
  return createHash('sha256').update(JSON.stringify([model, schema, instructions])).digest('hex')
}

interface Entry {
  /** Resolves when the first request with this prefix has an answer */
  ready: Promise<void>
  warm: boolean
  /** Start of the last request that wrote or read the entry */
  lastUsed: number
}

/**
 * A cache entry is readable only once the response that writes it has started, so parallel requests with a new
 * prefix would all miss and all pay the write. The first request of a prefix goes alone; the others wait for its
 * answer (at most `waitMs`, then they go ahead and write), then fan out. Entries older than the TTL count as cold.
 */
export class PromptCacheWarmup {
  private readonly entries = new Map<string, Entry>()

  constructor(private readonly now: () => number = Date.now, private readonly waitMs = PROMPT_CACHE_WAIT_MS) {}

  /** Whether a request with this prefix will most likely read the cache */
  isWarm(key: string): boolean {
    const entry = this.entries.get(key)
    return entry !== undefined && entry.warm && this.now() - entry.lastUsed < PROMPT_CACHE_TTL_MS
  }

  async run<T>(key: string, request: () => Promise<T>): Promise<T> {
    for (;;) {
      const entry = this.entries.get(key)
      if (entry && (this.isWarm(key) || !entry.warm)) {
        if (entry.warm) return this.use(entry, request)
        if (!await this.settles(entry.ready)) return request()
        continue
      }
      let release = (): void => {}
      const ready = new Promise<void>((resolve) => {
        release = resolve
      })
      const writing: Entry = { ready, warm: false, lastUsed: this.now() }
      this.entries.set(key, writing)
      try {
        const result = await request()
        writing.warm = true
        return result
      } catch (error) {
        if (this.entries.get(key) === writing) this.entries.delete(key)
        throw error
      } finally {
        release()
      }
    }
  }

  private use<T>(entry: Entry, request: () => Promise<T>): Promise<T> {
    entry.lastUsed = this.now()
    return request()
  }

  private async settles(ready: Promise<void>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(resolve, this.waitMs, false)
    })
    try {
      return await Promise.race([ready.then(() => true), timeout])
    } finally {
      clearTimeout(timer)
    }
  }
}

export interface PromptCachePrefix {
  key: string
  /** Estimated tokens of the cached prefix */
  tokens: number
}

/**
 * Provider tokens of the cached prefix: the instructions, scaled like the estimate, plus the request overhead (the
 * output schema and the format prompt the API adds; both render before the marker and are cached with it)
 */
export function cachedPrefixTokens(instructionTokens: number, info: { inputTokenFactor?: number; requestOverheadTokens?: number }): number {
  return Math.ceil(instructionTokens * (info.inputTokenFactor ?? 1)) + (info.requestOverheadTokens ?? 0)
}
