import { detectHtmlTag, type MessageNode } from '@intlify/message-compiler'
import { compileVueMessage } from './vue-syntax.js'
import { pipeFormEdges, renderSourceGroupedMessage } from '../emitters/grouped.js'
import { CandidateGateResultSchema, MessagePolicySchema, type CandidateGateResult, type MessageDiagnostic, type MessagePolicy } from '../types/message-gate.js'
import type { RuntimeGroup } from '../types/runtime-group.js'
import { generatedTextFailures } from './generated-text.js'
import { localeListFor, severityFor } from './locale-list.js'
import { singletonMagnitudeForProfile, type ResolvedPluralProfile } from './plural-profile.js'
import { escapeKeyPattern } from '../utils/glob.js'
import { detectLinkedMessages, detokenize, isSpaceLiteral, parseTokens, splitPipePluralForms, tokenize } from './tokenizer.js'

export { CandidateGateResultSchema, MessagePolicySchema } from '../types/message-gate.js'
export type { CandidateGateResult, MessageDiagnostic, MessagePolicy } from '../types/message-gate.js'

interface MessageForm {
  placeholders: Map<string, number>
  literals: string[]
  links: MessageLink[]
}

interface MessageLink {
  raw: string
  key?: string
  modifier?: string
  /** Key as the tokenizer reads it, when the compiler fused following text into the key (`@:a.b.` is `a.b.`) */
  intended?: string
}

// Compiler NodeTypes is a declaration-only const enum.
const PLURAL_NODE = 1
const NAMED_NODE = 4
const LIST_NODE = 5
const LINKED_NODE = 6
const LINKED_KEY_NODE = 7
const LITERAL_NODE = 9

function add(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

function rawNode(value: string, node: { start?: number; end?: number }): string {
  if (node.start === undefined || node.end === undefined) throw new Error('Compiler did not retain message locations')
  return value.slice(node.start, node.end)
}

function vueForm(value: string, message: MessageNode): MessageForm {
  const form: MessageForm = { placeholders: new Map(), literals: [], links: [] }
  for (const item of message.items) {
    switch (item.type) {
      case NAMED_NODE: add(form.placeholders, `n:${item.key}`); break
      case LIST_NODE: add(form.placeholders, `l:${item.index}`); break
      case LITERAL_NODE: {
        const literal = rawNode(value, item)
        if (!isSpaceLiteral(literal)) form.literals.push(literal)
        break
      }
      case LINKED_NODE: {
        const key = item.key.type === LINKED_KEY_NODE || item.key.type === LITERAL_NODE ? item.key.value : undefined
        const raw = rawNode(value, item)
        const intended = detectLinkedMessages(raw)[0]?.key
        form.links.push({ raw, ...(key === undefined ? {} : { key }), ...(item.modifier?.value ? { modifier: item.modifier.value } : {}),
          ...(intended !== undefined && intended !== key ? { intended } : {}) })
        break
      }
    }
  }
  return form
}

/** Same links by modifier and key: `@:a.b` equals `@:{'a.b'}`; a source key fused with following text also matches its intended key */
function sameLinks(expected: readonly MessageLink[], actual: readonly MessageLink[]): boolean {
  if (expected.length !== actual.length) return false
  const left = [...actual]
  return expected.every((link) => {
    const index = left.findIndex(other => other.key === undefined || link.key === undefined
      ? other.raw === link.raw
      : (other.modifier ?? '') === (link.modifier ?? '') && (other.key === link.key || other.key === link.intended))
    if (index < 0) return false
    left.splice(index, 1)
    return true
  })
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const sorted = [...right].sort()
  return [...left].sort().every((value, index) => value === sorted[index])
}

export function pluralProfileForGroup(group: RuntimeGroup): ResolvedPluralProfile {
  return {
    mode: group.render.pipePlurals ?? 'source', locale: group.locale,
    decimals: group.render.pluralDecimals, forms: group.render.targetForms,
    ...(group.requiredForms.length ? { categories: group.requiredForms } : {}),
    leadingZero: group.requiredForms[0] === 'zero',
    ...(group.render.sourceFormIndices === null ? {} : { sourceFormIndices: group.render.sourceFormIndices }),
  }
}

interface LinkIndex {
  locale: string
  ownedKeys: ReadonlySet<string>
  reachesCycle: (start: string) => boolean
}
const LinkSnapshotSchema = MessagePolicySchema.shape.linkSnapshot
// Keyed by the caller's snapshot object: one parse and index per snapshot, not per linked message.
const linkIndexes = new WeakMap<object, LinkIndex | null>()

function linkIndexFor(input: MessagePolicy['linkSnapshot']): LinkIndex | null | undefined {
  if (input === undefined) return undefined
  const cached = linkIndexes.get(input)
  if (cached !== undefined) return cached
  const parsed = LinkSnapshotSchema.safeParse(input)
  const snapshot = parsed.success ? parsed.data : undefined
  const index = snapshot === undefined ? null : {
    locale: snapshot.locale,
    ownedKeys: new Set(snapshot.ownedKeys.map(path => path.map(String).join('.'))),
    reachesCycle: cycleDetector(snapshot.edges),
  }
  linkIndexes.set(input, index)
  return index
}

function cycleDetector(edges: readonly { from: string; to: string }[]): (start: string) => boolean {
  const adjacency = new Map<string, string[]>()
  for (const edge of edges) {
    const targets = adjacency.get(edge.from) ?? []
    targets.push(edge.to)
    adjacency.set(edge.from, targets)
  }
  const results = new Map<string, boolean>()
  return start => {
    const known = results.get(start)
    if (known !== undefined) return known
    const result = hasCycle(start, adjacency)
    results.set(start, result)
    return result
  }
}

function hasCycle(start: string, adjacency: ReadonlyMap<string, readonly string[]>): boolean {
  const active = new Set<string>()
  const done = new Set<string>()
  const stack = [{ key: start, closing: false }]
  while (stack.length) {
    const entry = stack.pop()
    if (!entry) break
    if (entry.closing) {
      active.delete(entry.key)
      done.add(entry.key)
      continue
    }
    if (active.has(entry.key)) return true
    if (done.has(entry.key)) continue
    active.add(entry.key)
    stack.push({ key: entry.key, closing: true })
    for (const key of adjacency.get(entry.key) ?? []) stack.push({ key, closing: false })
  }
  return false
}

/** Groups are validated once where they are built; observed groups may carry extra fields. */
export function validateCandidateGroup(group: RuntimeGroup, candidate: string, inputPolicy: MessagePolicy): CandidateGateResult {
  const diagnostics: MessageDiagnostic[] = []
  const { linkSnapshot: linkInput, ...policyFields } = inputPolicy
  const policyInput = MessagePolicySchema.safeParse(policyFields)
  const snapshot = linkIndexFor(linkInput)
  if (!policyInput.success || snapshot === null || typeof candidate !== 'string') {
    return { accepted: false, diagnostics: [{ code: 'MESSAGE_INPUT_INVALID', severity: 'error', message: 'Invalid runtime group, message policy or candidate' }] }
  }
  const policy = policyInput.data
  const diagnostic = (code: string, message: string, severity: MessageDiagnostic['severity'] = 'error', form?: number) => {
    diagnostics.push({ code, message, severity, id: group.id, locale: group.locale, key: group.runtimeKey.map(String).join('.'), ...(form === undefined ? {} : { form }) })
  }
  const finish = (): CandidateGateResult => CandidateGateResultSchema.parse(diagnostics.some(item => item.severity === 'error')
    ? { accepted: false, diagnostics }
    : { accepted: true, value: candidate, diagnostics })
  if (group.locale !== group.render.targetLocale || group.requiredForms.length > 0 && group.requiredForms.length !== group.render.targetForms
    || new Set(group.requiredForms).size !== group.requiredForms.length) {
    diagnostic('MESSAGE_INPUT_INVALID', 'Runtime group and render requirements disagree')
    return finish()
  }
  let source: string
  try { source = renderSourceGroupedMessage(group) }
  catch {
    diagnostic('SOURCE_MESSAGE_INVALID', 'Source message cannot be rendered with this group profile')
    return finish()
  }
  const vue = group.render.format !== 'i18next'
  const emptySourceBranch = group.sourceMembers.some(({ entry }) => entry.pluralForm !== undefined
    ? entry.value.trim().length === 0
    : vue && group.render.sourceForms > 1 && splitPipePluralForms(tokenize(entry.value, group.render.sourceInterpolation,
      { protectVueI18nSyntax: true }).tokenized).some(part => part.trim().length === 0))
  if (emptySourceBranch) diagnostic('SOURCE_MESSAGE_INVALID', 'Authored plural branches must not be blank')
  const parse = (value: string, sourceMessage: boolean): MessageForm[] | undefined => {
    if (!vue) {
      const tokens = tokenize(value, group.render.interpolation)
      const placeholders = new Map<string, number>()
      for (const token of parseTokens(tokens.tokenized)) add(placeholders, `n:${token.name}`)
      return [{ placeholders, literals: [], links: detectLinkedMessages(value).map(link => ({ raw: link.raw, key: link.key })) }]
    }
    const result = compileVueMessage(value)
    if (!result.ok) {
      for (const error of result.errors) diagnostic(sourceMessage ? 'SOURCE_MESSAGE_INVALID' : 'MESSAGE_SYNTAX_INVALID', error)
      return undefined
    }
    const messages = result.ast.body.type === PLURAL_NODE ? result.ast.body.cases : [result.ast.body]
    return messages.map(message => vueForm(value, message))
  }
  const sourceForms = parse(source, true)
  const candidateForms = parse(candidate, false)
  if (!sourceForms || !candidateForms) return finish()
  for (const link of new Map(sourceForms.flatMap(form => form.links).map(link => [link.raw, link])).values()) {
    if (link.intended !== undefined && link.key !== undefined) {
      diagnostic('SOURCE_LINK_KEY_FUSED', `Source ${link.raw} resolves the key "${link.key}" at runtime; write @:{'${link.intended}'} when "${link.intended}" is meant`, 'warning')
    }
  }
  const expectedCount = vue ? group.render.targetForms : 1
  if (sourceForms.length !== expectedCount) diagnostic('SOURCE_MESSAGE_INVALID', 'Rendered source does not fulfill its required form count')
  const collapsed = expectedCount > 1 && candidateForms.length === 1 && group.countMessage
  if (candidateForms.length !== expectedCount && !collapsed) {
    const expected = group.countMessage && expectedCount > 1 ? `1 or ${expectedCount}` : `${expectedCount}`
    const countLabel = [...(sourceForms[0]?.placeholders.keys() ?? [])].some(key => group.render.countVariables.includes(key.slice(2)))
    const existing = policy.producer === 'existing' || policy.producer === 'adopt'
    const hint = vue && expectedCount === 1 && group.render.sourceForms === 1 && candidateForms.length > 1
      ? existing && countLabel
        ? `; the source is a one-form count label. A machine translation is rewritten by the next translate; a protected (adopted or hand-written) value stays: replace it with \`translate --human-edits replace --keys '${escapeKeyPattern(group.runtimeKey.map(String).join('.')).replaceAll("'", "'\\''")}'\` or keep its forms with \`$countMessage: true\` on the source key`
        : group.render.pipePlurals === 'cldr'
        ? '; the source has one form: write the source as a plural, add a count placeholder, or write exactly the plural forms of the target locale'
        : '; the source has one form: write the source as a plural or remove the forms'
      : ''
    diagnostic('MESSAGE_FORMS_INVALID', `${group.locale}: expected ${expected} message form(s), received ${candidateForms.length}${hint}`)
  }
  const authoredBlank = expectedCount === 1 && group.render.sourceForms === 1 && group.sourceMembers.length === 1
    && group.sourceMembers[0]?.entry.pluralForm === undefined && source.trim().length === 0 && candidate === source
  if (vue && candidateForms.length > 1 && splitPipePluralForms(candidate).some(part => part.trim().length === 0)) {
    diagnostic('MESSAGE_EMPTY', 'Plural message forms must not be blank')
  }
  if (candidate.trim().length === 0 && !authoredBlank) diagnostic('MESSAGE_EMPTY', 'Blank output is not the exact authored standalone source value')
  if (vue && detectHtmlTag(candidate)) {
    const html = policy.htmlMessages ?? (group.render.format === 'nuxt-i18n' ? 'reject' : 'allow')
    diagnostic(html === 'reject' ? 'HTML_MESSAGE_REJECTED' : 'HTML_MESSAGE_ALLOWED', html === 'reject'
      ? 'HTML messages require an explicit policy matching the consumer strictMessage setting'
      : 'HTML is allowed; the consumer strictMessage setting must agree', html === 'reject' ? 'error' : 'warning')
  }
  if (vue && candidateForms.length > 1 && candidateForms.length === expectedCount) {
    const raw = splitPipePluralForms(candidate)
    const edges = pipeFormEdges(group)
    for (let index = 0; index < raw.length - 1; index++) {
      const literalEnd = /\{' +'\}$/.test((raw[index] ?? '').trimEnd())
      const literalStart = /^\{' +'\}/.test((raw[index + 1] ?? '').trimStart())
      if (edges?.[index]?.trail && !literalEnd || edges?.[index + 1]?.lead && !literalStart) {
        diagnostic('MESSAGE_EDGE_WHITESPACE', `${group.locale}: whitespace at the edge of a plural form is trimmed by vue-i18n at runtime; write it as {' '}`, 'warning', index)
      }
    }
  }
  if (candidateForms.length !== expectedCount && !collapsed || sourceForms.length !== expectedCount) return finish()
  const profile = pluralProfileForGroup(group)
  const knownCounts = new Set(sourceForms.flatMap(form => [...form.placeholders.keys()])
    .filter(key => group.render.countVariables.includes(key.slice(2))))
  const rawParts = vue && candidateForms.length > 1 ? splitPipePluralForms(candidate).map(part => part.trim()) : [candidate]
  for (const [index, expected] of sourceForms.entries()) {
    const actual = candidateForms[collapsed ? 0 : index]
    if (!actual) continue
    const singleton = !collapsed && group.render.pipePlurals === 'cldr'
      && singletonMagnitudeForProfile(profile, index, candidateForms.length) !== undefined
    for (const key of new Set([...expected.placeholders.keys(), ...actual.placeholders.keys()])) {
      const wanted = expected.placeholders.get(key) ?? 0
      const got = actual.placeholders.get(key) ?? 0
      const optionalCount = singleton && group.render.countVariables.includes(key.slice(2)) && wanted > 0 && got === 0
      const sharedCount = group.render.pipePlurals === 'cldr' && wanted === 0 && got === 1 && knownCounts.has(key)
      if (wanted !== got && !optionalCount && !sharedCount) diagnostic('MESSAGE_PLACEHOLDERS_INVALID', `Placeholder ${key.slice(2)} requires multiplicity ${wanted}, received ${got}`, 'error', index)
    }
    if (!sameValues(expected.literals, actual.literals)) diagnostic('MESSAGE_LITERALS_INVALID', 'Protected literal tokens must remain exact', 'error', index)
    if (!sameLinks(expected.links, actual.links)) diagnostic('MESSAGE_LINKS_INVALID', 'Linked-message tokens and modifiers must remain exact', 'error', index)
    const member = group.members[index] ?? group.members[0]
    if (member?.entry.maxLength !== undefined && (rawParts[collapsed ? 0 : index]?.length ?? 0) > member.entry.maxLength) {
      diagnostic('MESSAGE_MAX_LENGTH', `Message form exceeds its ${member.entry.maxLength} character limit`, 'error', index)
    }
  }
  if (policy.producer === 'translation' || policy.producer === 'review') {
    const plainProtected = (value: string): string => {
      const tokenized = tokenize(value, group.render.interpolation, { protectVueI18nSyntax: vue }).tokenized
      const withoutTokens = parseTokens(tokenized).reduce((text, token) => text.replace(`<x id="${token.id}">${token.name}</x>`, ' '), tokenized)
      return detokenize(withoutTokens, group.render.interpolation)
    }
    for (const failure of generatedTextFailures(plainProtected(source), plainProtected(candidate), {
      targetLocale: group.locale,
      encoding: severityFor(policy.qa, 'encoding', group.locale) !== 'off',
      script: severityFor(policy.qa, 'script', group.locale) !== 'off',
      allow: localeListFor(policy.qa?.script?.allow, group.locale),
    })) diagnostic(failure.code === 'encoding' ? 'MESSAGE_ENCODING_INVALID' : 'MESSAGE_SCRIPT_INVALID', failure.reason)
  }
  const links = candidateForms.flatMap(form => form.links)
  for (const link of new Map(links.map(link => [link.raw, link])).values()) {
    if (!snapshot || link.key === undefined || snapshot.locale !== group.locale) {
      diagnostic('LINK_EXTERNAL_UNRESOLVED', `Static composition cannot establish availability of ${link.raw}`, 'warning')
    } else if (!snapshot.ownedKeys.has(link.key)) {
      diagnostic('LINK_TARGET_MISSING', `${link.raw} is absent from the supplied static hints; runtime loading or fallback may resolve it`, 'warning')
    }
  }
  if (snapshot && snapshot.reachesCycle(JSON.stringify([group.locale, group.runtimeKey]))) {
    diagnostic('LINK_CYCLE', 'The supplied static hints contain a reachable cycle; actual runtime composition must be checked separately', 'warning')
  }
  return finish()
}
