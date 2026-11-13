import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

const cliMocks = vi.hoisted(() => ({
  setLogLevel: vi.fn(),
  translateHandler: vi.fn(async () => 0),
  providerHandler: vi.fn(async () => 0),
  adoptHandler: vi.fn(async () => 0),
  lockMergeHandler: vi.fn(async () => 0),
  glossarySuggestHandler: vi.fn(async () => 0),
  qaHandler: vi.fn(async () => 1),
  reviewHandler: vi.fn(async () => 0),
  initHandler: vi.fn(async () => 0),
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
vi.mock('../../src/cli/commands/init.js', () => ({ initHandler: cliMocks.initHandler }))
vi.mock('../../src/cli/commands/import.js', () => ({ importHandler: vi.fn() }))
vi.mock('../../src/cli/commands/qa.js', () => ({ qaHandler: cliMocks.qaHandler }))
vi.mock('../../src/cli/commands/review.js', () => ({ reviewHandler: cliMocks.reviewHandler }))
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
      'node', 'lexaflow', 'provider', '--list', '--json', '--config', 'package.json',
    ])).rejects.toThrow('exit:2')

    expect(cliMocks.providerHandler).toHaveBeenLastCalledWith(
      expect.objectContaining({ list: true, json: true, config: 'package.json' }),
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
      'node', 'lexaflow', 'adopt', '--locales', 'en,fr', '--config', 'tsconfig.json', '--dry',
    ])).rejects.toThrow('exit:0')

    expect(cliMocks.adoptHandler).toHaveBeenLastCalledWith(
      expect.objectContaining({ locales: 'en,fr', config: 'tsconfig.json', dry: true }),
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
      'node', 'lexaflow', 'lock', 'merge', 'main.lock.json=', 'shop.lock.json=shop', '--config', 'package.json', '--dry',
    ])).rejects.toThrow('exit:0')

    expect(cliMocks.lockMergeHandler).toHaveBeenLastCalledWith(expect.objectContaining({
      sources: ['main.lock.json=', 'shop.lock.json=shop'],
      config: 'package.json',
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
      'node', 'lexaflow', 'glossary', 'suggest', '--locales', 'es,fr', '--out', 'glossary.json', '--from-glossary', 'de', '--reference-mode', 'hint', '--max-cost', '0.5', '--dry',
    ])).rejects.toThrow('exit:0')

    expect(cliMocks.glossarySuggestHandler).toHaveBeenLastCalledWith(expect.objectContaining({
      locales: 'es,fr',
      out: 'glossary.json',
      fromGlossary: 'de',
      referenceMode: 'hint',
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

describe('config file resolution', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-cli-config-'))
  const file = (name: string) => {
    const path = join(dir, name)
    writeFileSync(path, 'export default {}\n')
    return path
  }
  const [globalFile, subFile, envFile] = [file('global.ts'), file('sub.ts'), file('env.ts')]

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  async function run(args: string[], env?: string): Promise<{ exit: string; options: unknown }> {
    vi.stubEnv('LEXAFLOW_CONFIG', env ?? '')
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })
    cliMocks.qaHandler.mockClear()
    cliMocks.translateHandler.mockClear()
    const error = await program.parseAsync(['node', 'lexaflow', ...args]).then(() => undefined, (reason: unknown) => reason)
    return { exit: error instanceof Error ? error.message : '', options: cliMocks.qaHandler.mock.lastCall?.[0] }
  }

  it('prefers the subcommand flag, then the global flag, then LEXAFLOW_CONFIG', async () => {
    expect((await run(['--config', globalFile, 'qa', '--config', subFile], envFile)).options).toMatchObject({ config: subFile })
    expect((await run(['--config', globalFile, 'qa'], envFile)).options).toMatchObject({ config: globalFile })
    expect((await run(['qa'], envFile)).options).toMatchObject({ config: envFile })
  })

  it('leaves the config unset for the default lookup', async () => {
    expect((await run(['qa'])).options).not.toHaveProperty('config')
  })

  it('exits 2 when an explicit config file does not exist', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const [args, env] of [[['qa', '--config', 'missing.ts']], [['--config', 'missing.ts', 'qa']], [['qa'], 'missing.ts']] as const) {
      const result = await run([...args], env)
      expect(result.exit).toBe('exit:2')
      expect(result.options).toBeUndefined()
    }
    expect(error).toHaveBeenCalledWith('Config file not found: missing.ts')
  })

  it('ignores a missing LEXAFLOW_CONFIG for commands without --config', async () => {
    cliMocks.initHandler.mockClear()
    expect((await run(['init'], 'missing.ts')).exit).toBe('exit:0')
    expect(cliMocks.initHandler).toHaveBeenCalledWith(expect.not.objectContaining({ config: expect.anything() }))
  })

  it('applies the global flag to the default translate command and nested commands', async () => {
    expect((await run(['--config', globalFile, '--dry'])).exit).toBe('exit:0')
    expect(cliMocks.translateHandler).toHaveBeenLastCalledWith(expect.objectContaining({ config: globalFile, dry: true }))
    expect((await run(['--config', globalFile, 'glossary', 'suggest', '--locales', 'es', '--out', 'g.json'])).exit).toBe('exit:0')
    expect(cliMocks.glossarySuggestHandler).toHaveBeenLastCalledWith(expect.objectContaining({ config: globalFile }))
  })
})

describe('review CLI', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('lists every option in --help', () => {
    const help = program.commands.find(command => command.name() === 'review')!.helpInformation()
    for (const option of ['--locales', '--keys', '--checks', '--baseline', '--dry', '--max-cost', '--json', '--non-interactive', '--config']) {
      expect(help).toContain(option)
    }
  })

  it('passes the options to the handler and exits with its code', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`)
    })
    await expect(program.parseAsync(['node', 'lexaflow', 'review', '--locales', 'fr', '--checks', 'leftover', '--dry'])).rejects.toThrow('exit:0')
    expect(cliMocks.reviewHandler).toHaveBeenCalledWith(expect.objectContaining({ locales: 'fr', checks: 'leftover', dry: true }))
  })
})
