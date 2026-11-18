import { describe, expect, it, vi } from 'vitest'
import type { AdoptCliOptions } from '../../src/cli/commands/adopt.js'
const mocks = vi.hoisted(() => ({ handler: vi.fn(async () => 3), factory: vi.fn() }))
vi.mock('../../src/cli/grouped-runtime.js', () => ({ createRuntimeHandlers: mocks.factory }))
import { adoptHandler } from '../../src/cli/commands/adopt.js'

describe('adopt compatibility wrapper', () => {
  it('binds the grouped runtime and preserves options, JSON and exit status', async () => {
    mocks.factory.mockReturnValue({ adopt: mocks.handler })
    const options: AdoptCliOptions = { json: true, locales: 'fr', resetLock: true }
    expect(await adoptHandler(options)).toBe(3)
    expect(mocks.factory).toHaveBeenCalledWith({ json: true })
    expect(mocks.handler).toHaveBeenCalledWith(options)
  })
})
