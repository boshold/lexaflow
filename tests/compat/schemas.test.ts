import { describe, expect, it } from 'vitest'
import { assertDispatch, assertOfflineTransport } from './network-guard.ts'
import { BenchmarkFixtureSchema, BenchmarkResultSchema, HarnessLimitsSchema, RuntimeCaseSchema } from './schemas.ts'

const fixture = BenchmarkFixtureSchema.parse({ fixtureId: 'negative', category: 'failure', sourceLocale: 'de', targetLocale: 'en', expectedRuntimeCases: [], compatibility: 'adapter', liveCallsAllowed: false })
describe('comparison contracts and admission', () => {
  it('retains array indexes separately from numeric object keys', () => {
    const parsed = RuntimeCaseSchema.parse({ api: 'tm-rt', key: 'steps', resourcePath: [1, '0'], arguments: {}, expected: 'Value' })
    expect(parsed.resourcePath).toEqual([1, '0'])
    expect(RuntimeCaseSchema.safeParse({ ...parsed, resourcePath: undefined }).success).toBe(false)
    expect(RuntimeCaseSchema.safeParse({ ...parsed, api: 't' }).success).toBe(false)
    expect(RuntimeCaseSchema.safeParse({ ...parsed, resourcePath: [-1] }).success).toBe(false)
  })
  it('refuses expired or exhausted cells and unsupported malformed bounds', () => {
    const limits = HarnessLimitsSchema.parse({ maxRequests: 20, deadlineAt: 1000 })
    expect(() => assertDispatch(limits, 0, 999)).not.toThrow()
    expect(() => assertDispatch(limits, 20, 999)).toThrow('REQUEST_LIMIT')
    expect(() => assertDispatch(limits, 0, 1000)).toThrow('DEADLINE')
    expect(HarnessLimitsSchema.safeParse({ maxRequests: 21, deadlineAt: 1000 }).success).toBe(false)
  })
  it('never permits hosted API or zero-dollar subscriptions in deterministic mode', () => {
    for (const liveCallsAllowed of [false, true]) {
      expect(() => assertOfflineTransport({ ...fixture, liveCallsAllowed }, 'hosted-api')).toThrow('LIVE_DENIED')
      expect(() => assertOfflineTransport({ ...fixture, liveCallsAllowed }, 'subscription')).toThrow('LIVE_DENIED')
    }
    expect(() => assertOfflineTransport(fixture, 'loopback')).not.toThrow()
  })
  it('refuses fake scores, absolute evidence paths and passing unsupported results', () => {
    const base = { fixtureId: 'negative', tool: 'lexaflow', version: '0.7.0', provider: null, model: null, reviewProvider: null, reviewModel: null, locale: 'en', outcome: 'unsupported', reason: 'Not equivalent', durationMs: 0, inputTokens: null, outputTokens: null, costUsd: null, paidEquivalentUsd: null, billing: null, artifacts: ['tests/compat/artifacts/negative.json'], structuralPass: null, runtimePass: null, assessmentIds: [], activeAssessmentId: null, qualityScores: null }
    expect(BenchmarkResultSchema.parse(base).outcome).toBe('unsupported')
    expect(BenchmarkResultSchema.safeParse({ ...base, structuralPass: true }).success).toBe(false)
    expect(BenchmarkResultSchema.safeParse({ ...base, artifacts: ['/tmp/evidence.json'] }).success).toBe(false)
    expect(BenchmarkResultSchema.safeParse({ ...base, qualityScores: { meaning: 5, terminology: 5, naturalness: 5 } }).success).toBe(false)
  })
})
