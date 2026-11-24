import { cp, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { currentConsumers } from './helpers/packages.ts'
import { consumerEnvironment, consumersRoot, runProcess, workRoot } from './helpers/process.ts'

it('upgrades an adopted catalog and a stale machine translation from published 0.10.1', async () => {
  await currentConsumers()
  const workspace = join(workRoot, 'api')
  const cwd = await mkdtemp(join(workspace, 'upgrade-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  await cp(join(consumersRoot, 'fixtures', 'upgrade-0.10.1'), cwd, { recursive: true })
  const result = await runProcess(process.execPath, [join(workspace, 'programs/upgrade.mjs')], {
    cwd, env: await consumerEnvironment(workspace),
  })
  expect(result.code, result.stderr || result.stdout).toBe(0)
})
