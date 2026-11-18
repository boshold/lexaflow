import { BenchmarkFixtureSchema, HarnessLimitsSchema, type BenchmarkFixture, type HarnessLimits } from './schemas.ts'

export function assertOfflineTransport(fixture: BenchmarkFixture, transport: 'fake' | 'loopback' | 'hosted-api' | 'subscription'): void {
  BenchmarkFixtureSchema.parse(fixture)
  if (transport === 'hosted-api' || transport === 'subscription') throw new Error('COMPAT_LIVE_DENIED: deterministic harness forbids hosted and subscription transports')
}

export function assertDispatch(limits: HarnessLimits, requests: number, now = Date.now()): void {
  HarnessLimitsSchema.parse(limits)
  if (now >= limits.deadlineAt) throw new Error('COMPAT_DEADLINE: cell expired')
  if (!Number.isInteger(requests) || requests < 0 || requests >= limits.maxRequests) throw new Error('COMPAT_REQUEST_LIMIT: cell exhausted')
}
