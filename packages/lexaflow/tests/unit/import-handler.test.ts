import { describe, expect, it, vi } from 'vitest'
import type { ImportCliOptions } from '../../src/cli/commands/import.js'
const mocks = vi.hoisted(() => ({ handler: vi.fn(async () => 3), factory: vi.fn() }))
vi.mock('../../src/cli/grouped-runtime.js', () => ({ createRuntimeHandlers: mocks.factory }))
import { importHandler } from '../../src/cli/commands/import.js'

describe('import compatibility wrapper', () => {
  it('binds the grouped runtime and preserves options, JSON and exit status', async () => {
    mocks.factory.mockReturnValue({ import: mocks.handler })
    const options: ImportCliOptions = { json: true, format: 'i18next', input: 'in.json', output: 'out.json' }
    expect(await importHandler(options)).toBe(3)
    expect(mocks.factory).toHaveBeenCalledWith({ json: true })
    expect(mocks.handler).toHaveBeenCalledWith(options)
  })
})
