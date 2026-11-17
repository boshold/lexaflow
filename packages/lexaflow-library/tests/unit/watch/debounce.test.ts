import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createDebounce } from '../../../src/watch/debounce.js'

describe('createDebounce', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('calls function after delay', () => {
    const fn = vi.fn()
    const debounce = createDebounce(500)

    debounce(fn)
    expect(fn).not.toHaveBeenCalled()

    vi.advanceTimersByTime(500)
    expect(fn).toHaveBeenCalledOnce()
  })

  it('rapid changes result in single call', () => {
    const fn = vi.fn()
    const debounce = createDebounce(500)

    debounce(fn)
    debounce(fn)
    debounce(fn)
    debounce(fn)
    debounce(fn)

    vi.advanceTimersByTime(500)
    expect(fn).toHaveBeenCalledOnce()
  })

  it('resets timer on each call', () => {
    const fn = vi.fn()
    const debounce = createDebounce(500)

    debounce(fn)
    vi.advanceTimersByTime(300)
    expect(fn).not.toHaveBeenCalled()

    debounce(fn)
    vi.advanceTimersByTime(300)
    expect(fn).not.toHaveBeenCalled()

    vi.advanceTimersByTime(200)
    expect(fn).toHaveBeenCalledOnce()
  })

  it('supports custom delay value', () => {
    const fn = vi.fn()
    const debounce = createDebounce(100)

    debounce(fn)
    vi.advanceTimersByTime(99)
    expect(fn).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(fn).toHaveBeenCalledOnce()
  })

  it('calls latest function when replaced', () => {
    const fn1 = vi.fn()
    const fn2 = vi.fn()
    const debounce = createDebounce(500)

    debounce(fn1)
    debounce(fn2)

    vi.advanceTimersByTime(500)
    expect(fn1).not.toHaveBeenCalled()
    expect(fn2).toHaveBeenCalledOnce()
  })

  it('allows subsequent calls after first fires', () => {
    const fn = vi.fn()
    const debounce = createDebounce(200)

    debounce(fn)
    vi.advanceTimersByTime(200)
    expect(fn).toHaveBeenCalledOnce()

    debounce(fn)
    vi.advanceTimersByTime(200)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('cancels pending callbacks and remains reusable', () => {
    const debounce = createDebounce(50)
    const callback = vi.fn()
    debounce(callback)
    debounce.cancel()
    vi.runAllTimers()
    expect(callback).not.toHaveBeenCalled()
    debounce(callback)
    vi.runAllTimers()
    expect(callback).toHaveBeenCalledOnce()
  })
})
