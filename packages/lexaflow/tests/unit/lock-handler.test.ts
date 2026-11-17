import { describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ merge: vi.fn(async () => 3), factory: vi.fn() }))
vi.mock('../../src/cli/grouped-runtime.js', () => ({ createRuntimeHandlers: mocks.factory }))
import { lockMergeHandler, parseLockSource } from '../../src/cli/commands/lock.js'

describe('lock compatibility wrapper', () => {
  it('splits at the last equals sign and retains empty root namespaces', () => {
    expect(parseLockSource('a=b.json=shop')).toEqual({ file: 'a=b.json', namespace: 'shop' })
    expect(parseLockSource('a.json=')).toEqual({ file: 'a.json', namespace: '' })
    expect(parseLockSource('a.json')).toBeUndefined()
    expect(parseLockSource('=shop')).toBeUndefined()
  })
  it('passes options and JSON to grouped merge and returns its persistence status', async () => {
    mocks.factory.mockReturnValue({ merge: mocks.merge })
    const options = { sources: ['a=b.json=', 'other.json=shop'], json: true, dry: true }
    expect(await lockMergeHandler(options)).toBe(3)
    expect(mocks.factory).toHaveBeenCalledWith({ json: true })
    expect(mocks.merge).toHaveBeenCalledWith(options)
  })
})
