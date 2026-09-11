import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.doUnmock('ai-tokenizer')
  vi.doUnmock('ai-tokenizer/encoding/o200k_base')
  vi.resetModules()
})

describe('countTokens', () => {
  it('counts with o200k_base', async () => {
    const { countTokens } = await import('../../../../src/adapters/ai/tokens.js')
    await expect(countTokens('Hello, world!')).resolves.toBe(4)
    await expect(countTokens('こんにちは世界')).resolves.toBe(2)
  })

  it('loads o200k_base lazily and reuses the tokenizer', async () => {
    const count = vi.fn(() => 7)
    const create = vi.fn()
    vi.doMock('ai-tokenizer', () => ({
      Tokenizer: class {
        constructor(encoding: unknown) {
          create(encoding)
        }

        count(text: string): number {
          return count(text)
        }
      },
    }))
    vi.doMock('ai-tokenizer/encoding/o200k_base', () => ({ name: 'o200k_base' }))

    const { countTokens } = await import('../../../../src/adapters/ai/tokens.js')
    await expect(countTokens('first')).resolves.toBe(7)
    await expect(countTokens('second')).resolves.toBe(7)
    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: 'o200k_base' }))
    expect(count).toHaveBeenCalledTimes(2)
  })

  it('falls back to chars divided by four when the import fails', async () => {
    vi.doMock('ai-tokenizer/encoding/o200k_base', () => {
      throw new Error('encoding unavailable')
    })

    const { countTokens } = await import('../../../../src/adapters/ai/tokens.js')
    await expect(countTokens('123456789')).resolves.toBe(3)
    await expect(countTokens('1234')).resolves.toBe(1)
  })
})
