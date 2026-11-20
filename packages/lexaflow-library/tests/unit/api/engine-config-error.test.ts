import { describe, expect, it } from 'vitest'
import { createLoadedEngine } from '../../../src/api/engine.js'
import { ConfigError } from '../../../src/core/errors.js'
import { buildDefaultConfig } from '../../../src/config/defaults.js'

describe('createLoadedEngine config validation', () => {
  it('throws a ConfigError with field paths instead of a raw ZodError', () => {
    const config = { ...buildDefaultConfig(), targetLocales: ['de'], output: { ...buildDefaultConfig().output, indent: -1 } }
    let thrown: unknown
    try { createLoadedEngine({ config, cwd: process.cwd(), configFiles: [] }) } catch (error) { thrown = error }
    expect(thrown).toBeInstanceOf(ConfigError)
    expect(thrown).toMatchObject({ message: expect.stringMatching(/^Invalid lexaflow config:\n {2}- output\.indent: /) })
  })
})
