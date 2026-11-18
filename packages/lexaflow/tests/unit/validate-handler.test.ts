import { describe, expect, it, vi } from 'vitest'
import type { GlobalOptions } from '../../src/options.js'
const mocks = vi.hoisted(() => ({ handler: vi.fn(async () => 3), factory: vi.fn() }))
vi.mock('../../src/cli/grouped-runtime.js', () => ({ createRuntimeHandlers: mocks.factory }))
import { validateHandler } from '../../src/cli/commands/validate.js'

describe('validate compatibility wrapper', () => {
  it('binds the grouped runtime and preserves options, JSON and exit status', async () => {
    mocks.factory.mockReturnValue({ validate: mocks.handler })
    const options: GlobalOptions = { json: true }
    expect(await validateHandler(options)).toBe(3)
    expect(mocks.factory).toHaveBeenCalledWith({ json: true })
    expect(mocks.handler).toHaveBeenCalledWith(options)
  })
})
