import type { AdapterCapabilities } from '../types/adapter.js'
import type { LexaflowConfig } from '../types/config.js'
import type { OutputInterpolationConfig } from '../types/emitter.js'
import type { PluralForm, TranslationEntry } from '../types/entry.js'
import type { TranslationLock } from '../lock/manager.js'
import { hash } from '../lock/hasher.js'
import { entryId } from '../utils/composite-key.js'
import { countPipePluralForms, parseTokens, tokenize } from './tokenizer.js'
import { pipePluralFormsFor, requiredPluralForms } from './plural-profile.js'
export { integerPluralForms, pipePluralForms, pipePluralFormsFor, pipePluralTarget, pluralRuleForProfile, pluralRulesFor, requiredPluralForms, resolvePluralProfile } from './plural-profile.js'
export type { PipePluralMode, PipePluralOptions, PluralDecimals, PluralProfileInput, PluralRule, PluralRuleOptions, ResolvedPluralProfile } from './plural-profile.js'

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
