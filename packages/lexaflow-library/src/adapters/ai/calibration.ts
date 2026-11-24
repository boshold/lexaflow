import { readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { UsageRequestKind } from '../../types/adapter.js'
import { createLogger } from '../../utils/logger.js'

const logger = createLogger('ai')

/** Planned against measured tokens per provider, model, target language and request kind; no keys, no texts */
export const CALIBRATION_FILE = '.lexaflow-calibration.json'
/** Items a key needs before its correction applies */
export const CALIBRATION_MIN_ITEMS = 200
/** Runs older than this many items fade out */
const MEMORY_ITEMS = 5000
const INPUT_BOUNDS = [0.7, 1.5] as const
const OUTPUT_BOUNDS = [0.5, 2.5] as const
/** Output weight of the cost ratio behind the spread (output costs about five times input) */
const OUTPUT_COST_WEIGHT = 5
export const UNCALIBRATED_RANGE = { low: 0.8, high: 1.3 } as const
/** Narrowest calibrated range: runs never agree well enough to promise more */
const MIN_SPREAD = { low: 0.05, high: 0.1 } as const
/** Cap on the measured spread: one outlier run must not empty the low end or multiply the high end */
const MAX_SPREAD = 0.5

export function calibrationPath(lockFile: string): string {
  return join(dirname(lockFile), CALIBRATION_FILE)
}

export interface CalibrationKey {
  provider: string
  model: string
  locale: string
  kind: UsageRequestKind
}

export interface CalibrationSample extends CalibrationKey {
  items: number
  plannedInputTokens: number
  plannedOutputTokens: number
  measuredInputTokens: number
  measuredOutputTokens: number
}

export interface Correction {
  input: number
  output: number
  /** Relative spread of the cost ratio between runs */
  spread: number
  items: number
}

const SampleCountsSchema = z.object({
  items: z.number().int().positive(),
  plannedInputTokens: z.number().positive(),
  plannedOutputTokens: z.number().positive(),
  measuredInputTokens: z.number().nonnegative(),
  measuredOutputTokens: z.number().nonnegative(),
})

const MeanSchema = z.object({ weight: z.number().nonnegative(), mean: z.number().nonnegative(), s: z.number().nonnegative() })
const EntrySchema = z.object({
  items: z.number().nonnegative(),
  runs: z.number().int().nonnegative(),
  updatedAt: z.string(),
  input: MeanSchema,
  output: MeanSchema,
  cost: MeanSchema,
})
const FileSchema = z.object({ version: z.literal(1), entries: z.record(z.string(), EntrySchema) })
type Entry = z.infer<typeof EntrySchema>
type Mean = z.infer<typeof MeanSchema>
type CalibrationData = z.infer<typeof FileSchema>

const EMPTY_MEAN: Mean = { weight: 0, mean: 0, s: 0 }

/** Item-weighted mean and variance (West), with older runs scaled down past MEMORY_ITEMS */
function addTo(mean: Mean, value: number, weight: number): Mean {
  const scale = mean.weight > MEMORY_ITEMS ? MEMORY_ITEMS / mean.weight : 1
  const old = { weight: mean.weight * scale, s: mean.s * scale }
  const total = old.weight + weight
  const delta = value - mean.mean
  const next = mean.mean + delta * weight / total
  return { weight: total, mean: next, s: Math.max(0, old.s + weight * delta * (value - next)) }
}

const clamp = (value: number, [min, max]: readonly [number, number]) => Math.min(max, Math.max(min, value))

function correctionOf(entry: Entry | undefined): Correction | undefined {
  if (entry === undefined || entry.items < CALIBRATION_MIN_ITEMS) return undefined
  const cost = entry.cost
  const spread = cost.weight > 0 && cost.mean > 0 ? Math.sqrt(cost.s / cost.weight) / cost.mean : 0
  return { input: clamp(entry.input.mean, INPUT_BOUNDS), output: clamp(entry.output.mean, OUTPUT_BOUNDS), spread, items: entry.items }
}

/** Range factors around the (corrected) mid estimate */
export function rangeFactors(correction: Correction | undefined): { low: number; high: number } {
  if (correction === undefined) return UNCALIBRATED_RANGE
  const spread = Math.min(correction.spread, MAX_SPREAD)
  return { low: 1 - Math.max(spread, MIN_SPREAD.low), high: 1 + Math.max(spread * 2, MIN_SPREAD.high) }
}

export interface CalibrationView {
  correction(key: CalibrationKey): Correction | undefined
}

const RELATED_KIND: Partial<Record<UsageRequestKind, UsageRequestKind>> = { 'retry': 'translation', 'flagged-review': 'review' }

const exactKey = (key: CalibrationKey) => `${key.provider}/${key.model}/${key.locale}/${key.kind}`
const modelKey = (key: CalibrationKey) => `${key.provider}/${key.model}/*/${key.kind}`

export class CalibrationStore {
  private data: Promise<CalibrationData> | undefined
  private writing: Promise<void> = Promise.resolve()

  constructor(readonly file: string, private readonly now: () => number = Date.now) {}

  async load(): Promise<CalibrationView> {
    const data = await (this.data ??= this.read())
    const lookup = (key: CalibrationKey) => correctionOf(data.entries[exactKey(key)]) ?? correctionOf(data.entries[modelKey(key)])
    // A retry is a translation request and a flagged review a review: without their own entries they share those
    return { correction: (key) => {
      const related = RELATED_KIND[key.kind]
      return lookup(key) ?? (related === undefined ? undefined : lookup({ ...key, kind: related }))
    } }
  }

  /** Each sample is one call's requests of one key */
  async record(samples: readonly CalibrationSample[]): Promise<void> {
    const usable = samples.filter(sample => SampleCountsSchema.safeParse(sample).success)
    if (usable.length === 0) return
    const data = await (this.data ??= this.read())
    const updatedAt = new Date(this.now()).toISOString()
    for (const sample of usable) {
      const input = sample.measuredInputTokens / sample.plannedInputTokens
      const output = sample.measuredOutputTokens / sample.plannedOutputTokens
      const cost = (sample.measuredInputTokens + OUTPUT_COST_WEIGHT * sample.measuredOutputTokens)
        / (sample.plannedInputTokens + OUTPUT_COST_WEIGHT * sample.plannedOutputTokens)
      for (const key of [exactKey(sample), modelKey(sample)]) {
        const entry = data.entries[key]
        data.entries[key] = {
          items: (entry?.items ?? 0) + sample.items,
          runs: (entry?.runs ?? 0) + 1,
          updatedAt,
          input: addTo(entry?.input ?? EMPTY_MEAN, input, sample.items),
          output: addTo(entry?.output ?? EMPTY_MEAN, output, sample.items),
          cost: addTo(entry?.cost ?? EMPTY_MEAN, cost, sample.items),
        }
      }
    }
    const json = `${JSON.stringify(data, null, 2)}\n`
    this.writing = this.writing.then(async () => {
      const temporary = `${this.file}.${process.pid}.tmp`
      try {
        await writeFile(temporary, json)
        await rename(temporary, this.file)
      } catch (error) {
        logger.warn(`Could not write ${this.file}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
    await this.writing
  }

  private async read(): Promise<CalibrationData> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch {
      return { version: 1, entries: {} }
    }
    try {
      const parsed = FileSchema.safeParse(JSON.parse(raw))
      if (parsed.success) return parsed.data
    } catch {}
    logger.warn(`Ignoring ${this.file}: not a valid ${CALIBRATION_FILE}; estimates use the default model until the next run rewrites it`)
    return { version: 1, entries: {} }
  }
}
