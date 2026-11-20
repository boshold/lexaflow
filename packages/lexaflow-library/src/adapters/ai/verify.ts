import { detectEcho } from '../../core/echo.js'
import { MARKUP_PATTERN, plainText, type TextChecks } from '../../core/generated-text.js'
import type { AdmissionResult } from '../../core/checks/admission.js'
import { runChecks } from '../../core/checks/registry.js'
import type { QaConfig } from '../../types/qa.js'
import type { EchoOptions } from '../../core/echo.js'
import { singletonMagnitudeForProfile, type ResolvedPluralProfile } from '../../core/plural-profile.js'
import { repairMisDecoded } from '../../core/encoding.js'
import { stripInvisible } from '../../core/invisible.js'
import { collapseEqualPipeForms, countPipePluralForms, detectLinkedMessages, detokenize, isSpaceLiteral, parseTokens, splitPipePluralForms } from '../../core/tokenizer.js'
import type { InterpolationConfig } from '../../types/config.js'
import type { PluralForm } from '../../types/entry.js'
import type { ModelForms } from './response.js'

export type { TextChecks } from '../../core/generated-text.js'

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

export interface VerifyFailure {
  /** A structure code, or an admission check id / gate code (`quotes`, `MESSAGE_SYNTAX_INVALID`) */
  code: VerifyFailureCode | string
  reason: string
}

export type VerifyResult =
  /**
   * `collapsedForms`: a one-form item came back as equal pipe forms, accepted as one form. `droppedForms`: forms of
   * categories the item does not list were dropped, all listed ones being present. `repairedEncoding`: mis-decoded
   * characters were turned back into the characters they stand for, and the repaired text passed every check
   */
  | { ok: true; text: string; collapsedForms?: true; droppedForms?: true; repairedEncoding?: true }
  /** `blocked`: admission refused it for a reason a retry cannot fix */
  | { ok: false; failures: VerifyFailure[]; blocked?: true }

export interface VerifyItemInput {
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
  pluralProfile?: ResolvedPluralProfile
  countVariables?: readonly string[]
  pluralFormIndex?: number
  /** With `countMessage`: one form is valid too (review of a collapsed value) */
  acceptOneForm?: boolean
  /** vue-i18n syntax is protected as tokens, so a literal `{'…'}` in plain text was invented */
  protectVueI18nSyntax?: boolean
  interpolation: InterpolationConfig
  /** Reject a translation that repeats the source */
  echo?: EchoOptions
  /** Strip invisible characters and repair mis-decoded ones before checking */
  textChecks?: TextChecks
  /** Admission of a structurally valid answer: the shared text checks and the write gate */
  admit?: (text: string) => AdmissionResult
}

interface Token {
  id: string
  name: string
}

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
function checkTokenSet(source: Token[], translation: Token[], text: string, requireAll = true, allowNewIds = true): { text: string; failures: VerifyFailure[] } {
  const nameById = new Map(source.map(token => [token.id, token.name]))
  // A new id with a known name (the model numbered an added form on) maps to the last source id of that name
  const idByName = new Map(source.map(token => [token.name, token.id]))
  const remapped = new Map<string, string>()
  for (const token of translation) {
    const sourceId = idByName.get(token.name)
    if (allowNewIds && !nameById.has(token.id) && sourceId !== undefined) remapped.set(token.id, sourceId)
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
    if (!requireAll || used.has(token.name) || missing.has(token.name)) continue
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

function countNames(tokens: Token[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const token of tokens) counts.set(token.name, (counts.get(token.name) ?? 0) + 1)
  return counts
}

function formTokenFailures(source: Token[], actual: Token[], optionalCounts: ReadonlySet<string>, sharedCounts: ReadonlySet<string>): VerifyFailure[] {
  const expected = countNames(source)
  const received = countNames(actual)
  const failures: VerifyFailure[] = []
  for (const name of new Set([...expected.keys(), ...received.keys()])) {
    const wanted = expected.get(name) ?? 0
    const got = received.get(name) ?? 0
    if (wanted === got || wanted > 0 && got === 0 && optionalCounts.has(name)
      || wanted === 0 && got === 1 && sharedCounts.has(name)) continue
    const token = source.find(item => item.name === name) ?? actual.find(item => item.name === name)
    if (!token) continue
    for (let index = 0; index < Math.abs(wanted - got); index++) {
      const missing = wanted > got
      failures.push({ code: missing ? 'tag_missing' : 'tag_extra', reason: `placeholder ${formatToken(token)} ${missing ? 'missing' : 'extra'}` })
    }
  }
  return failures
}

function commonFormTokenFailures(source: string, translation: string): VerifyFailure[] {
  const expected = splitPipePluralForms(source).map(value => countNames(parseTokens(value)))
  const failures: VerifyFailure[] = []
  const examples = parseTokens(source)
  for (const value of splitPipePluralForms(translation)) {
    const actual = countNames(parseTokens(value))
    for (const name of new Set(examples.map(token => token.name))) {
      const counts = expected.map(form => form.get(name) ?? 0)
      const minimum = Math.min(...counts)
      const maximum = Math.max(...counts)
      const got = actual.get(name) ?? 0
      const token = examples.find(item => item.name === name)
      if (!token || got >= minimum && got <= maximum) continue
      const missing = got < minimum
      for (let index = 0; index < (missing ? minimum - got : got - maximum); index++) {
        failures.push({ code: missing ? 'tag_missing' : 'tag_extra', reason: `placeholder ${formatToken(token)} ${missing ? 'missing' : 'extra'}` })
      }
    }
  }
  return failures
}

function checkPluralForms(input: VerifyItemInput, oneFormValid: boolean): { text: string; failures: VerifyFailure[] } | undefined {
  const profile = input.pluralProfile
  const source = splitPipePluralForms(input.source)
  const requestedForms = input.pipePluralForms ?? input.formCategories?.length
  const directMapping = requestedForms !== undefined && requestedForms > 1
    && (source.length === requestedForms || source.length === 1 && input.countMessage)
  if (profile === undefined && !directMapping && !(oneFormValid && splitPipePluralForms(input.translation).length === 1)) return undefined
  const formIndex = profile === undefined ? undefined : input.pluralFormIndex
  const scalar = formIndex !== undefined
  const choicesLength = scalar ? profile?.forms ?? 1 : input.pipePluralForms ?? input.formCategories?.length ?? profile?.forms ?? source.length
  const fail = (): { text: string; failures: VerifyFailure[] } => ({ text: input.translation, failures: [{ code: 'plural_forms', reason: 'plural source does not match its resolved render profile' }] })
  if (!Number.isInteger(choicesLength) || choicesLength < 1 || choicesLength > 7) return fail()
  let expected: string[]
  if (formIndex !== undefined) {
    if (source.length !== 1 || !Number.isInteger(formIndex) || formIndex < 0 || formIndex >= choicesLength) return fail()
    expected = source
  }
  else if (source.length === choicesLength) expected = source
  else if (profile?.sourceFormIndices?.length === choicesLength) {
    const indices = profile.sourceFormIndices
    if (indices.some(index => !Number.isInteger(index) || index < 0 || index >= source.length)) return fail()
    expected = indices.map(index => source[index]!)
  }
  else if (source.length === 1 && input.countMessage) expected = Array.from({ length: choicesLength }, () => source[0]!)
  else return fail()

  const checked = checkTokenSet(parseTokens(input.source), parseTokens(input.translation), input.translation, false,
    !scalar || input.pipePluralCategories !== undefined)
  const actual = splitPipePluralForms(checked.text)
  const collapsed = !scalar && oneFormValid && actual.length === 1 && expected.length > 1
  if (actual.length !== expected.length && !collapsed) return input.pipePluralForms === expected.length
    ? checked : { ...checked, failures: [...checked.failures, ...fail().failures] }
  const knownCounts = new Set(parseTokens(input.source).map(token => token.name)
    .filter(name => /^\w+$/.test(name) && input.countVariables?.includes(name)))
  for (const [index, value] of expected.entries()) {
    const candidate = actual[collapsed ? 0 : index]!
    const singleton = profile !== undefined && !collapsed && singletonMagnitudeForProfile(profile, formIndex ?? index, choicesLength) !== undefined
    checked.failures.push(...formTokenFailures(parseTokens(value), parseTokens(candidate), singleton ? knownCounts : new Set(),
      profile?.mode === 'cldr' ? knownCounts : new Set()))
    for (const markup of difference(leftoverMarkup(candidate), leftoverMarkup(value), value => value)) {
      checked.failures.push({ code: 'tag_leftover', reason: `unexpected tag-like sequence ${markup}` })
    }
    const links = detectLinkedMessages(value).map(link => link.raw)
    const candidateLinks = detectLinkedMessages(candidate).map(link => link.raw)
    for (const link of difference(links, candidateLinks, link => link)) checked.failures.push({ code: 'linked_message', reason: `linked message ${link} missing` })
    for (const link of difference(candidateLinks, links, link => link)) checked.failures.push({ code: 'linked_message', reason: `linked message ${link} extra` })
    if (input.protectVueI18nSyntax) {
      const literals = plainLiterals(value)
      const candidateLiterals = plainLiterals(candidate)
      for (const literal of difference(literals, candidateLiterals, literal => literal)) checked.failures.push({ code: 'literal', reason: `literal ${literal} missing` })
      for (const literal of difference(candidateLiterals, literals, literal => literal)) checked.failures.push({ code: 'literal', reason: `literal ${literal} extra` })
    }
  }
  return checked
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
  return Array.from(plain.matchAll(VUE_LITERAL_PATTERN), match => match[0]).filter(literal => !isSpaceLiteral(literal))
}

/**
 * Joins `forms` in the order of `categories`; one form `other` stands for every count when `oneFormValid`. Forms of
 * unlisted categories are dropped (`dropped`) when every listed category is there; otherwise they fail.
 */
export function joinForms(forms: ModelForms, categories: readonly PluralForm[], oneFormValid: boolean): { text: string; dropped?: true } | { failure: VerifyFailure } {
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
  const one = oneFormValid && forms.length === 1 && forms[0]?.category === 'other'
  const unknown = forms.filter(form => !categories.includes(form.category) && !one).map(form => form.category)
  const missing = categories.filter(category => !byCategory.has(category))
  if (unknown.length > 0 && (missing.length > 0 || one)) return fail(`category ${unknown.join(', ')} is not a category of the target language`)
  if (missing.length > 0 && !one) return fail(`category ${missing.join(', ')} missing`)
  const texts = one ? [byCategory.get('other') ?? ''] : categories.map(category => byCategory.get(category) ?? '')
  if (texts.some(text => text.trim().length === 0)) return fail('a form is empty')
  if (texts.some(text => countPipePluralForms(text) > 1)) return fail('a form contains "|"; give each form its own entry')
  return unknown.length > 0 ? { text: texts.join(' | '), dropped: true } : { text: texts.join(' | ') }
}

/**
 * Checks a model answer. One rejected by the encoding check is checked once more with its mis-decoded characters
 * repaired, and accepted only if the repaired answer passes every check.
 */
export function verifyItem(answer: VerifyItemInput): VerifyResult {
  const input = answer.textChecks?.invisible === true ? withoutInvisible(answer) : answer
  const verified = verifyAnswer(input)
  const locale = input.textChecks?.encoding === true ? input.textChecks.targetLocale : undefined
  if (verified.ok || locale === undefined || !verified.failures.some(failure => failure.code === 'encoding')) return verified
  const translation = repairMisDecoded(input.translation, locale)
  const forms = input.forms?.map(form => ({ ...form, text: repairMisDecoded(form.text, locale) ?? form.text }))
  const formsChanged = forms?.some((form, index) => form.text !== input.forms?.[index]?.text) === true
  if (translation === undefined && !formsChanged) return verified
  const repaired = verifyAnswer({ ...input, translation: translation ?? input.translation, ...(forms && { forms }) })
  return repaired.ok ? { ...repaired, repairedEncoding: true } : verified
}

/** The answer without zero-width spaces, byte order marks and word joiners the source does not have */
function withoutInvisible(input: VerifyItemInput): VerifyItemInput {
  return {
    ...input,
    translation: stripInvisible(input.source, input.translation),
    ...(input.forms && { forms: input.forms.map(form => ({ ...form, text: stripInvisible(input.source, form.text) })) }),
  }
}

function verifyAnswer(input: VerifyItemInput): VerifyResult {
  const oneFormValid = input.countMessage === true && input.acceptOneForm === true
  if (input.formCategories !== undefined) {
    const joined = joinForms(input.forms ?? [], input.formCategories, oneFormValid)
    if ('failure' in joined) return { ok: false, failures: [joined.failure] }
    const verified = verifyText({ ...input, translation: joined.text }, oneFormValid)
    return verified.ok && joined.dropped ? { ...verified, droppedForms: true } : verified
  }
  return verifyText(input, oneFormValid)
}

function verifyText(original: VerifyItemInput, oneFormValid: boolean): VerifyResult {
  const collapsed = original.pipePluralForms === 1 ? collapseEqualPipeForms(original.translation) : original.translation
  const input = collapsed === original.translation ? original : { ...original, translation: collapsed }
  const sourceTokens = parseTokens(input.source)
  const translationTokens = parseTokens(input.translation)
  const sourceIds = sourceTokens.map(token => token.id)
  const translationIds = translationTokens.map(token => token.id)
  const idsMatch = sameMultiset(sourceIds, translationIds, id => id)
  let text = input.translation
  const failures: VerifyFailure[] = []
  const plural = checkPluralForms(input, oneFormValid)

  if (plural !== undefined) {
    text = plural.text
    failures.push(...plural.failures)
  }
  else if (input.pipePluralCategories !== undefined) {
    // CLDR forms the source does not have repeat the placeholders of the source forms
    const checked = checkTokenSet(sourceTokens, translationTokens, text)
    text = checked.text
    failures.push(...checked.failures)
    if (checked.failures.length === 0) failures.push(...commonFormTokenFailures(input.source, text))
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

  if (plural === undefined) {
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

  if (input.protectVueI18nSyntax && plural === undefined) {
    const sourceLiterals = plainLiterals(input.source)
    for (const literal of difference(plainLiterals(text), sourceLiterals, value => value)) {
      failures.push({ code: 'literal', reason: `literal ${literal} is not in the source; write braces and other characters as plain text, without {'…'} escapes` })
    }
  }

  if (input.maxLength !== undefined) {
    const values = plural === undefined ? [text] : splitPipePluralForms(text)
    for (const value of values) {
      const length = detokenize(values.length > 1 ? value.trim() : value, input.interpolation).length
      if (length > input.maxLength) {
        failures.push({ code: 'max_length', reason: `text is ${length} characters, limit is ${input.maxLength}` })
      }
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

  if (failures.length > 0) return { ok: false, failures }
  const accepted = input.countMessage ? collapseEqualPipeForms(text) : text
  const admitted = input.admit?.(accepted)
  if (admitted?.ok === false) {
    const refused = admitted.failures.map(failure => ({ code: failure.code, reason: failure.reason }))
    return admitted.disposition === 'block' ? { ok: false, failures: refused, blocked: true } : { ok: false, failures: refused }
  }
  return input === original ? { ok: true, text: accepted } : { ok: true, text: accepted, collapsedForms: true }
}
export function firstRefusal(results: ReadonlyMap<string, AdmissionResult>, requestIds: readonly string[]): AdmissionResult {
  for (const id of requestIds) {
    const result = results.get(id)
    if (result?.ok === false) return result
  }
  return { ok: true }
}

/** The admission-stage registry checks of one answer, for callers without the engine's group data */
export function textAdmission(source: string, text: string, targetLocale: string, qa: QaConfig): AdmissionResult {
  const hits = runChecks('admission', {
    source: { raw: source, plain: plainText(source) },
    target: { raw: text, plain: plainText(text) },
    targetLocale, qa,
  })
  const [first] = hits
  if (first === undefined) return { ok: true }
  return {
    ok: false, code: first.check, disposition: 'retry',
    reason: [...new Set(hits.map(hit => hit.reason))].join('; '),
    failures: hits.map(hit => ({ code: hit.check, reason: hit.reason, disposition: 'retry' })),
  }
}
