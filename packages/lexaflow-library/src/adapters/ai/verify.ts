import { detectEcho } from '../../core/echo.js'
import { misDecoded, misDecodedFinding } from '../../core/encoding.js'
import { foreignScriptLetters } from '../../core/script.js'
import type { EchoOptions } from '../../core/echo.js'
import { collapseEqualPipeForms, countPipePluralForms, detectLinkedMessages, detokenize, parseTokens } from '../../core/tokenizer.js'
import type { InterpolationConfig } from '../../types/config.js'
import type { PluralForm } from '../../types/entry.js'
import type { ModelForms } from './response.js'

export type VerifyFailureCode =
  | 'tag_missing'
  | 'tag_extra'
  | 'tag_leftover'
  | 'linked_message'
  | 'empty'
  | 'max_length'
  | 'plural_forms'
  | 'literal'
  | 'echo'
  | 'encoding'
  | 'script'

export interface VerifyFailure {
  code: VerifyFailureCode
  reason: string
}

export type VerifyResult =
  | { ok: true; text: string }
  | { ok: false; failures: VerifyFailure[] }

interface VerifyItemInput {
  source: string
  translation: string
  /**
   * With `formCategories`: the forms the model returned by category; they replace `translation` and are joined in
   * the category order
   */
  forms?: ModelForms
  /** Categories the model returns as a `forms` list (CLDR pipe plurals with two or more forms) */
  formCategories?: PluralForm[]
  maxLength?: number
  pipePluralForms?: number
  /** Target plural category of each pipe form, for the failure message */
  pipePluralCategories?: string[]
  /** Count message with a one-form source: equal forms collapse to one */
  countMessage?: boolean
  /** With `countMessage`: one form is valid too (review of a collapsed value) */
  acceptOneForm?: boolean
  /** vue-i18n syntax is protected as tokens, so a literal `{'…'}` in plain text was invented */
  protectVueI18nSyntax?: boolean
  interpolation: InterpolationConfig
  /** Reject a translation that repeats the source */
  echo?: EchoOptions
  /** Reject mis-decoded characters and letters of a script the target locale does not use */
  textChecks?: TextChecks
}

export interface TextChecks {
  targetLocale: string
  encoding: boolean
  script: boolean
  /** `qa.script.allow` of the target locale */
  allow: readonly string[]
}

interface Token {
  id: string
  name: string
}

const MARKUP_PATTERN = /<[^>]*>|<\/?x[^>]*(?:>|$)/g

function difference<T>(expected: T[], actual: T[], key: (item: T) => string): T[] {
  const counts = new Map<string, number>()
  for (const item of actual) {
    const itemKey = key(item)
    counts.set(itemKey, (counts.get(itemKey) ?? 0) + 1)
  }

  return expected.filter((item) => {
    const itemKey = key(item)
    const count = counts.get(itemKey) ?? 0
    if (count === 0) return true
    counts.set(itemKey, count - 1)
    return false
  })
}

function sameMultiset<T>(left: T[], right: T[], key: (item: T) => string): boolean {
  return left.length === right.length && difference(left, right, key).length === 0
}

function formatToken(token: Token): string {
  return `<x id="${token.id}">${token.name}</x>`
}

function repairTokenNames(source: Token[], translation: string, translationTokens: Token[]): string {
  const namesById = new Map<string, string[]>()
  for (const token of source) {
    const names = namesById.get(token.id) ?? []
    names.push(token.name)
    namesById.set(token.id, names)
  }

  const positions = new Map<string, number>()
  let text = translation
  let searchFrom = 0
  for (const token of translationTokens) {
    const position = positions.get(token.id) ?? 0
    positions.set(token.id, position + 1)
    const current = formatToken(token)
    const index = text.indexOf(current, searchFrom)
    const repaired = `<x id="${token.id}">${namesById.get(token.id)![position]}</x>`
    text = `${text.slice(0, index)}${repaired}${text.slice(index + current.length)}`
    searchFrom = index + repaired.length
  }
  return text
}

/**
 * Set semantics for CLDR pipe plurals: every source placeholder (by name) at least once, repeats allowed,
 * no unknown placeholders. Token names are repaired from the source by id.
 */
function checkTokenSet(source: Token[], translation: Token[], text: string): { text: string; failures: VerifyFailure[] } {
  const nameById = new Map(source.map(token => [token.id, token.name]))
  // A new id with a known name (the model numbered an added form on) maps to the last source id of that name
  const idByName = new Map(source.map(token => [token.name, token.id]))
  const remapped = new Map<string, string>()
  for (const token of translation) {
    const sourceId = idByName.get(token.name)
    if (!nameById.has(token.id) && sourceId !== undefined) remapped.set(token.id, sourceId)
  }
  const failures: VerifyFailure[] = []
  const unknown = new Set<string>()
  for (const token of translation) {
    const formatted = formatToken(token)
    if (nameById.has(token.id) || remapped.has(token.id) || unknown.has(formatted)) continue
    unknown.add(formatted)
    failures.push({ code: 'tag_extra', reason: `placeholder ${formatted} extra` })
  }
  const used = new Set(translation.flatMap(token => nameById.get(remapped.get(token.id) ?? token.id) ?? []))
  const missing = new Set<string>()
  for (const token of source) {
    if (used.has(token.name) || missing.has(token.name)) continue
    missing.add(token.name)
    failures.push({ code: 'tag_missing', reason: `placeholder ${formatToken(token)} missing` })
  }
  const repaired = text.replace(/<x id="(\d+)">[^<]*<\/x>/g, (match, id: string) => {
    const sourceId = remapped.get(id) ?? id
    const name = nameById.get(sourceId)
    return name === undefined ? match : `<x id="${sourceId}">${name}</x>`
  })
  return { text: repaired, failures }
}

function leftoverMarkup(value: string): string[] {
  const withoutTokens = parseTokens(value).reduce(
    (text, token) => text.replace(formatToken(token), ''),
    value,
  )
  return Array.from(withoutTokens.matchAll(MARKUP_PATTERN), match => match[0])
}

const VUE_LITERAL_PATTERN = /\{'(?:[^'\\]|\\.)*'\}/g

/** vue-i18n literals outside `<x>` tokens. */
function plainLiterals(value: string): string[] {
  const plain = value.replace(/<x id="\d+">[^<]*<\/x>/g, '')
  return Array.from(plain.matchAll(VUE_LITERAL_PATTERN), match => match[0])
}

/** Text without placeholder tokens, linked messages and markup. */
function plainText(value: string): string {
  const withoutLinks = detectLinkedMessages(value).reduce((text, link) => text.replace(link.raw, ' '), value)
  return withoutLinks
    .replace(/<x id="\d+">[^<]*<\/x>/g, ' ')
    .replace(MARKUP_PATTERN, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/** Joins `forms` in the order of `categories`; one form `other` stands for every count when `oneFormValid`. */
export function joinForms(forms: ModelForms, categories: readonly PluralForm[], oneFormValid: boolean): { text: string } | { failure: VerifyFailure } {
  const expected = categories.join(' | ')
  const fail = (problem: string): { failure: VerifyFailure } => ({
    failure: { code: 'plural_forms', reason: `plural forms: ${problem}; return one forms entry for each category (${expected})${oneFormValid ? ', or one entry other for every count' : ''}` },
  })
  if (forms.length === 0) return fail('no forms list')
  const byCategory = new Map<string, string>()
  for (const form of forms) {
    if (byCategory.has(form.category)) return fail(`category ${form.category} twice`)
    byCategory.set(form.category, form.text)
  }
  const unknown = forms.filter(form => !categories.includes(form.category)).map(form => form.category)
  if (unknown.length > 0) return fail(`category ${unknown.join(', ')} is not a category of the target language`)
  const one = oneFormValid && forms.length === 1 && forms[0]?.category === 'other'
  const missing = categories.filter(category => !byCategory.has(category))
  if (missing.length > 0 && !one) return fail(`category ${missing.join(', ')} missing`)
  const texts = one ? [byCategory.get('other') ?? ''] : categories.map(category => byCategory.get(category) ?? '')
  if (texts.some(text => text.trim().length === 0)) return fail('a form is empty')
  if (texts.some(text => countPipePluralForms(text) > 1)) return fail('a form contains "|"; give each form its own entry')
  return { text: texts.join(' | ') }
}

export function verifyItem(input: VerifyItemInput): VerifyResult {
  const oneFormValid = input.countMessage === true && input.acceptOneForm === true
  if (input.formCategories !== undefined) {
    const joined = joinForms(input.forms ?? [], input.formCategories, oneFormValid)
    if ('failure' in joined) return { ok: false, failures: [joined.failure] }
    return verifyText({ ...input, translation: joined.text }, oneFormValid)
  }
  return verifyText(input, oneFormValid)
}

function verifyText(input: VerifyItemInput, oneFormValid: boolean): VerifyResult {
  const sourceTokens = parseTokens(input.source)
  const translationTokens = parseTokens(input.translation)
  const sourceIds = sourceTokens.map(token => token.id)
  const translationIds = translationTokens.map(token => token.id)
  const idsMatch = sameMultiset(sourceIds, translationIds, id => id)
  let text = input.translation
  const failures: VerifyFailure[] = []

  if (input.pipePluralCategories !== undefined) {
    // CLDR forms the source does not have repeat the placeholders of the source forms
    const checked = checkTokenSet(sourceTokens, translationTokens, text)
    text = checked.text
    failures.push(...checked.failures)
  }
  else if (idsMatch) {
    if (!sameMultiset(sourceTokens, translationTokens, formatToken)) {
      text = repairTokenNames(sourceTokens, text, translationTokens)
    }
  }
  else {
    for (const token of difference(sourceTokens, translationTokens, formatToken)) {
      failures.push({ code: 'tag_missing', reason: `placeholder ${formatToken(token)} missing` })
    }
    for (const token of difference(translationTokens, sourceTokens, formatToken)) {
      failures.push({ code: 'tag_extra', reason: `placeholder ${formatToken(token)} extra` })
    }
  }

  const sourceMarkup = leftoverMarkup(input.source)
  const translationMarkup = leftoverMarkup(text)
  for (const markup of difference(translationMarkup, sourceMarkup, value => value)) {
    failures.push({ code: 'tag_leftover', reason: `unexpected tag-like sequence ${markup}` })
  }

  const sourceLinks = detectLinkedMessages(input.source).map(message => message.raw)
  const translationLinks = detectLinkedMessages(text).map(message => message.raw)
  for (const link of difference(sourceLinks, translationLinks, value => value)) {
    failures.push({ code: 'linked_message', reason: `linked message ${link} missing` })
  }
  for (const link of difference(translationLinks, sourceLinks, value => value)) {
    failures.push({ code: 'linked_message', reason: `linked message ${link} extra` })
  }

  if (text.trim().length === 0) {
    failures.push({ code: 'empty', reason: 'text is empty' })
  }

  if (input.pipePluralForms !== undefined) {
    const forms = countPipePluralForms(text)
    if (input.pipePluralForms === 1 && forms > 1) {
      failures.push({ code: 'plural_forms', reason: 'plural forms: source is not a plural, translation must not contain "|"' })
    }
    else if (forms !== input.pipePluralForms && !(oneFormValid && forms === 1)) {
      const categories = input.pipePluralCategories ? ` (${input.pipePluralCategories.join(' | ')})` : ''
      const expected = oneFormValid ? `1 or ${input.pipePluralForms}` : `${input.pipePluralForms}`
      failures.push({ code: 'plural_forms', reason: `plural forms: expected ${expected} forms${categories} separated by " | ", got ${forms}` })
    }
  }

  if (input.protectVueI18nSyntax) {
    const sourceLiterals = plainLiterals(input.source)
    for (const literal of difference(plainLiterals(text), sourceLiterals, value => value)) {
      failures.push({ code: 'literal', reason: `literal ${literal} is not in the source; write braces and other characters as plain text, without {'…'} escapes` })
    }
  }

  if (input.maxLength !== undefined) {
    const length = detokenize(text, input.interpolation).length
    if (length > input.maxLength) {
      failures.push({ code: 'max_length', reason: `text is ${length} characters, limit is ${input.maxLength}` })
    }
  }

  if (input.echo) {
    const echo = detectEcho(plainText(input.source), plainText(text), input.echo)
    const target = input.echo.targetLocale
    const unless = `unless it is a name, code, unit or loanword that is identical in ${target}; then return it unchanged`
    if (echo?.kind === 'exact') {
      failures.push({ code: 'echo', reason: `echo: the translation repeats the source text; translate it into ${target} ${unless}` })
    }
    else if (echo?.kind === 'near') {
      failures.push({ code: 'echo', reason: `echo: ${Math.round(echo.share * 100)}% of the source words are unchanged; translate the whole text into ${target} ${unless}` })
    }
  }

  if (input.textChecks) failures.push(...textFailures(plainText(input.source), plainText(text), input.textChecks))

  if (failures.length > 0) return { ok: false, failures }
  return { ok: true, text: input.countMessage ? collapseEqualPipeForms(text) : text }
}

function textFailures(source: string, translation: string, checks: TextChecks): VerifyFailure[] {
  const failures: VerifyFailure[] = []
  const locale = checks.targetLocale
  // Only certain findings: real words can look like a short own-script finding, which qa reports instead
  const garbled = checks.encoding ? misDecodedFinding(translation, locale) : undefined
  if (garbled?.certain === true && misDecoded(source, locale) === undefined) {
    failures.push({ code: 'encoding', reason: `encoding: mis-decoded characters "${garbled.text}"; write every character as proper Unicode text` })
  }
  const foreign = checks.script ? foreignScriptLetters(source, translation, locale, checks.allow) : []
  if (foreign.length > 0) {
    failures.push({ code: 'script', reason: `script: letters of a script ${locale} does not use (${foreign.join(' ')}); write the text in the script of ${locale}` })
  }
  return failures
}
