import { afterEach, describe, expect, it, vi } from 'vitest'

const cliMocks = vi.hoisted(() => ({
  setLogLevel: vi.fn(),
  translateHandler: vi.fn(async () => 0),
  providerHandler: vi.fn(async () => 0),
  adoptHandler: vi.fn(async () => 0),
  lockMergeHandler: vi.fn(async () => 0),
  glossarySuggestHandler: vi.fn(async () => 0),
  qaHandler: vi.fn(async () => 1),
}))

vi.mock('@bosdev/lexaflow-library', () => ({
  setLogLevel: cliMocks.setLogLevel,
}))
vi.mock('../../src/cli/commands/translate.js', () => ({
  translateHandler: cliMocks.translateHandler,
}))
vi.mock('../../src/cli/commands/validate.js', () => ({ validateHandler: vi.fn() }))
vi.mock('../../src/cli/commands/status.js', () => ({ statusHandler: vi.fn() }))
vi.mock('../../src/cli/commands/adopt.js', () => ({ adoptHandler: cliMocks.adoptHandler }))
vi.mock('../../src/cli/commands/lock.js', () => ({ lockMergeHandler: cliMocks.lockMergeHandler }))
vi.mock('../../src/cli/commands/init.js', () => ({ initHandler: vi.fn() }))
vi.mock('../../src/cli/commands/import.js', () => ({ importHandler: vi.fn() }))
vi.mock('../../src/cli/commands/qa.js', () => ({ qaHandler: cliMocks.qaHandler }))
vi.mock('../../src/cli/commands/glossary.js', () => ({ glossarySuggestHandler: cliMocks.glossarySuggestHandler }))
vi.mock('../../src/cli/commands/provider.js', () => ({ providerHandler: cliMocks.providerHandler }))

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
  it('passes --ai-provider and --ai-model next to --provider', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })

    await expect(program.parseAsync([
      'node', 'lexaflow', 'translate', '--provider', 'ai', '--ai-provider', 'anthropic', '--ai-model', 'claude-x',
    ])).rejects.toThrow('exit:0')

    expect(cliMocks.translateHandler).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: 'ai', aiProvider: 'anthropic', aiModel: 'claude-x' }),
    )
  })

  it('passes --force, --include-adopted and --reset-lock to translate', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })

    await expect(program.parseAsync([
      'node', 'lexaflow', 'translate', '--force', '--include-adopted', '--reset-lock',
    ])).rejects.toThrow('exit:0')

    expect(cliMocks.translateHandler).toHaveBeenLastCalledWith(
      expect.objectContaining({ force: true, includeAdopted: true, resetLock: true }),
    )
  })

  it.each([
    ['picker cancel', 130],
    ['unresolved provider', 2],
  ])('exits with the handler code in watch mode on %s', async (_name, code) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((value) => {
      throw new Error(`exit:${String(value)}`)
    })
    cliMocks.translateHandler.mockResolvedValueOnce(code)

    await expect(program.parseAsync(['node', 'lexaflow', 'translate', '--watch'])).rejects.toThrow(`exit:${code}`)
    expect(exit).toHaveBeenCalledWith(code)
  })

  it('keeps the process alive in watch mode when the watcher started', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((value) => {
      throw new Error(`exit:${String(value)}`)
    })

    await program.parseAsync(['node', 'lexaflow', 'translate', '--watch'])
    expect(exit).not.toHaveBeenCalled()
  })
})

describe('provider CLI command', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('passes --list, --json and --config and exits with the handler code', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })
    cliMocks.providerHandler.mockResolvedValueOnce(2)

    await expect(program.parseAsync([
      'node', 'lexaflow', 'provider', '--list', '--json', '--config', 'custom.json',
    ])).rejects.toThrow('exit:2')

    expect(cliMocks.providerHandler).toHaveBeenLastCalledWith(
      expect.objectContaining({ list: true, json: true, config: 'custom.json' }),
    )
  })
})

describe('adopt CLI', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('passes --locales, --config and --dry to the handler', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })

    await expect(program.parseAsync([
      'node', 'lexaflow', 'adopt', '--locales', 'en,fr', '--config', 'custom.config.ts', '--dry',
    ])).rejects.toThrow('exit:0')

    expect(cliMocks.adoptHandler).toHaveBeenLastCalledWith(
      expect.objectContaining({ locales: 'en,fr', config: 'custom.config.ts', dry: true }),
    )
  })

  it('leaves a missing --locales to the handler, which exits 2', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })
    cliMocks.adoptHandler.mockClear()
    cliMocks.adoptHandler.mockResolvedValueOnce(2)

    await expect(program.parseAsync(['node', 'lexaflow', 'adopt'])).rejects.toThrow('exit:2')

    expect(cliMocks.adoptHandler).toHaveBeenLastCalledWith(expect.not.objectContaining({ locales: expect.anything() }))
  })

  it('passes --reset-lock to the handler', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })

    await expect(program.parseAsync(['node', 'lexaflow', 'adopt', '--locales', 'en', '--reset-lock'])).rejects.toThrow('exit:0')

    expect(cliMocks.adoptHandler).toHaveBeenLastCalledWith(expect.objectContaining({ locales: 'en', resetLock: true }))
  })
})

describe('lock merge CLI', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('passes the sources, --config and --dry to the handler', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })

    await expect(program.parseAsync([
      'node', 'lexaflow', 'lock', 'merge', 'main.lock.json=', 'shop.lock.json=shop', '--config', 'lexaflow.config.ts', '--dry',
    ])).rejects.toThrow('exit:0')

    expect(cliMocks.lockMergeHandler).toHaveBeenLastCalledWith(expect.objectContaining({
      sources: ['main.lock.json=', 'shop.lock.json=shop'],
      config: 'lexaflow.config.ts',
      dry: true,
    }))
  })
})

describe('glossary suggest CLI', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('passes its options to the handler', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })

    await expect(program.parseAsync([
      'node', 'lexaflow', 'glossary', 'suggest', '--locales', 'es,fr', '--out', 'glossary.json', '--from-glossary', 'de', '--max-cost', '0.5', '--dry',
    ])).rejects.toThrow('exit:0')

    expect(cliMocks.glossarySuggestHandler).toHaveBeenLastCalledWith(expect.objectContaining({
      locales: 'es,fr',
      out: 'glossary.json',
      fromGlossary: 'de',
      maxTerms: '50',
      maxCost: '0.5',
      dry: true,
    }))
  })
})

describe('qa CLI', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('passes its options to the handler and exits with its code', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })

    await expect(program.parseAsync(['node', 'lexaflow', 'qa', '--locales', 'es', '--keys', 'orders.*', '--json'])).rejects.toThrow('exit:1')
    expect(cliMocks.qaHandler).toHaveBeenLastCalledWith(expect.objectContaining({ locales: 'es', keys: 'orders.*', json: true }))
  })
})
