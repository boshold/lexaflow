import { compareCodeUnits } from '../utils/compare.js'

export function setNestedKey(obj: Record<string, unknown>, key: string, value: string): void {
  const parts = key.split('.')
  let current = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!
    if (!(part in current) || typeof current[part] !== 'object' || current[part] === null) {
      current[part] = {}
    }
    current = current[part] as Record<string, unknown>
  }
  current[parts[parts.length - 1]!] = value
}

export function sortObjectKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(obj).sort(compareCodeUnits)) {
    const value = obj[key]
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      sorted[key] = sortObjectKeys(value as Record<string, unknown>)
    } else {
      sorted[key] = value
    }
  }
  return sorted
}

export function flattenObject(
  obj: Record<string, unknown>,
  prefix = '',
): Array<{ key: string; value: string }> {
  const result: Array<{ key: string; value: string }> = []
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key
    if (typeof value === 'string') {
      result.push({ key: fullKey, value })
    } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      result.push(...flattenObject(value as Record<string, unknown>, fullKey))
    }
  }
  return result
}

/**
 * vue-i18n message syntax: literal braces and `@` in plain text as literals (`{'{'}`, `{'@'}`).
 * Linked messages (`@:key`) are protected tokens and never reach this function.
 */
export function escapeVueI18nLiteral(text: string): string {
  return text.replace(/[{}@]/g, char => `{'${char}'}`)
}
