import { describe, expect, it, vi } from 'vitest'
import type { GroupExecutionControl } from '@bosdev/lexaflow-library'
import type { TranslateCliOptions } from '../../src/options.js'
const mocks = vi.hoisted(() => ({ handler: vi.fn(async () => 3), factory: vi.fn<(options: { json?: boolean; executionControl?: GroupExecutionControl }) => unknown>() }))
vi.mock('../../src/cli/grouped-runtime.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/cli/grouped-runtime.js')>(),
  createRuntimeHandlers: mocks.factory,
}))
import { translateHandler } from '../../src/cli/commands/translate.js'

describe('translate compatibility wrapper', () => {
  it('binds the grouped runtime and preserves options, JSON and exit status', async () => {
    mocks.factory.mockReturnValue({ translate: mocks.handler })
    const options: TranslateCliOptions = { json: true, dry: true, mode: 'missing' }
    expect(await translateHandler(options)).toBe(3)
    expect(mocks.factory).toHaveBeenCalledWith({ json: true, executionControl: { signal: expect.any(AbortSignal) } })
    expect(mocks.handler).toHaveBeenCalledWith(options)
  })
  it('keeps SIGINT ownership until a compatibility watch handler settles', async () => {
    const before = process.listenerCount('SIGINT')
    const started = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<number>()
    mocks.handler.mockImplementationOnce(async () => { started.resolve(); return finished.promise })
    mocks.factory.mockReturnValue({ translate: mocks.handler })
    const running = translateHandler({ watch: true })
    await started.promise
    expect(process.listenerCount('SIGINT')).toBe(before + 1)
    const control = mocks.factory.mock.lastCall?.[0].executionControl
    if (control?.signal === undefined) throw new Error('Control signal missing')
    process.emit('SIGINT')
    expect(control.signal.aborted).toBe(true)
    finished.resolve(130)
    expect(await running).toBe(130)
    expect(process.listenerCount('SIGINT')).toBe(before)
  })
})
