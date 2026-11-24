import assert from 'node:assert/strict'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { assertInstalledProduct, currentConsumers, externalGraphHash, hash, prepareLock } from './packages.ts'
import { consumersRoot, runProcess, setupEnvironment, workRoot } from './process.ts'
import { prepareNuxtServiceTools } from './nuxt-services.ts'

export const nuxtWorkspace = join(workRoot, 'nuxt')
export const nuxtTemplate = join(consumersRoot, 'nuxt')
const Evidence = z.object({ externalGraphHash: z.string(), lockHash: z.string(), templateHashes: z.record(z.string(), z.string()) })
const templateFiles = ['package.json', 'pnpm-workspace.yaml', 'nuxt.config.ts', 'lexaflow.config.ts', 'fixture-data.mjs', 'lifecycle-adapter.mjs', 'lifecycle-probe.mjs', 'parser-oracle.mjs', 'graph-probe.mjs', 'i18n/i18n.config.ts', 'app/pages/index.vue', 'i18n/source/common.de.json5', 'i18n/source/workshop.de.json5', 'i18n/source/account.de.json5']

export async function prepareNuxtConsumer(): Promise<void> {
  await prepareNuxtServiceTools()
  const setup = await currentConsumers()
  await mkdir(nuxtWorkspace, { recursive: true })
  await cp(join(consumersRoot, 'isolation.mjs'), join(nuxtWorkspace, 'isolation.mjs'))
  const templateHashes: Record<string, string> = {}
  for (const file of templateFiles) {
    const target = join(nuxtWorkspace, file)
    await mkdir(join(target, '..'), { recursive: true })
    await cp(join(nuxtTemplate, file), target)
    templateHashes[file] = hash(await readFile(target))
  }
  await writeFile(join(nuxtWorkspace, '.npmrc'), 'registry=https://registry.npmjs.org/\n@bosdev:registry=https://registry.npmjs.org/\nmanage-package-manager-versions=false\n')
  const baseline = await readFile(join(nuxtTemplate, 'pnpm-lock.yaml'), 'utf8')
  await writeFile(join(nuxtWorkspace, 'pnpm-lock.yaml'), prepareLock(baseline, setup.artifacts))
  const installed = await runProcess('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--store-dir', join(workRoot, 'store')], { cwd: nuxtWorkspace, env: setupEnvironment(), timeoutMs: 240_000 })
  assert.equal(installed.code, 0, installed.stderr)
  const finalLock = await readFile(join(nuxtWorkspace, 'pnpm-lock.yaml'), 'utf8')
  assert.equal(externalGraphHash(finalLock), externalGraphHash(baseline))
  await writeFile(join(nuxtWorkspace, 'setup-evidence.json'), JSON.stringify({ externalGraphHash: externalGraphHash(finalLock), lockHash: hash(finalLock), templateHashes }, null, 2))
}

export async function currentNuxtConsumer(): Promise<void> {
  const setup = await currentConsumers()
  for (const artifact of setup.artifacts.filter(item => item.name.startsWith('@bosdev/lexaflow'))) {
    await assertInstalledProduct(join(nuxtWorkspace, 'node_modules', artifact.name), artifact, nuxtWorkspace)
  }
  const evidence = Evidence.parse(JSON.parse(await readFile(join(nuxtWorkspace, 'setup-evidence.json'), 'utf8')))
  const lock = await readFile(join(nuxtWorkspace, 'pnpm-lock.yaml'), 'utf8')
  assert.equal(hash(lock), evidence.lockHash)
  assert.equal(externalGraphHash(lock), externalGraphHash(await readFile(join(nuxtTemplate, 'pnpm-lock.yaml'), 'utf8')))
  for (const file of templateFiles) {
    assert.equal(hash(await readFile(join(nuxtTemplate, file))), evidence.templateHashes[file], `Stale Nuxt fixture ${file}; prepare it again`)
    assert.equal(hash(await readFile(join(nuxtWorkspace, file))), evidence.templateHashes[file], `Modified installed Nuxt fixture ${file}`)
  }
}
