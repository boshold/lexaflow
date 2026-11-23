import { describe, expect, it } from 'vitest'
import * as library from '../../src/index.js'

describe('public API', () => {
  it('exports exactly the supported runtime names', () => {
    expect(Object.keys(library).sort()).toMatchSnapshot()
  })
})
