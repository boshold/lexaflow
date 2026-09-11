import { describe, it, expect } from 'vitest'
import { createLogger, setLogLevel } from '../../../src/utils/logger.js'

describe('createLogger', () => {
  it('returns a consola instance with tag', () => {
    const logger = createLogger('test-tag')
    expect(logger).toBeDefined()
    expect(logger.log).toBeTypeOf('function')
    expect(logger.info).toBeTypeOf('function')
    expect(logger.warn).toBeTypeOf('function')
    expect(logger.error).toBeTypeOf('function')
    expect(logger.debug).toBeTypeOf('function')
  })

  it('creates distinct instances for different tags', () => {
    const logger1 = createLogger('tag-1')
    const logger2 = createLogger('tag-2')
    expect(logger1).not.toBe(logger2)
  })

  it('updates existing tagged loggers', () => {
    const logger = createLogger('existing')
    setLogLevel(4)
    expect(logger.level).toBe(4)
    setLogLevel(3)
  })
})
