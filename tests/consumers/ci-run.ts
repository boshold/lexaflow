import assert from 'node:assert/strict'
import { appendFile, copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { release } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { redactDiagnostic, repositoryRoot, workRoot } from './helpers/process.ts'

const evidence = join(repositoryRoot, 'tests/consumers/evidence')
await rm(evidence, { recursive: true, force: true })
await mkdir(evidence, { recursive: true })
await mkdir(workRoot, { recursive: true })
for (const file of ['consumer.log', 'ci-recipes-evidence.json', 'nuxt-service-status.log', 'nuxt-dev-service.log', 'nuxt-ssr-service.log', 'nuxt-TestRunner-daemon.log', 'nuxt/build.log', 'nuxt/browser-build.log']) await rm(join(workRoot, file), { force: true })
let failure: unknown
try {
  const [major = 0, minor = 0, patch = 0] = process.versions.node.split('.').map(Number)
  assert.ok((major === 22 && (minor > 22 || (minor === 22 && patch >= 0))) || (major === 24 && minor >= 11) || major >= 26, 'Node must satisfy declared package engine bounds')
  const manifests = ['package.json', 'packages/lexaflow/package.json', 'packages/lexaflow-library/package.json', 'packages/lexaflow-nuxt/package.json']
  for (const manifest of manifests) {
    const value = z.object({ engines: z.object({ node: z.literal('^22.22.0 || ^24.11.0 || >=26.0.0') }) }).parse(JSON.parse(await readFile(join(repositoryRoot, manifest), 'utf8')))
    assert.ok(value.engines.node)
  }
  await writeFile(join(evidence, 'environment.json'), JSON.stringify({ node: process.version, platform: process.platform, architecture: process.arch, kernel: release(), engines: '^22.22.0 || ^24.11.0 || >=26.0.0' }, null, 2))
  await import('./nuxt/run.ts')
} catch (error) {
  failure = error
  const message = redactDiagnostic(String(error)).slice(0, 2048)
  await writeFile(join(evidence, 'runner-error.log'), message)
  await appendFile(join(workRoot, 'consumer.log'), `\n${message}\n`, { mode: 0o600 })
} finally {
  for (const file of await readdir(workRoot)) {
    if (/^(?:browser-setup|setup-evidence|ci-recipes-evidence)\.json$|^(?:nuxt-.*|consumer)\.log$/.test(file)) await copyFile(join(workRoot, file), join(evidence, file))
  }
  for (const file of ['browser-build.log', 'build.log']) {
    try { await copyFile(join(workRoot, 'nuxt', file), join(evidence, file)) }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
  }
}
if (failure !== undefined) throw failure
