import assert from 'node:assert/strict'
import { cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { currentNuxtConsumer, nuxtWorkspace } from './helpers/nuxt.ts'
import { consumerEnvironment, consumersRoot, runProcess } from './helpers/process.ts'

const scenarios = ['startup', 'coalesce', 'serialized-source-conflict', 'output-conflict', 'arrays', 'debounce-stop', 'cancel', 'partial-cancel', 'deadline', 'malformed-recovery', 'background-fatal']
const Outcome = z.object({ name: z.string(), requests: z.number().int().nonnegative(), maximumActive: z.number().int().nonnegative().max(1), active: z.literal(0), closedCount: z.number().int().nonnegative() })
const cases = join(nuxtWorkspace, '.cases/watch-control')

beforeAll(async () => {
  await currentNuxtConsumer()
  await rm(cases, { recursive: true, force: true })
  await mkdir(cases, { recursive: true })
})

describe('installed public watch control', () => {
  it.each(scenarios)('%s preserves truthful output and releases watcher handles', async name => {
    const root = join(cases, name)
    await mkdir(root)
    const probe = join(root, 'watch-probe.mjs')
    await cp(join(consumersRoot, 'helpers/watch-probe.mjs'), probe)
    const result = await runProcess(process.execPath, [probe, name], { cwd: root, env: await consumerEnvironment(nuxtWorkspace), timeoutMs: 20_000 })
    expect(result.code, result.stdout + result.stderr).toBe(0)
    const line = result.stdout.split('\n').find(value => value.startsWith('WATCH_RESULT='))
    assert.ok(line, result.stdout + result.stderr)
    expect(Outcome.parse(JSON.parse(line.slice('WATCH_RESULT='.length))).name).toBe(name)
  })
})
