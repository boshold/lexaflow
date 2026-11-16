import type { AdapterCapabilities } from '../types/adapter.js'
import type { LexaflowConfig } from '../types/config.js'
import type { OutputInterpolationConfig } from '../types/emitter.js'
import type { PluralForm, TranslationEntry } from '../types/entry.js'
import type { TranslationLock } from '../lock/manager.js'
import { hash } from '../lock/hasher.js'
import { entryId } from '../utils/composite-key.js'
import { countPipePluralForms, parseTokens, tokenize } from './tokenizer.js'

const CLDR_ORDER: PluralForm[] = ['zero', 'one', 'two', 'few', 'many', 'other']

// Category order differs between V8 versions
export function requiredPluralForms(locale: string): PluralForm[] {
  const categories = new Set(new Intl.PluralRules(locale).resolvedOptions().pluralCategories)
  return CLDR_ORDER.filter(form => categories.has(form))
}

/** Whether missing CLDR plural forms are generated per locale. Shared by `translate` and `adopt`. */
export function shouldExpandPlurals(
  config: Pick<LexaflowConfig, 'translation' | 'outputFormat'>,
  capabilities: AdapterCapabilities | undefined,
): boolean {
  const fillPluralForms = config.translation.fillPluralForms ?? config.outputFormat === 'i18next'
  return fillPluralForms && capabilities?.pluralGeneration === true
}

/** Entries expected in the output of `locale`, with generated plural forms when `expand` is set. */
export function entriesForLocale(
  entries: TranslationEntry[],
  locale: string,
  expand: boolean,
): TranslationEntry[] {
  return expand ? expectedForms(entries, locale) : entries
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

/** vue-i18n plural rule: `(choice, choicesLength) => index of the pipe form`. */
export type PluralRule = (choice: number, choicesLength: number) => number

/**
 * vue-i18n `pluralRules` for `output.pipePlurals: 'cldr'` with `output.pluralDecimals: 'cldr'`: the index of
 * the form of the CLDR category of `choice`, for integers and decimals. A message with one form more than the
 * locale has categories starts with a zero form, used for 0.
 */
export function pluralRulesFor(
  locales: readonly string[],
  overrides?: Readonly<Record<string, PluralForm[]>>,
): Record<string, PluralRule> {
  return Object.fromEntries(locales.map((locale) => {
    const rules = new Intl.PluralRules(locale)
    const forms = overrides?.[locale] ?? pipePluralForms(locale, 'cldr')
    const withoutZero: PluralForm[] = forms.filter(form => form !== 'zero')
    const rule: PluralRule = (choice, choicesLength) => {
      const count = Math.abs(choice)
      const category = rules.select(count)
      if (choicesLength === forms.length + 1) {
        if (count === 0) return 0
        return withoutZero.indexOf(category) + 1
      }
      const index = forms.indexOf(category)
      return Math.min(index === -1 ? forms.length - 1 : index, choicesLength - 1)
    }
    return [locale, rule]
  }))
}

export type PipePluralMode = 'source' | 'cldr'

export interface PipePluralOptions {
  mode: PipePluralMode
  sourceLocale: string
  targetLocale: string
  /** Per-locale form lists that replace the derived categories */
  overrides?: Record<string, PluralForm[]>
  /** Own forms for decimal-only categories (`output.pluralDecimals`) */
  decimals?: PluralDecimals
}

/** Pipe plural forms of `locale`: the `output.pluralForms` override, else the derived categories. */
export function pipePluralFormsFor(locale: string, options: Pick<PipePluralOptions, 'overrides' | 'decimals'>): PluralForm[] {
  return options.overrides?.[locale] ?? pipePluralForms(locale, options.decimals)
}

/**
 * Expected pipe plural forms of a translation. `'source'` keeps the source count
 * (vue-i18n default rules). `'cldr'` maps a source with the source locale's forms to the
 * target locale's forms, and a source with one more form (a leading zero form) to `zero`
 * plus the target forms. A count message with one source form gets the target locale's forms.
 * Other sources keep their count.
 */
export function pipePluralTarget(
  sourceForms: number,
  options: PipePluralOptions,
  /** Count message with a one-form source: gets the target locale's forms */
  countMessage = false,
): { forms: number; categories?: PluralForm[] } {
  if (options.mode === 'source') return { forms: sourceForms }
  const formsOf = (locale: string) => pipePluralFormsFor(locale, options)
  if (sourceForms === 1 && countMessage) {
    const targetCategories = formsOf(options.targetLocale)
    return targetCategories.length > 1 ? { forms: targetCategories.length, categories: targetCategories } : { forms: 1 }
  }
  if (sourceForms < 2) return { forms: sourceForms }
  const sourceCategories = formsOf(options.sourceLocale)
  const targetCategories = formsOf(options.targetLocale)
  if (sourceForms === sourceCategories.length) {
    return { forms: targetCategories.length, categories: targetCategories }
  }
  if (sourceForms === sourceCategories.length + 1) {
    const categories: PluralForm[] = ['zero', ...targetCategories.filter(form => form !== 'zero')]
    return { forms: categories.length, categories }
  }
  return { forms: sourceForms }
}

export function expectedForms(
  entries: TranslationEntry[],
  locale: string,
): TranslationEntry[] {
  const expected = [...entries]
  const existingIds = new Set(entries.map(entryId))
  const groups = new Map<string, TranslationEntry[]>()

  for (const entry of entries) {
    if (!entry.pluralForm) continue
    const groupId = `${entry.namespace}::${entry.key}::${entry.contextVariant ?? ''}`
    const group = groups.get(groupId) ?? []
    group.push(entry)
    groups.set(groupId, group)
  }

  const required = requiredPluralForms(locale)
  for (const group of groups.values()) {
    const other = group.find(entry => entry.pluralForm === 'other')
    if (!other) continue

    for (const pluralForm of required) {
      const generated: TranslationEntry = {
        ...other,
        pluralForm,
        generated: true,
      }
      const id = entryId(generated)
      if (existingIds.has(id)) continue
      existingIds.add(id)
      expected.push(generated)
    }
  }

  return expected
}

export const DEFAULT_COUNT_VARIABLES: readonly string[] = ['count', 'n']

export interface CountMessageInput {
  sourceForms: number
  placeholderNames: readonly string[]
  countVariables: readonly string[]
  lockCount: boolean
  /** Form counts of the existing output values of this entry, per target locale */
  existingForms: ReadonlyMap<string, number>
  formsOf: (locale: string) => number
}

/**
 * A message whose translation needs the plural forms of its target locale: the source has pipe forms,
 * a count placeholder, an existing translation with exactly its locale's plural forms, or a lock entry
 * that remembers one of these.
 */
export function isCountMessage(input: CountMessageInput): boolean {
  if (input.sourceForms >= 2) return true
  if (input.sourceForms === 1 && input.placeholderNames.some(name => input.countVariables.includes(name))) return true
  for (const [locale, forms] of input.existingForms) {
    if (forms >= 2 && forms === input.formsOf(locale)) return true
  }
  return input.lockCount
}

export interface CountMessageScope {
  config: Pick<LexaflowConfig, 'targetLocales' | 'interpolation' | 'output'>
  output: OutputInterpolationConfig
  lock: TranslationLock
  /** Existing output values of a target locale by entry id */
  outputs: (locale: string) => ReadonlyMap<string, string>
}

/** Whether count messages are detected: vue-i18n pipe plurals with `output.pipePlurals: 'cldr'`. */
export function countMessagesEnabled(config: Pick<LexaflowConfig, 'output'>, output: OutputInterpolationConfig): boolean {
  return output.pipePlurals === true && config.output.pipePlurals === 'cldr'
}

/** Number of pipe forms of an output value. */
export function outputPipeForms(value: string, output: OutputInterpolationConfig): number {
  return countPipePluralForms(tokenize(value, output, { protectVueI18nSyntax: output.protectVueI18nSyntax }).tokenized)
}

/**
 * Ids of count messages whose source has one form. Every configured target locale counts for
 * the existing-translation signal, also when a run is limited to some locales.
 */
export function oneFormCountMessages(entries: readonly TranslationEntry[], scope: CountMessageScope): Set<string> {
  const ids = new Set<string>()
  const { config, output } = scope
  if (!countMessagesEnabled(config, output)) return ids
  const countVariables = config.output.countVariables ?? DEFAULT_COUNT_VARIABLES
  const options = { overrides: config.output.pluralForms, decimals: config.output.pluralDecimals }
  const formsCache = new Map<string, number>()
  const formsOf = (locale: string): number => {
    const cached = formsCache.get(locale)
    if (cached !== undefined) return cached
    const forms = pipePluralFormsFor(locale, options).length
    formsCache.set(locale, forms)
    return forms
  }
  for (const entry of entries) {
    if (entry.pluralForm !== undefined || entry.isRaw) continue
    const tokenized = tokenize(entry.value, config.interpolation, { protectVueI18nSyntax: output.protectVueI18nSyntax }).tokenized
    const sourceForms = countPipePluralForms(tokenized)
    if (sourceForms !== 1) continue
    const id = entryId(entry)
    const lockEntry = scope.lock.entries[id]
    const lockCount = lockEntry !== undefined && lockEntry.sourceHash === hash(entry.value) && (lockEntry.count?.length ?? 0) > 0
    const placeholderNames = parseTokens(tokenized).map(token => token.name)
    const signals = { sourceForms, placeholderNames, countVariables, lockCount, formsOf }
    if (isCountMessage({ ...signals, existingForms: new Map() })) {
      ids.add(id)
      continue
    }
    const existingForms = new Map<string, number>()
    for (const locale of config.targetLocales) {
      const value = scope.outputs(locale).get(id)
      if (value !== undefined) existingForms.set(locale, outputPipeForms(value, output))
    }
    if (isCountMessage({ ...signals, existingForms })) ids.add(id)
  }
  return ids
}

/**
 * Count messages whose value in `locale` was written before the locale was marked in the lock `count`
 * and still has one form where the locale has more: they need their plural forms. Adopted values never do.
 */
export function countPendingEntries(
  entries: readonly TranslationEntry[],
  locale: string,
  scope: { countIds: ReadonlySet<string>; lock: TranslationLock; outputs: ReadonlyMap<string, string>; output: OutputInterpolationConfig; forms: number },
): TranslationEntry[] {
  if (scope.forms < 2 || scope.countIds.size === 0) return []
  return entries.filter((entry) => {
    const id = entryId(entry)
    if (!scope.countIds.has(id)) return false
    const lockEntry = scope.lock.entries[id]
    if (lockEntry === undefined || lockEntry.sourceHash !== hash(entry.value) || lockEntry.targets[locale] === undefined) return false
    if (lockEntry.adopted?.includes(locale) || lockEntry.count?.includes(locale)) return false
    const value = scope.outputs.get(id)
    return value !== undefined && outputPipeForms(value, scope.output) === 1
  })
}
