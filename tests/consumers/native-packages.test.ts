import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { assertNativeConsumer } from './helpers/native.ts'
import { inside } from './helpers/network.ts'
import { assertInstalledProduct, currentConsumers, type SetupEvidence } from './helpers/packages.ts'
import { consumerEnvironment, runProcess, workRoot } from './helpers/process.ts'

const IdentitySchema = z.object({
  direct: z.record(z.string(), z.object({ directory: z.string() })),
  edges: z.array(z.object({ directory: z.string() })),
  peers: z.record(z.string(), z.string().nullable()),
})
const ObservationSchema = z.object({
  engineFormat: z.string(), adapterFormat: z.string(), mode: z.string(), pids: z.array(z.number().int().positive()),
  survivorsAtSettlement: z.array(z.number()), settlement: z.string(), settledAt: z.number(), deadlineAt: z.number(), shutdownTimeoutMs: z.number(),
  settlementAfterTriggerMs: z.number(), physicalExitLagMs: z.number(), allExitedBeforeEmergencyCleanup: z.boolean(),
  emergencyCleanupUsed: z.boolean(), termObserved: z.boolean(), durableReceiptPreserved: z.boolean(), noLateDispatchOrMutation: z.boolean(),
  result: z.object({ translated: z.number(), pending: z.number(), failed: z.number(), cancelled: z.boolean().optional(), deadlineExceeded: z.boolean().optional() }).passthrough(),
  requestDeadlines: z.array(z.number()),
})
let setup: SetupEvidence
let workspace: string
const projects: string[] = []
const observations: z.infer<typeof ObservationSchema>[] = []

async function cleanupOwned(project: string): Promise<boolean> {
  let pids: number[]
  try { pids = z.array(z.number().int().positive()).parse(JSON.parse(await readFile(join(project, 'owned-pids.json'), 'utf8'))) }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false; throw error }
  let used = false
  for (const pid of pids) {
    try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); used = true }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error }
    const deadlineAt = Date.now() + 1_000
    for (;;) {
      try { process.kill(pid, 0) }
      catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ESRCH') break; throw error }
      if (Date.now() >= deadlineAt) throw new Error('Owned native fixture did not exit')
      await new Promise<void>(resolveTick => setTimeout(resolveTick, 5))
    }
  }
  return used
}

beforeAll(async () => {
  setup = await currentConsumers()
  workspace = await assertNativeConsumer(setup.native)
  const result = await runProcess(process.execPath, [join(workspace, 'programs/identity.mjs')], { cwd: workspace, env: await consumerEnvironment(workspace) })
  expect(result.code, result.stderr).toBe(0)
  const identity = IdentitySchema.parse(JSON.parse(result.stdout))
  for (const [name, value] of Object.entries(identity.direct)) {
    const artifact = setup.artifacts.find(artifact => artifact.name === name)
    if (artifact === undefined) throw new Error('Missing native-consumer product artifact')
    await assertInstalledProduct(value.directory, artifact, workspace)
  }
  for (const edge of identity.edges) expect(edge.directory).toBe(identity.direct['@bosdev/lexaflow-library']?.directory)
  expect(identity.peers['@openai/codex-sdk']).toBe(join(workspace, setup.native.sdkDirectory, 'dist/index.js'))
  for (const peer of Object.values(identity.peers)) { expect(peer).not.toBeNull(); if (peer !== null) expect(inside(workspace, peer)).toBe(true) }
})
afterAll(async () => {
  await writeFile(join(workRoot, 'native-execution-evidence.json'), `${JSON.stringify({ node: process.version, native: setup?.native, observations }, null, 2)}\n`)
  for (const project of projects) { await cleanupOwned(project); await rm(project, { recursive: true, force: true }) }
})

describe('installed actual-SDK native cleanup across module formats', () => {
  it.each([['esm', 'esm', 'cancel'], ['cjs', 'cjs', 'cancel'], ['esm', 'cjs', 'cancel'], ['cjs', 'esm', 'cancel'], ['esm', 'cjs', 'deadline'], ['cjs', 'esm', 'deadline']])('awaits native exit for %s engine/%s adapter/%s', async (engineFormat, adapterFormat, mode) => {
    await mkdir(join(workspace, 'projects'), { recursive: true })
    const project = await mkdtemp(join(workspace, 'projects', 'native-'))
    projects.push(project)
    let cleanupUsed = false
    try {
      const result = await runProcess(process.execPath, [join(workspace, 'programs/native-control.mjs'), engineFormat, adapterFormat, mode, join(workspace, `${setup.native.companion}.control.json`)], { cwd: project, env: await consumerEnvironment(workspace), timeoutMs: 30_000 })
      expect(result.code, result.stderr || result.stdout).toBe(0)
      const observation = ObservationSchema.parse(JSON.parse(result.stdout))
      observations.push(observation)
      expect(observation.survivorsAtSettlement).toEqual([])
      expect(observation.pids).toHaveLength(5)
      expect(observation.settlement).toBe('resolved')
      expect(observation).toMatchObject({ allExitedBeforeEmergencyCleanup: true, emergencyCleanupUsed: false, termObserved: true, durableReceiptPreserved: true, noLateDispatchOrMutation: true, shutdownTimeoutMs: 600, result: { translated: 1, pending: 1, failed: 0 } })
      expect(mode === 'cancel' ? observation.result.cancelled : observation.result.deadlineExceeded).toBe(true)
      expect(observation.requestDeadlines).toEqual([observation.deadlineAt, observation.deadlineAt])
      if (mode === 'cancel') expect(observation.settlementAfterTriggerMs).toBeLessThan(1_800)
      else expect(observation.settledAt).toBeLessThan(observation.deadlineAt + 1_800)
    } finally { cleanupUsed = await cleanupOwned(project) }
    expect(cleanupUsed).toBe(false)
  })
})
