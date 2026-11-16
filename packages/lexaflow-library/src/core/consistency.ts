import { isExactEcho } from './echo.js'

export const DEFAULT_MIN_OCCURRENCES = 3

interface Variant {
  count: number
  /** First value seen with this translation, as written */
  display: string
  /** Its text without placeholders */
  plain: string
}

export interface ConsistencyValue {
  id: string
  /** Source text without placeholders */
  source: string
  context?: string
  pluralForm?: string
  contextVariant?: string
  /** Output as written and without placeholders; undefined without output */
  target?: { raw: string; plain: string }
}

/** A translation of the same source in other values of the locale */
export interface OtherTranslation {
  translation: string
  count: number
}

/** Lower case, single spaces, without trailing punctuation */
export function normalizeTranslation(plain: string): string {
  return plain.toLowerCase().replace(/\s+/g, ' ').trim().replace(/[\s\p{P}]+$/u, '')
}

function groupKey(value: Omit<ConsistencyValue, 'id' | 'target'>): string {
  return [value.source.trim(), value.context ?? '', value.pluralForm ?? '', value.contextVariant ?? ''].join('\u0000')
}

/**
 * Translations of one locale grouped by source text, context, plural form and variant, for the
 * `inconsistent` check and the same-locale evidence of `unchanged`. Queries leave the value's own
 * output out, so a fresh translation is compared with the other values only.
 */
export class ConsistencyIndex {
  private readonly groups = new Map<string, Map<string, Variant>>()
  private readonly byId = new Map<string, { group: string; norm?: string }>()

  private constructor(private readonly minOccurrences: number) {}

  static build(values: Iterable<ConsistencyValue>, minOccurrences = DEFAULT_MIN_OCCURRENCES): ConsistencyIndex {
    const index = new ConsistencyIndex(minOccurrences)
    for (const value of values) {
      if (value.source.trim().length === 0) continue
      const group = groupKey(value)
      const norm = value.target && normalizeTranslation(value.target.plain)
      index.byId.set(value.id, { group, ...(norm && { norm }) })
      if (!value.target || !norm) continue
      const variants = index.groups.get(group) ?? new Map<string, Variant>()
      const variant = variants.get(norm)
      if (variant) variant.count++
      else variants.set(norm, { count: 1, display: value.target.raw, plain: value.target.plain })
      index.groups.set(group, variants)
    }
    return index
  }

  /** Variants of the value's group with their counts, without the value's own output. */
  private others(id: string): Array<{ norm: string } & Variant> {
    const own = this.byId.get(id)
    const variants = own && this.groups.get(own.group)
    if (!variants) return []
    return [...variants].flatMap(([norm, variant]) => {
      const count = variant.count - (norm === own.norm ? 1 : 0)
      return count > 0 ? [{ ...variant, norm, count }] : []
    })
  }

  /**
   * The majority translation of the value's source when `targetPlain` is a minority variant: the most
   * frequent other translation occurs at least `minOccurrences` times and at least twice as often as
   * this variant (counting the value itself).
   */
  inconsistent(id: string, targetPlain: string): OtherTranslation | undefined {
    const norm = normalizeTranslation(targetPlain)
    if (norm.length === 0) return undefined
    const others = this.others(id).sort((a, b) => b.count - a.count)
    const [top, second] = others
    if (top === undefined || top.norm === norm || top.count < this.minOccurrences) return undefined
    if (second !== undefined && second.count === top.count) return undefined
    const variant = (others.find(other => other.norm === norm)?.count ?? 0) + 1
    if (top.count < 2 * variant) return undefined
    return { translation: top.display, count: top.count }
  }

  /** The most frequent other translation of the value's source that is not an echo of it, from two values on. */
  translatedElsewhere(id: string, sourcePlain: string): OtherTranslation | undefined {
    const best = this.others(id)
      .filter(other => other.count >= 2 && !isExactEcho(sourcePlain, other.plain))
      .sort((a, b) => b.count - a.count)[0]
    return best && { translation: best.display, count: best.count }
  }
}
