import { CODE_PAGE_TABLES } from '../../../src/core/code-pages.js'

/** UTF-8 bytes of `text` read through an embedded code page table; 'latin-1' keeps 0x80 to 0x9F as C1 controls */
export function garble(text: string, page: string): string {
  const bytes = new TextEncoder().encode(text)
  if (page === 'latin-1') return String.fromCharCode(...bytes)
  const table = CODE_PAGE_TABLES[page]
  if (table === undefined) throw new Error(`No embedded table for ${page}`)
  return [...bytes].map(byte => byte < 0x80 ? String.fromCharCode(byte) : table.charAt(byte - 0x80)).join('')
}
