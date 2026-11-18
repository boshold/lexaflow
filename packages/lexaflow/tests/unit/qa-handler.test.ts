import { describe, expect, it, vi } from 'vitest'
import type { QaCliOptions } from '../../src/cli/commands/qa.js'
const mocks = vi.hoisted(() => ({ handler: vi.fn(async () => 3), factory: vi.fn() }))
vi.mock('../../src/cli/grouped-runtime.js', () => ({ createRuntimeHandlers: mocks.factory }))
import { qaHandler } from '../../src/cli/commands/qa.js'

describe('qa compatibility wrapper', () => {
  it('binds the grouped runtime and preserves options, JSON and exit status', async () => {
    mocks.factory.mockReturnValue({ qa: mocks.handler })
    const options: QaCliOptions = { json: true, keys: 'app.*', locales: 'fr', since: 'HEAD' }
    expect(await qaHandler(options)).toBe(3)
    expect(mocks.factory).toHaveBeenCalledWith({ json: true })
    expect(mocks.handler).toHaveBeenCalledWith(options)
  })
})
