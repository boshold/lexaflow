import { afterEach, describe, expect, it, vi } from 'vitest'

const cliMocks = vi.hoisted(() => ({
  setLogLevel: vi.fn(),
  translateHandler: vi.fn(async () => 0),
}))

vi.mock('@bosdev/lexaflow-library', () => ({
  setLogLevel: cliMocks.setLogLevel,
}))
vi.mock('../../src/cli/commands/translate.js', () => ({
  translateHandler: cliMocks.translateHandler,
}))
vi.mock('../../src/cli/commands/validate.js', () => ({ validateHandler: vi.fn() }))
vi.mock('../../src/cli/commands/status.js', () => ({ statusHandler: vi.fn() }))
vi.mock('../../src/cli/commands/init.js', () => ({ initHandler: vi.fn() }))
vi.mock('../../src/cli/commands/import.js', () => ({ importHandler: vi.fn() }))

import { program } from '../../src/cli/index.js'

describe('translate CLI logging', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('enables debug logging before handling --verbose', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })

    await expect(
      program.parseAsync(['node', 'lexaflow', 'translate', '--dry', '--verbose']),
    ).rejects.toThrow('exit:0')

    expect(cliMocks.setLogLevel).toHaveBeenCalledWith(4)
    expect(cliMocks.translateHandler).toHaveBeenCalledWith(
      expect.objectContaining({ dry: true, verbose: true }),
    )
    expect(cliMocks.setLogLevel.mock.invocationCallOrder[0]).toBeLessThan(
      cliMocks.translateHandler.mock.invocationCallOrder[0]!,
    )
  })
})
