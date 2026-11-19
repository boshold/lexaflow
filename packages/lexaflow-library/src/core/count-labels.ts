const TOKEN = /<x id="\d+">([^<]+)<\/x>/g

/** Characters of the value and its placeholder tokens, in order */
function parts(tokenized: string): Array<string | { name: string }> {
  const items: Array<string | { name: string }> = []
  let last = 0
  for (const match of tokenized.matchAll(TOKEN)) {
    items.push(...tokenized.slice(last, match.index))
    items.push({ name: match[1]! })
    last = match.index + match[0].length
  }
  items.push(...tokenized.slice(last))
  return items
}

/**
 * A one-form value whose count variables only display the number: every count variable sits in the trailing
 * parentheses (`Loans ({count})`, also followed by `:` or `.`) or after the final colon (`Loans: {count}`), and that
 * part has no words. It stays one form; `Cart ({count} items)` and `{count} items` stay count messages.
 */
export function isCountLabel(tokenized: string, countVariables: readonly string[]): boolean {
  const items = parts(tokenized.trimEnd())
  let start = -1
  let end = items.length
  const closing = items.at(-1) === ':' || items.at(-1) === '.' ? items.length - 2 : items.length - 1
  if (items[closing] === ')') {
    for (let index = closing - 1; index >= 0; index--) {
      const item = items[index]
      if (item === ')') break
      if (item === '(') {
        start = index + 1
        end = closing
        break
      }
    }
  }
  if (start === -1) {
    const colon = items.lastIndexOf(':')
    if (colon === -1) return false
    start = colon + 1
    end = items.length
  }
  if (items.slice(start, end).some(item => typeof item === 'string' && /\p{L}/u.test(item))) return false
  let displayed = false
  for (const [index, item] of items.entries()) {
    if (typeof item === 'string' || !countVariables.includes(item.name)) continue
    if (index < start || index >= end) return false
    displayed = true
  }
  return displayed
}
