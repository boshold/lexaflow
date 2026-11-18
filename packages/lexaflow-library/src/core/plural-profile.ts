import type { PluralForm } from '../types/entry.js'

const CLDR_ORDER: PluralForm[] = ['zero', 'one', 'two', 'few', 'many', 'other']

// Category order differs between V8 versions
export function requiredPluralForms(locale: string): PluralForm[] {
  const categories = new Set(new Intl.PluralRules(locale).resolvedOptions().pluralCategories)
  return CLDR_ORDER.filter(form => categories.has(form))
}

// 0 to 200 covers every category of ordinary counts; `many` for round millions (es, fr, it, pt) is left out
const INTEGER_PROBES = Array.from({ length: 201 }, (_, index) => index)

/**
 * Plural categories that counts from 0 to 200 reach, in CLDR order. `pluralCategories` also
 * lists decimal-only categories (cs and sk `many`, pl and ru `other`), which a count never selects.
 */
export function integerPluralForms(locale: string): PluralForm[] {
  const rules = new Intl.PluralRules(locale)
  const reached = new Set(INTEGER_PROBES.map(count => rules.select(count)))
  return CLDR_ORDER.filter(form => reached.has(form))
}

// Decimals with one fraction digit up to 10.9 reach every decimal-only category
const DECIMAL_PROBES = Array.from({ length: 110 }, (_, index) => index / 10 + 0.1).map(value => Math.round(value * 10) / 10)

export type PluralDecimals = 'last' | 'cldr'

/**
 * Pipe plural forms of a locale, in CLDR order. With `decimals: 'cldr'`, categories that only decimals select
 * (cs and sk `many`, pl and ru `other`) get their own form; with `'last'` they share the last form.
 */
export function pipePluralForms(locale: string, decimals: PluralDecimals = 'last'): PluralForm[] {
  if (decimals === 'last') return integerPluralForms(locale)
  const rules = new Intl.PluralRules(locale)
  const reached = new Set([...INTEGER_PROBES, ...DECIMAL_PROBES].map(count => rules.select(count)))
  return CLDR_ORDER.filter(form => reached.has(form))
}

export type PluralRule = (choice: number, choicesLength: number) => number
export type PipePluralMode = 'source' | 'cldr'

export interface PipePluralOptions {
  mode: PipePluralMode
  sourceLocale: string
  targetLocale: string
  overrides?: Readonly<Record<string, readonly PluralForm[]>>
  decimals?: PluralDecimals
}

export interface PluralProfileInput {
  sourceForms: number
  sourceCategories?: readonly PluralForm[]
  countMessage?: boolean
}

export interface ResolvedPluralProfile {
  mode: PipePluralMode
  locale: string
  decimals: PluralDecimals
  forms: number
  categories?: readonly PluralForm[]
  leadingZero: boolean
  sourceFormIndices?: readonly number[]
}

export interface PluralRuleOptions {
  mode?: PipePluralMode
  decimals?: PluralDecimals
}

// CLDR 49 languages whose `one` selects only the integer 1 (`i = 1 and v = 0` or `n = 1`).
const SINGLETON_ONE_LANGUAGES = new Set(['bg', 'ca', 'cs', 'de', 'el', 'en', 'es', 'fi', 'hu', 'it', 'nb', 'nl', 'pl', 'ro', 'sk', 'sv', 'tr'])
// CLDR 49 category of non-integer counts for the languages above and ar.
const FRACTION_CATEGORIES: Readonly<Record<string, PluralForm>> = { cs: 'many', sk: 'many', ro: 'few' }

// CLDR 49 singleton magnitudes; Intl can round nearby fractions into these categories.
function singletonCategoryMagnitude(locale: string, category: PluralForm): number | undefined {
  const language = locale.split('-')[0]?.toLowerCase()
  if (language === 'ar') {
    if (category === 'zero') return 0
    if (category === 'one') return 1
    if (category === 'two') return 2
  }
  if (category === 'one' && language !== undefined && SINGLETON_ONE_LANGUAGES.has(language)) return 1
  return undefined
}

function preciseCardinalCategory(locale: string, category: PluralForm, magnitude: number): PluralForm {
  if (Number.isInteger(magnitude)) return category
  const language = locale.split('-')[0]?.toLowerCase()
  if (language === undefined || language !== 'ar' && !SINGLETON_ONE_LANGUAGES.has(language)) return category
  return FRACTION_CATEGORIES[language] ?? 'other'
}

class UnsupportedPluralLayoutError extends RangeError {
  override readonly name = 'UnsupportedPluralLayoutError'
}

function validateCategories(forms: readonly PluralForm[]): PluralForm[] {
  if (forms.length === 0 || new Set(forms).size !== forms.length || forms.some(form => !CLDR_ORDER.includes(form))) {
    throw new RangeError('Plural categories must be nonempty, valid and unique')
  }
  return [...forms]
}

export function pipePluralFormsFor(locale: string, options: Pick<PipePluralOptions, 'overrides' | 'decimals'>): PluralForm[] {
  const forms = validateCategories(options.overrides?.[locale] ?? pipePluralForms(locale, options.decimals))
  return forms.includes('zero') ? ['zero', ...forms.filter(form => form !== 'zero')] : forms
}

export function resolvePluralProfile(input: PluralProfileInput, options: PipePluralOptions): ResolvedPluralProfile {
  if (!Number.isInteger(input.sourceForms) || input.sourceForms < 1) throw new RangeError('Source plural form count must be a positive integer')
  const named = input.sourceCategories === undefined ? undefined : validateCategories(input.sourceCategories)
  if (named && named.length !== input.sourceForms) throw new RangeError('Source plural categories must match the form count')
  let categories: PluralForm[] | undefined
  let sourceFormIndices: number[] | undefined
  const withZero = (forms: readonly PluralForm[]): PluralForm[] => ['zero', ...forms.filter(form => form !== 'zero')]
  if (options.mode === 'source' && (named || input.sourceForms > 1)) {
    if (named) {
      if (named.some(form => form !== 'zero' && form !== 'one' && form !== 'other')) {
        throw new RangeError('Source-count mode supports zero/one/other categories only; use CLDR mode for named two/few/many categories')
      }
      categories = named.includes('zero') ? ['zero', 'one', 'other'] : named.length === 1 ? named : ['one', 'other']
    } else {
      if (input.sourceForms > 3) throw new RangeError('Source-mode pipe messages support one, two or three forms; use structured categories or CLDR mode with a matching pluralForms override')
      categories = input.sourceForms === 3 ? ['zero', 'one', 'other'] : ['one', 'other']
      sourceFormIndices = categories.map((_, index) => index)
    }
  } else if (options.mode === 'cldr' && (named || input.sourceForms > 1 || input.countMessage)) {
    const target = pipePluralFormsFor(options.targetLocale, options)
    if (named) categories = named.includes('zero') ? withZero(target) : target
    else if (input.sourceForms === 1) {
      if (target.length > 1) {
        categories = target
        sourceFormIndices = target.map(() => 0)
      }
    } else {
      const source = pipePluralFormsFor(options.sourceLocale, options)
      let sourceCategories: PluralForm[]
      if (input.sourceForms === source.length) sourceCategories = source
      else if (!source.includes('zero') && input.sourceForms === source.length + 1) sourceCategories = withZero(source)
      else throw new UnsupportedPluralLayoutError('Opaque plural layout has no category mapping; use source mode or a matching pluralForms override')
      categories = sourceCategories.includes('zero') ? withZero(target) : target
      sourceFormIndices = categories.map(form => {
        const index = sourceCategories.indexOf(form)
        const other = sourceCategories.indexOf('other')
        return index !== -1 ? index : other !== -1 ? other : input.sourceForms - 1
      })
    }
  }
  return {
    mode: options.mode,
    locale: options.targetLocale,
    decimals: options.decimals ?? 'last',
    forms: categories?.length ?? input.sourceForms,
    ...(categories ? { categories } : {}),
    leadingZero: categories?.[0] === 'zero',
    ...(sourceFormIndices ? { sourceFormIndices } : {}),
  }
}

export function pluralRuleForProfile(profile: ResolvedPluralProfile): PluralRule {
  const rules = profile.mode === 'cldr' && profile.categories ? new Intl.PluralRules(profile.locale) : undefined
  return (choice, choicesLength) => {
    if (!Number.isInteger(choicesLength) || choicesLength < 1) throw new RangeError('Available plural form count must be a positive integer')
    if (profile.mode === 'source' && choicesLength > 3) throw new RangeError('Source-mode runtime messages support at most three forms; use CLDR mode')
    if (choicesLength === 1) return 0
    const count = Math.abs(choice)
    if (!Number.isFinite(count)) return choicesLength - 1
    if (!rules || !profile.categories) {
      if (!Number.isInteger(count)) return choicesLength - 1
      const index = choicesLength === 2 ? count === 1 ? 0 : 1 : Math.min(count, 2)
      return Math.min(index, choicesLength - 1)
    }
    const extraZero = !profile.categories.includes('zero') && choicesLength === profile.categories.length + 1
    if ((extraZero || profile.leadingZero) && count === 0) return 0
    const categoryIndex = profile.categories.indexOf(preciseCardinalCategory(profile.locale, rules.select(count), count))
    if (categoryIndex === -1) return choicesLength - 1
    return Math.min(categoryIndex + (extraZero ? 1 : 0), choicesLength - 1)
  }
}

/** Proves a runtime slot from category routing, never sampled count values. */
export function singletonMagnitudeForProfile(profile: ResolvedPluralProfile, index: number, choicesLength: number): number | undefined {
  const categories = profile.categories
  if (profile.mode !== 'cldr' || !categories || !Number.isInteger(choicesLength) || choicesLength < 2) return undefined
  if (!Number.isInteger(index) || index < 0 || index >= choicesLength - 1) return undefined
  if (profile.forms !== categories.length || new Set(categories).size !== categories.length || categories.length === 0) return undefined
  if (categories.some(category => !CLDR_ORDER.includes(category)) || profile.leadingZero !== (categories[0] === 'zero')) return undefined
  const extraZero = !categories.includes('zero') && choicesLength === categories.length + 1
  if (choicesLength !== categories.length && !extraZero) return undefined
  const offset = extraZero ? 1 : 0
  let magnitude = index === 0 && (extraZero || profile.leadingZero) ? 0 : undefined
  let rules: Intl.PluralRules
  try {
    rules = new Intl.PluralRules(profile.locale)
  } catch (error) {
    if (error instanceof RangeError) return undefined
    throw error
  }
  const nativeCategories = rules.resolvedOptions().pluralCategories
  for (const category of nativeCategories) {
    const categoryIndex = categories.indexOf(category)
    const destination = categoryIndex === -1 ? choicesLength - 1 : categoryIndex + offset
    if (destination !== index) continue
    const singleton = singletonCategoryMagnitude(profile.locale, category)
    if (singleton === undefined || magnitude !== undefined && magnitude !== singleton) return undefined
    magnitude = singleton
  }
  if (magnitude === undefined || pluralRuleForProfile(profile)(magnitude, choicesLength) !== index) return undefined
  return magnitude
}

/** Defaults to CLDR decimal forms; pass the output decimal policy explicitly when it differs. */
export function pluralRulesFor(
  locales: readonly string[],
  overrides?: Readonly<Record<string, readonly PluralForm[]>>,
  options: PluralRuleOptions = {},
): Record<string, PluralRule> {
  return Object.fromEntries(locales.map((locale) => {
    const decimals = options.decimals ?? 'cldr'
    const categories = options.mode === 'source' ? undefined : pipePluralFormsFor(locale, { overrides, decimals })
    const profile = resolvePluralProfile({ sourceForms: categories?.length ?? 1, ...(categories ? { sourceCategories: categories } : {}) }, {
      mode: options.mode ?? 'cldr', sourceLocale: locale, targetLocale: locale, overrides, decimals,
    })
    return [locale, pluralRuleForProfile(profile)]
  }))
}

export function pipePluralTarget(sourceForms: number, options: PipePluralOptions, countMessage = false): { forms: number; categories?: PluralForm[] } {
  // The active entry-based emitter retains original source and unsupported opaque layouts.
  if (options.mode === 'source') return { forms: sourceForms }
  try {
    const profile = resolvePluralProfile({ sourceForms, countMessage }, options)
    return { forms: profile.forms, ...(profile.categories ? { categories: [...profile.categories] } : {}) }
  } catch (error) {
    if (error instanceof UnsupportedPluralLayoutError) return { forms: sourceForms }
    throw error
  }
}
