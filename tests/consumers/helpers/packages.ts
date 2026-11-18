import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { parseAllDocuments } from 'yaml'
import { z } from 'zod'
import { inside } from './network.ts'
import { NativeConsumerSchema, prepareNativeConsumer } from './native.ts'
import { consumersRoot, repositoryRoot, runProcess, setupEnvironment, workRoot } from './process.ts'

export const consumerNames = ['api', 'subscriptions'] as const
export type ConsumerName = typeof consumerNames[number]
const packageSpecs = [
  { name: '@bosdev/lexaflow-library', directory: 'packages/lexaflow-library', artifact: 'library' },
  { name: '@bosdev/lexaflow', directory: 'packages/lexaflow', artifact: 'cli' },
  { name: '@bosdev/lexaflow-nuxt', directory: 'packages/lexaflow-nuxt', artifact: 'nuxt' },
  { name: '@anthropic-ai/claude-agent-sdk', directory: 'tests/consumers/fixtures/stubs/claude', artifact: 'claude' },
  { name: '@openai/codex-sdk', directory: 'tests/consumers/fixtures/stubs/codex', artifact: 'codex' },
  { name: '@openai/codex', directory: 'tests/consumers/fixtures/stubs/codex-native', artifact: 'codex-native' },
]
const ManifestSchema = z.object({ name: z.string(), version: z.string(), engines: z.object({ node: z.string() }).optional() }).passthrough()
export const ArtifactSchema = z.object({ name: z.string(), version: z.string(), artifact: z.string(), sha256: z.string(), integrity: z.string(), manifest: z.record(z.string(), z.unknown()), sourceHash: z.string(), files: z.record(z.string(), z.string()) })
export const SetupEvidenceSchema = z.object({ node: z.string(), artifacts: z.array(ArtifactSchema), native: NativeConsumerSchema, fixtures: z.record(z.string(), z.object({ externalGraphHash: z.string(), lockHash: z.string() })) })
export type SetupEvidence = z.infer<typeof SetupEvidenceSchema>

export function hash(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex') }
export async function readJson(path: string): Promise<unknown> { return JSON.parse(await readFile(path, 'utf8')) }

async function fileHashes(directory: string, prefix = ''): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {}
  for (const entry of (await readdir(join(directory, prefix), { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(prefix, entry.name)
    if (entry.isDirectory()) Object.assign(hashes, await fileHashes(directory, path))
    else if (entry.isFile()) hashes[path] = hash(await readFile(join(directory, path)))
  }
  return hashes
}

async function sourceIdentity(directory: string, product: boolean): Promise<{ sourceHash: string; files: Record<string, string> }> {
  const manifest = await readFile(join(directory, 'package.json'), 'utf8')
  const files = product ? await fileHashes(join(directory, 'dist')) : await fileHashes(directory)
  const sources = product ? await fileHashes(join(directory, 'src')) : {}
  const buildConfig = product ? await readFile(join(directory, 'tsdown.config.ts'), 'utf8') : ''
  return { sourceHash: hash(JSON.stringify({ manifest, files, sources, buildConfig })), files }
}

function appDocument(text: string) {
  const documents = parseAllDocuments(text)
  for (const document of documents) if (document.errors.length > 0) throw new Error(`Invalid fixture lock: ${document.errors[0]?.message}`)
  const application = documents.at(-1)
  if (application === undefined || application.get('lockfileVersion') === undefined) throw new Error('Fixture lock has no application document')
  return { documents, application }
}

function graphWithoutLocalIntegrity(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(graphWithoutLocalIntegrity)
  if (value === null || typeof value !== 'object') return value
  const record = z.record(z.string(), z.unknown()).parse(value)
  const local = typeof record.tarball === 'string' && record.tarball.startsWith('file:../artifacts/')
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, local && key === 'integrity' ? '<current-local-artifact>' : graphWithoutLocalIntegrity(entry)]))
}

export function externalGraphHash(lock: string): string {
  return hash(JSON.stringify(graphWithoutLocalIntegrity(appDocument(lock).application.toJSON())))
}

export function prepareLock(lock: string, artifacts: z.infer<typeof ArtifactSchema>[]): string {
  const { documents, application } = appDocument(lock)
  const packages = z.object({ packages: z.record(z.string(), z.unknown()) }).parse(application.toJSON()).packages
  let updated = 0
  for (const [key, value] of Object.entries(packages)) {
    const record = z.record(z.string(), z.unknown()).parse(value)
    const resolution = z.record(z.string(), z.unknown()).safeParse(record.resolution)
    if (!resolution.success || typeof resolution.data.tarball !== 'string') continue
    const artifact = artifacts.find(item => resolution.data.tarball === `file:../artifacts/${item.artifact}.tgz`)
    if (artifact === undefined) continue
    application.setIn(['packages', key, 'resolution', 'integrity'], artifact.integrity)
    updated++
  }
  assert.ok(updated >= 3, 'Fixture lock must resolve all three product tarballs')
  const prepared = documents.map(document => document.toString()).join('')
  assert.equal(externalGraphHash(prepared), externalGraphHash(lock), 'Local artifact refresh changed external fixture resolution')
  return prepared
}

async function packArtifacts(): Promise<z.infer<typeof ArtifactSchema>[]> {
  const artifactsDirectory = join(workRoot, 'artifacts')
  await mkdir(artifactsDirectory, { recursive: true })
  const artifacts: z.infer<typeof ArtifactSchema>[] = []
  for (const spec of packageSpecs) {
    const directory = join(repositoryRoot, spec.directory)
    const manifest = ManifestSchema.parse(await readJson(join(directory, 'package.json')))
    assert.equal(manifest.name, spec.name)
    const packed = await runProcess('pnpm', ['pack', '--pack-destination', artifactsDirectory], { cwd: directory, env: setupEnvironment(), timeoutMs: 120_000 })
    assert.equal(packed.code, 0, `Packing ${spec.name} failed:\n${packed.stderr}`)
    const packedName = `${spec.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`
    const packedPath = join(artifactsDirectory, packedName)
    const bytes = await readFile(packedPath)
    const extracted = await runProcess('tar', ['-xOf', packedPath, 'package/package.json'], { cwd: directory, env: setupEnvironment() })
    assert.equal(extracted.code, 0, 'Cannot read packed package manifest')
    const packedManifest = z.record(z.string(), z.unknown()).parse(JSON.parse(extracted.stdout))
    await writeFile(join(artifactsDirectory, `${spec.artifact}.tgz`), bytes)
    await rm(packedPath)
    const identity = await sourceIdentity(directory, spec.artifact === 'library' || spec.artifact === 'cli' || spec.artifact === 'nuxt')
    artifacts.push({ name: spec.name, version: manifest.version, artifact: spec.artifact, sha256: hash(bytes), integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, manifest: packedManifest, ...identity })
  }
  return artifacts
}

export async function prepareConsumers(): Promise<SetupEvidence> {
  await mkdir(workRoot, { recursive: true })
  await mkdir(join(workRoot, 'setup-home'), { recursive: true })
  const artifacts = await packArtifacts()
  const fixtures: SetupEvidence['fixtures'] = {}
  for (const name of consumerNames) {
    const template = join(consumersRoot, 'fixtures', name)
    const workspace = join(workRoot, name)
    await mkdir(workspace, { recursive: true })
    await cp(join(template, 'package.json'), join(workspace, 'package.json'))
    await cp(join(template, 'pnpm-workspace.yaml'), join(workspace, 'pnpm-workspace.yaml'))
    await writeFile(join(workspace, '.npmrc'), 'registry=https://registry.npmjs.org/\n@bosdev:registry=https://registry.npmjs.org/\nmanage-package-manager-versions=false\n')
    await cp(join(consumersRoot, 'programs'), join(workspace, 'programs'), { recursive: true })
    await cp(join(consumersRoot, 'isolation.mjs'), join(workspace, 'isolation.mjs'))
    const baseline = await readFile(join(template, 'pnpm-lock.yaml'), 'utf8')
    const prepared = prepareLock(baseline, artifacts)
    await writeFile(join(workspace, 'pnpm-lock.yaml'), prepared)
    const result = await runProcess('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--store-dir', join(workRoot, 'store')], { cwd: workspace, env: setupEnvironment(), timeoutMs: 240_000 })
    assert.equal(result.code, 0, `Frozen fixture install failed:\n${result.stdout}\n${result.stderr}`)
    const installedLock = await readFile(join(workspace, 'pnpm-lock.yaml'), 'utf8')
    assert.equal(externalGraphHash(installedLock), externalGraphHash(baseline), 'Frozen install changed external fixture graph')
    fixtures[name] = { externalGraphHash: externalGraphHash(baseline), lockHash: hash(installedLock) }
  }
  const native = await prepareNativeConsumer()
  const evidence = { node: process.version, artifacts, fixtures, native }
  await writeFile(join(workRoot, 'setup-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  return evidence
}

export async function currentConsumers(): Promise<SetupEvidence> {
  const evidence = SetupEvidenceSchema.parse(await readJson(join(workRoot, 'setup-evidence.json')))
  for (const spec of packageSpecs) {
    const artifact = evidence.artifacts.find(item => item.name === spec.name)
    assert.ok(artifact, `Missing packed artifact ${spec.name}`)
    const identity = await sourceIdentity(join(repositoryRoot, spec.directory), ['library', 'cli', 'nuxt'].includes(spec.artifact))
    assert.equal(artifact.sourceHash, identity.sourceHash, `Stale ${spec.name}: run pnpm test:consumer:setup after building`)
    assert.equal(hash(await readFile(join(workRoot, 'artifacts', `${spec.artifact}.tgz`))), artifact.sha256)
  }
  for (const name of consumerNames) {
    for (const file of ['package.json', 'pnpm-workspace.yaml']) assert.equal(await readFile(join(workRoot, name, file), 'utf8'), await readFile(join(consumersRoot, 'fixtures', name, file), 'utf8'), 'Stale consumer configuration: run pnpm test:consumer:setup')
    const baseline = await readFile(join(consumersRoot, 'fixtures', name, 'pnpm-lock.yaml'), 'utf8')
    const installed = await readFile(join(workRoot, name, 'pnpm-lock.yaml'), 'utf8')
    assert.equal(externalGraphHash(installed), externalGraphHash(baseline))
    assert.equal(hash(installed), evidence.fixtures[name]?.lockHash)
    assert.deepEqual(await fileHashes(join(workRoot, name, 'programs')), await fileHashes(join(consumersRoot, 'programs')), 'Stale consumer programs: run pnpm test:consumer:setup')
    assert.equal(hash(await readFile(join(workRoot, name, 'isolation.mjs'))), hash(await readFile(join(consumersRoot, 'isolation.mjs'))))
  }
  return evidence
}

export async function assertInstalledProduct(path: string, artifact: z.infer<typeof ArtifactSchema>, workspace: string): Promise<void> {
  const directory = await realpath(path)
  assert.ok(inside(workspace, directory), `Installed ${artifact.name} escaped its consumer`)
  const manifest = ManifestSchema.parse(await readJson(join(directory, 'package.json')))
  assert.equal(manifest.name, artifact.name)
  assert.equal(manifest.version, artifact.version)
  assert.deepEqual(manifest, artifact.manifest, 'Installed manifest differs from the current packed artifact')
  for (const [file, digest] of Object.entries(artifact.files)) assert.equal(hash(await readFile(join(directory, 'dist', file))), digest, `${artifact.name}/${file} differs from current build`)
  assert.equal(basename(directory), artifact.name.split('/').at(-1))
}
