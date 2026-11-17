import { describe, expect, it, vi } from 'vitest'
import type { TranslateCliOptions } from '../../src/options.js'
const mocks = vi.hoisted(() => ({ handler: vi.fn(async () => 3), factory: vi.fn() }))
vi.mock('../../src/cli/grouped-runtime.js', () => ({ createRuntimeHandlers: mocks.factory }))
import { translateHandler } from '../../src/cli/commands/translate.js'

describe('translate compatibility wrapper', () => {
  it('binds the grouped runtime and preserves options, JSON and exit status', async () => {
    mocks.factory.mockReturnValue({ translate: mocks.handler })
    const options: TranslateCliOptions = { json: true, dry: true, mode: 'missing' }
    expect(await translateHandler(options)).toBe(3)
    expect(mocks.factory).toHaveBeenCalledWith({ json: true })
    expect(mocks.handler).toHaveBeenCalledWith(options)
  })
})
