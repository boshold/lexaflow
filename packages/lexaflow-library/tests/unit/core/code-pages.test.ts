import { describe, expect, it } from 'vitest'
import { CODE_PAGE_TABLES } from '../../../src/core/code-pages.js'

const LABELS: Record<string, string> = { 'x-mac-roman': 'macintosh' }

function decoder(label: string): TextDecoder | undefined {
  try {
    return new TextDecoder(label)
  }
  catch {
    return undefined
  }
}

describe('embedded code page tables', () => {
  it.each(Object.keys(CODE_PAGE_TABLES))('%s has 128 characters and matches TextDecoder where Node supports it', (name) => {
    const table = CODE_PAGE_TABLES[name]!
    expect(table).toHaveLength(128)
    const native = decoder(LABELS[name] ?? name)
    // Older Node builds decode windows-1252 as latin-1, against the Encoding Standard
    if (native === undefined || (name === 'windows-1252' && native.decode(Uint8Array.of(0x80)) === '\u0080')) return
    for (let byte = 0x80; byte <= 0xFF; byte++) {
      expect(table.charAt(byte - 0x80), `${name} 0x${byte.toString(16)}`).toBe(native.decode(Uint8Array.of(byte)))
    }
  })
})
