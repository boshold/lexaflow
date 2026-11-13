import { ConfigError } from '../core/errors.js'

export type PathPatternVars = Record<string, string>

export const OUTPUT_PATH_PRESETS = {
  merge: '{outputDir}/{locale}.json',
  separate: '{outputDir}/{locale}/{namespace}.json',
} as const

const PLACEHOLDER = /\{(\w+)\}/g

function placeholders(segment: string): string[] {
  return [...segment.matchAll(PLACEHOLDER)].map(match => match[1] ?? '')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Fills `{name}` placeholders. A segment that consists only of placeholders and renders
 * empty (the root namespace in `{outputDir}/{namespace}/{locale}.json`) is dropped, so
 * there is never a double slash.
 */
export function renderPathPattern(pattern: string, vars: PathPatternVars): string {
  const segments: string[] = []
  for (const segment of pattern.split('/')) {
    const names = placeholders(segment)
    for (const name of names) {
      if (vars[name] === undefined) throw new ConfigError(`Unknown placeholder {${name}} in path pattern "${pattern}"`)
    }
    const rendered = segment.replace(PLACEHOLDER, (_match, name: string) => vars[name] ?? '')
    const placeholderOnly = names.length > 0 && segment.replace(PLACEHOLDER, '') === ''
    if (rendered === '' && placeholderOnly) continue
    if (names.some(name => vars[name] === '') && !placeholderOnly) {
      throw new ConfigError(
        `Path pattern "${pattern}": segment "${segment}" needs a value for ${names.filter(name => vars[name] === '').map(name => `{${name}}`).join(', ')}; put the placeholder in its own path segment to allow an empty value`,
      )
    }
    segments.push(rendered)
  }
  return segments.join('/').replace(/(?<!^)\/{2,}/g, '/')
}

/**
 * Matches a path against a pattern and returns the value of `{namespace}`: '' when its
 * segment is absent (root namespace), undefined when the path does not match. All other
 * placeholders must be given in `vars`.
 */
export function matchNamespace(pattern: string, vars: PathPatternVars, path: string): string | undefined {
  let regex = '^'
  const segments = pattern.split('/')
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1
    if (segment === '{namespace}') {
      regex += last ? '([^/]+)' : '(?:([^/]+)/)?'
      return
    }
    let part = ''
    let lastIndex = 0
    for (const match of segment.matchAll(PLACEHOLDER)) {
      part += escapeRegExp(segment.slice(lastIndex, match.index))
      const name = match[1] ?? ''
      if (name === 'namespace') {
        part += '([^/]+)'
      } else {
        const value = vars[name]
        if (value === undefined) throw new ConfigError(`Unknown placeholder {${name}} in path pattern "${pattern}"`)
        part += escapeRegExp(value)
      }
      lastIndex = match.index + match[0].length
    }
    part += escapeRegExp(segment.slice(lastIndex))
    regex += last ? part : `${part}/`
  })
  const result = new RegExp(`${regex}$`).exec(path)
  if (!result) return undefined
  return result.slice(1).find(value => value !== undefined) ?? ''
}
