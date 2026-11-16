import type { InterpolationConfig } from '../types/config.js'

export interface LinkedMessage {
  type: 'i18next' | 'vue-i18n'
  raw: string
  key: string
  modifier?: string
}

export interface TokenizedValue {
  tokenized: string
  tokens: Map<number, string>
  linkedMessages: LinkedMessage[]
  /** Whitespace inside the delimiters per variable name (`{ name }`), when the source has any */
  variableSpacing: Map<string, VariableSpacing>
}

export interface VariableSpacing {
  before: string
  after: string
}

export interface TokenizeOptions {
  /** Protect vue-i18n literal interpolation and linked messages as verbatim tokens. */
  protectVueI18nSyntax?: boolean
}

const TOKEN_PATTERN = /<x id="(\d+)">([^<]+)<\/x>/g
const VARIABLE_NAME = /^\w+$/
const VUE_LITERAL = String.raw`\{'(?:[^'\\]|\\.)*'\}`
// Key segments allow `-` (`@:common.date-format`); a trailing `.` ends the sentence, not the key
const VUE_LINKED_KEY = String.raw`[\w-]+(?:\.[\w-]+)*`
const VUE_LINKED = String.raw`@(?:\.\w+)?:(?:${VUE_LITERAL}|${VUE_LINKED_KEY})`

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function escapeXml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function tokenize(value: string, config: InterpolationConfig, options: TokenizeOptions = {}): TokenizedValue {
  const tokens = new Map<number, string>()
  const variableSpacing = new Map<string, VariableSpacing>()
  const linkedMessages = detectLinkedMessages(value)

  const prefix = escapeRegex(config.prefix)
  const suffix = escapeRegex(config.suffix)
  const variable = `${prefix}(\\s*)(\\w+)(\\s*)${suffix}`
  const pattern = options.protectVueI18nSyntax
    ? new RegExp(`(${VUE_LINKED}|${VUE_LITERAL})|${variable}`, 'g')
    : new RegExp(variable, 'g')

  // Split by interpolation tokens, XML-escape text segments, then reassemble with <x> tags
  const parts: string[] = []
  let lastIndex = 0
  let id = 1
  for (const match of value.matchAll(pattern)) {
    if (match.index > lastIndex) {
      parts.push(escapeXml(value.slice(lastIndex, match.index)))
    }
    const verbatim = options.protectVueI18nSyntax ? match[1] : undefined
    if (verbatim !== undefined) {
      parts.push(`<x id="${id}">${escapeXml(verbatim)}</x>`)
    }
    else {
      const offset = options.protectVueI18nSyntax ? 2 : 1
      const before = match[offset]!
      const varName = match[offset + 1]!
      const after = match[offset + 2]!
      tokens.set(id, varName)
      if ((before || after) && !variableSpacing.has(varName)) variableSpacing.set(varName, { before, after })
      parts.push(`<x id="${id}">${varName}</x>`)
    }
    id++
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < value.length) {
    parts.push(escapeXml(value.slice(lastIndex)))
  }

  return { tokenized: parts.join(''), tokens, linkedMessages, variableSpacing }
}

function unescapeXml(str: string): string {
  return str.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&')
}

export function detokenize(
  tokenized: string,
  targetConfig: InterpolationConfig & { escapeLiteral?: (text: string) => string },
  variableSpacing?: ReadonlyMap<string, VariableSpacing>,
): string {
  // Step 1: Replace XML tokens with unique placeholders
  const placeholders = new Map<string, string>()
  let result = tokenized.replace(TOKEN_PATTERN, (_match, id: string, content: string) => {
    const placeholder = `__LEXAFLOW_${id}__`
    // Variable tokens get the target syntax; protected tokens carry their raw text
    const spacing = variableSpacing?.get(content)
    placeholders.set(placeholder, VARIABLE_NAME.test(content)
      ? `${targetConfig.prefix}${spacing?.before ?? ''}${content}${spacing?.after ?? ''}${targetConfig.suffix}`
      : unescapeXml(content))
    return placeholder
  })

  // Step 2: Unescape XML entities
  result = unescapeXml(result)

  // Step 3: Escape literal braces (before restoring interpolation tokens)
  if (targetConfig.escapeLiteral) {
    result = targetConfig.escapeLiteral(result)
  }

  // Step 4: Restore interpolation tokens
  for (const [placeholder, interpolation] of placeholders) {
    // A token id can repeat (CLDR pipe plural forms that the source does not have)
    result = result.split(placeholder).join(interpolation)
  }

  return result
}

const PIPE_IGNORED = new RegExp(`<x id="\\d+">[^<]*</x>|${VUE_LITERAL}`, 'g')

/** Counts vue-i18n pipe plural forms; works on raw and tokenized values. */
export function countPipePluralForms(value: string): number {
  return value.replace(PIPE_IGNORED, '').split('|').length
}

const PIPE_SPLIT = new RegExp(`<x id="\\d+">[^<]*</x>|${VUE_LITERAL}|\\|`, 'g')

/** vue-i18n pipe plural forms of a value, untrimmed; `|` inside tokens and literals does not split. */
export function splitPipePluralForms(value: string): string[] {
  const forms: string[] = []
  let start = 0
  for (const match of value.matchAll(PIPE_SPLIT)) {
    if (match[0] !== '|') continue
    forms.push(value.slice(start, match.index))
    start = match.index + 1
  }
  forms.push(value.slice(start))
  return forms
}

/**
 * One form when all pipe forms of a tokenized value are equal after trimming (token ids aside); keeps the
 * leading whitespace of the first form and the trailing whitespace of the last.
 */
export function collapseEqualPipeForms(value: string): string {
  const forms = splitPipePluralForms(value)
  if (forms.length < 2) return value
  const normalized = forms.map(form => form.trim().replace(/<x id="\d+">/g, '<x>'))
  if (!normalized.every(form => form === normalized[0])) return value
  const leading = /^\s*/.exec(forms[0]!)![0]
  const trailing = /\s*$/.exec(forms[forms.length - 1]!)![0]
  return `${leading}${forms[0]!.trim()}${trailing}`
}

export interface SourceIdOptions extends TokenizeOptions {
  /** Plain text of a protected token the output format wrote as an escape (`{'@'}`), else undefined */
  literalText?: (raw: string) => string | undefined
}

/**
 * Tokenizes an existing translation with the token ids of its tokenized source, so that a translation
 * that reorders placeholders keeps each name on its own id. Tokens are matched by name, a repeated name
 * by occurrence; extra occurrences (plural forms) reuse the last id of that name. Undefined when the
 * translation has a token the source does not have.
 */
export function tokenizeWithSourceIds(
  value: string,
  config: InterpolationConfig,
  sourceTokenized: string,
  options: SourceIdOptions = {},
): string | undefined {
  const own = tokenize(value, config, options).tokenized
  const idsByName = new Map<string, string[]>()
  for (const token of parseTokens(sourceTokenized)) idsByName.set(token.name, [...idsByName.get(token.name) ?? [], token.id])
  const used = new Map<string, number>()
  let unmatched = false
  const result = own.replace(TOKEN_PATTERN, (match, _id: string, name: string) => {
    const ids = idsByName.get(name)
    if (ids === undefined) {
      const text = options.literalText?.(unescapeXml(name))
      if (text !== undefined) return escapeXml(text)
      unmatched = true
      return match
    }
    const occurrence = used.get(name) ?? 0
    used.set(name, occurrence + 1)
    return `<x id="${ids[Math.min(occurrence, ids.length - 1)]}">${name}</x>`
  })
  return unmatched ? undefined : result
}

export function parseTokens(tokenized: string): Array<{ id: string; name: string }> {
  return Array.from(tokenized.matchAll(TOKEN_PATTERN), match => ({
    id: match[1]!,
    name: match[2]!,
  }))
}

export function detectLinkedMessages(value: string): LinkedMessage[] {
  const messages: LinkedMessage[] = []

  // i18next: $t(key.path)
  const i18nextPattern = /\$t\(([^)]+)\)/g
  for (const match of value.matchAll(i18nextPattern)) {
    messages.push({ type: 'i18next', raw: match[0], key: match[1]! })
  }

  // vue-i18n: @.modifier:key.path, @:key.path or @:{'key.path'}
  const vuePattern = new RegExp(String.raw`@(?:\.(\w+))?:(?:\{'([^']*)'\}|(${VUE_LINKED_KEY}))`, 'g')
  for (const match of value.matchAll(vuePattern)) {
    const msg: LinkedMessage = { type: 'vue-i18n', raw: match[0], key: (match[2] ?? match[3])! }
    if (match[1]) msg.modifier = match[1]
    messages.push(msg)
  }

  return messages
}
