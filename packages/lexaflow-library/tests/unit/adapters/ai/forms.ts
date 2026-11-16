/**
 * Model output items for mock models: an answer with " | " between forms becomes a `forms` list for items with
 * `pipeCategories`, one entry per form in the listed category order. When the batch has such an item, every
 * item carries `forms` (empty for the others), as the plural response schema requires.
 */
export function outputItems<T extends { id: string; pipeCategories?: string | undefined }>(
  items: readonly T[],
  answer: (item: T) => string,
): Array<{ id: string; text: string; forms?: Array<{ category: string; text: string }> }> {
  const plural = items.some(item => item.pipeCategories !== undefined)
  return items.map((item) => {
    const text = answer(item)
    if (!plural) return { id: item.id, text }
    if (item.pipeCategories === undefined) return { id: item.id, text, forms: [] }
    const categories = item.pipeCategories.split(' | ')
    return { id: item.id, text: '', forms: text.split(' | ').map((form, index) => ({ category: categories[index] ?? 'other', text: form })) }
  })
}
