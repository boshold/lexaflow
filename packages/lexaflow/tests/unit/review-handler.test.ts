import { describe, expect, it, vi } from 'vitest'
import type { ReviewCliOptions } from '../../src/cli/commands/review.js'
const mocks = vi.hoisted(() => ({ handler: vi.fn(async () => 3), factory: vi.fn() }))
vi.mock('../../src/cli/grouped-runtime.js', () => ({ createRuntimeHandlers: mocks.factory }))
import { reviewHandler } from '../../src/cli/commands/review.js'

describe('review compatibility wrapper', () => {
  it('binds the grouped runtime and preserves options, JSON and exit status', async () => {
    mocks.factory.mockReturnValue({ review: mocks.handler })
    const options: ReviewCliOptions = { json: true, checks: 'script,plural-forms', recheck: true }
    expect(await reviewHandler(options)).toBe(3)
    expect(mocks.factory).toHaveBeenCalledWith({ json: true })
    expect(mocks.handler).toHaveBeenCalledWith(options)
  })
})
