import { describe, expect, it, vi } from 'vitest'
import type { StatusCliOptions } from '../../src/cli/commands/status.js'
const mocks = vi.hoisted(() => ({ handler: vi.fn(async () => 3), factory: vi.fn() }))
vi.mock('../../src/cli/grouped-runtime.js', () => ({ createRuntimeHandlers: mocks.factory }))
import { statusHandler } from '../../src/cli/commands/status.js'

describe('status compatibility wrapper', () => {
  it('binds the grouped runtime and preserves options, JSON and exit status', async () => {
    mocks.factory.mockReturnValue({ status: mocks.handler })
    const options: StatusCliOptions = { json: true, locales: 'fr' }
    expect(await statusHandler(options)).toBe(3)
    expect(mocks.factory).toHaveBeenCalledWith({ json: true })
    expect(mocks.handler).toHaveBeenCalledWith(options)
  })
})
