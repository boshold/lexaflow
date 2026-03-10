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
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function tokenize(value: string, config: InterpolationConfig): TokenizedValue {
  const tokens = new Map<number, string>()
  const linkedMessages = detectLinkedMessages(value)

  const prefix = escapeRegex(config.prefix)
  const suffix = escapeRegex(config.suffix)
  const pattern = new RegExp(`${prefix}\\s*(\\w+)\\s*${suffix}`, 'g')

  let id = 1
  const tokenized = value.replace(pattern, (_match, varName: string) => {
    tokens.set(id, varName)
    const tag = `<x id="${id}">${varName}</x>`
    id++
    return tag
  })

  return { tokenized, tokens, linkedMessages }
}

export function detokenize(tokenized: string, targetConfig: InterpolationConfig): string {
  return tokenized.replace(/<x id="\d+">([\w]+)<\/x>/g, (_match, varName: string) => {
    return `${targetConfig.prefix}${varName}${targetConfig.suffix}`
  })
}

export function detectLinkedMessages(value: string): LinkedMessage[] {
  const messages: LinkedMessage[] = []

  // i18next: $t(key.path)
  const i18nextPattern = /\$t\(([^)]+)\)/g
  for (const match of value.matchAll(i18nextPattern)) {
    messages.push({ type: 'i18next', raw: match[0], key: match[1]! })
  }

  // vue-i18n: @.modifier:key.path or @:key.path
  const vuePattern = /@(?:\.(\w+))?:([\w.]+)/g
  for (const match of value.matchAll(vuePattern)) {
    const msg: LinkedMessage = { type: 'vue-i18n', raw: match[0], key: match[2]! }
    if (match[1]) msg.modifier = match[1]
    messages.push(msg)
  }

  return messages
}
