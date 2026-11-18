import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { requireLiveOptIn, reservationFor, type InvocationPlan } from './live-policy.ts'

const plan: InvocationPlan = { invocationId: 'policy-call', runId: 'policy-run', cellId: 'policy-cell', tool: 'lexaflow', purpose: 'generation', provider: 'anthropic', model: 'fake-model', billing: 'paid', liveCallsAllowed: true, sdkRetries: 0, maxInputTokens: 1000, maxOutputTokens: 2000, outputBoundSupported: true, pricing: { version: 'fake-price-v1', inputUsdPerMillion: 2, outputUsdPerMillion: 8 } }
it('requires explicit allowance, known pricing, enforceable bounds and disabled SDK retries', () => {
  expect(reservationFor(plan)).toEqual({ reservedUsd: 0.018, pricingVersion: 'fake-price-v1' })
  expect(() => reservationFor({ ...plan, liveCallsAllowed: false })).toThrow('LIVE_VALIDATION_DENIED')
  expect(() => reservationFor({ ...plan, pricing: null })).toThrow('LIVE_PRICING_UNKNOWN')
  expect(() => reservationFor({ ...plan, maxInputTokens: undefined })).toThrow('LIVE_RESERVATION_UNBOUNDED')
  expect(() => reservationFor({ ...plan, maxOutputTokens: undefined })).toThrow('LIVE_RESERVATION_UNBOUNDED')
  expect(() => reservationFor({ ...plan, outputBoundSupported: false })).toThrow('LIVE_OUTPUT_BOUND_UNSUPPORTED')
  expect(() => reservationFor({ ...plan, sdkRetries: 2 })).toThrow('LIVE_SDK_RETRIES_UNACCOUNTED')
})
it('reserves zero API dollars for subscriptions but still rejects unsupported requested limits', () => {
  expect(reservationFor({ ...plan, billing: 'subscription', pricing: null, maxOutputTokens: undefined, outputBoundSupported: false })).toEqual({ reservedUsd: 0, pricingVersion: null })
  expect(() => reservationFor({ ...plan, billing: 'subscription', pricing: null, outputBoundSupported: false })).toThrow('LIVE_OUTPUT_BOUND_UNSUPPORTED')
  expect(() => reservationFor({ ...plan, billing: 'subscription', liveCallsAllowed: false })).toThrow('LIVE_VALIDATION_DENIED')
})
it('does not infer approval from credentials or subscription flags', () => {
  expect(() => requireLiveOptIn({ ANTHROPIC_API_KEY: 'sentinel', LEXAFLOW_LIVE_SUBSCRIPTION: 'claude-code,codex' })).toThrow('LIVE_VALIDATION_DENIED')
  expect(() => requireLiveOptIn({ LEXAFLOW_LIVE_VALIDATION: 'approve-shared-20-usd' })).not.toThrow()
})
it.each([undefined, 'approve-shared-20-usd'])('refuses live configuration without frozen corpus approval and dispatch even with approval=%s', async approval => {
  const result = await new Promise<{ code: number | null; text: string }>((done, reject) => {
    const child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', 'tests/compat/vitest.live.config.ts'], { cwd: resolve('.'), env: { PATH: process.env.PATH, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent("import { Socket } from 'node:net'; const deny = () => { process.stderr.write('LIVE_DISPATCH_ATTEMPTED'); throw new Error('LIVE_SENTINEL_DENIED') }; Socket.prototype.connect = deny; globalThis.fetch = deny")}`, ANTHROPIC_API_KEY: 'sentinel-never-dispatch', LEXAFLOW_LIVE_VALIDATION: approval, CI: 'true', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
    let text = ''; child.stdout.on('data', chunk => { text += String(chunk) }); child.stderr.on('data', chunk => { text += String(chunk) })
    child.once('error', reject); child.once('close', code => done({ code, text }))
  })
  expect(result.code).not.toBe(0)
  expect(result.text).toContain(approval === undefined ? 'LIVE_VALIDATION_DENIED' : 'LIVE_CORPUS_APPROVAL_REQUIRED')
  expect(result.text).not.toContain('sentinel-never-dispatch')
  expect(result.text).not.toContain('LIVE_DISPATCH_ATTEMPTED')
})
