/** Double quote marks of any kind; a localisation may swap one kind for another, so only their total parity is compared */
const DOUBLE_QUOTES = '"“”„«»'
const LETTER = /\p{L}/u

/** Double quotes in `text`; one between two letters is part of a word (Hebrew gershayim) */
function quoteCount(text: string): number {
  let count = 0
  for (let index = 0; index < text.length; index++) {
    if (!DOUBLE_QUOTES.includes(text.charAt(index))) continue
    if (LETTER.test(text.charAt(index - 1)) && LETTER.test(text.charAt(index + 1))) continue
    count++
  }
  return count
}

/**
 * A stray double quote: the target has an odd number of double quotes where the source has an even number (a
 * localisation keeps quotes in pairs whatever their kind). Undefined when the quotes can be a legitimate localisation.
 */
export function strayQuote(source: string, target: string): string | undefined {
  const sourceCount = quoteCount(source)
  const targetCount = quoteCount(target)
  if (targetCount % 2 === 0 || sourceCount % 2 === 1) return undefined
  const last = target.trimEnd().slice(-1)
  if (DOUBLE_QUOTES.includes(last) && !DOUBLE_QUOTES.includes(source.trimEnd().slice(-1))) return `ends with ${last}, which the source does not; the quotes are unpaired`
  return `${targetCount} double quote(s) where the source has ${sourceCount}; the quotes are unpaired`
}
