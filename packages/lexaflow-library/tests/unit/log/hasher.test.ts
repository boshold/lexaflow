import { describe, it, expect } from 'vitest'
import { hash } from '../../../src/lock/hasher.js'

describe('hasher', () => {
  it('produces consistent output for same input', () => {
    const result1 = hash('hello')
    const result2 = hash('hello')
    expect(result1).toBe(result2)
    expect(result1).toMatch(/^[a-f0-9]{12}$/)
  })

  it('produces different output for different input', () => {
    const result1 = hash('hello')
    const result2 = hash('world')
    expect(result1).not.toBe(result2)
  })
})
