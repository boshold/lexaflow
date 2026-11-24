import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.doUnmock('gpt-tokenizer/encoding/o200k_base')
  vi.doUnmock('../../../../src/utils/logger.js')
  vi.resetModules()
})

describe('countTokens', () => {
  it.each([
    ['', 0],
    ['Hello, world!', 4],
    ['こんにちは世界', 2],
    ['Zażółć gęślą jaźń', 11],
    ['Hello {name} 👋!', 7],
    ['Cafe\u0301', 2],
    ['<|endoftext|>', 7],
    ['Hello <|endofprompt|>!', 9],
  ])('counts %j with o200k_base', async (input, expected) => {
    const { countTokens } = await import('../../../../src/adapters/ai/tokens.js')
    await expect(countTokens(input)).resolves.toBe(expected)
  })

  it('loads o200k_base lazily for concurrent counts', async () => {
    const count = vi.fn((input: string) => input.length)
    const load = vi.fn(() => ({ countTokens: count }))
    vi.doMock('gpt-tokenizer/encoding/o200k_base', load)

    const { countTokens } = await import('../../../../src/adapters/ai/tokens.js')
    expect(load).not.toHaveBeenCalled()
    await expect(Promise.all([countTokens('first'), countTokens('second')])).resolves.toEqual([5, 6])
    expect(load).toHaveBeenCalledTimes(1)
    expect(count.mock.calls).toEqual([
      ['first', { disallowedSpecial: new Set() }],
      ['second', { disallowedSpecial: new Set() }],
    ])
  })

  it('falls back to chars divided by four and warns once when the import fails', async () => {
    const warn = vi.fn()
    vi.doMock('../../../../src/utils/logger.js', () => ({ createLogger: () => ({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() }) }))
    vi.doMock('gpt-tokenizer/encoding/o200k_base', () => {
      throw new Error('encoding unavailable')
    })

    const { countTokens } = await import('../../../../src/adapters/ai/tokens.js')
    await expect(Promise.all([countTokens('123456789'), countTokens('1234')])).resolves.toEqual([3, 1])
    await expect(countTokens('')).resolves.toBe(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('estimate'))
  })
})
