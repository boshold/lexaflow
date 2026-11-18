import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, cp, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { z } from 'zod'
import { inside } from './network.ts'
import { consumersRoot, repositoryRoot, workRoot } from './process.ts'

const SDK_VERSION = '0.167.2'
const SDK_ENTRY_HASH = '340f42940ffd5c7b31e6e11a159517339c048d30577d88cafeac976cd620f6a4'
const ManifestSchema = z.object({ name: z.string(), version: z.string() })
export const NativeConsumerSchema = z.object({
  workspace: z.literal('native'), sdkName: z.literal('@openai/codex-sdk'), sdkVersion: z.literal(SDK_VERSION),
  sdkDirectory: z.string(), sdkEntryHash: z.literal(SDK_ENTRY_HASH), sdkFiles: z.record(z.string(), z.string()),
  companion: z.string(), companionHash: z.string(),
})
export type NativeConsumer = z.infer<typeof NativeConsumerSchema>

function digest(value: Buffer): string { return createHash('sha256').update(value).digest('hex') }
async function files(directory: string, prefix = ''): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const entry of (await readdir(join(directory, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(prefix, entry.name)
    if (entry.isDirectory()) Object.assign(result, await files(directory, path))
    else if (entry.isFile()) result[path] = digest(await readFile(join(directory, path)))
  }
  return result
}
async function ownPath(workspace: string, path: string): Promise<string> {
  const resolved = await realpath(path)
  assert.ok(inside(workspace, resolved) && resolved !== workspace, 'Native overlay escaped its independent workspace')
  return resolved
}

export async function prepareNativeConsumer(): Promise<NativeConsumer> {
  const workspace = join(workRoot, 'native')
  await rm(workspace, { recursive: true, force: true })
  await mkdir(workspace, { mode: 0o700 })
  await cp(join(workRoot, 'subscriptions'), workspace, { recursive: true, verbatimSymlinks: true })
  await chmod(workspace, 0o700)
  const fixtureRequire = createRequire(join(workspace, 'native-probe.cjs'))
  const libraryEntry = await ownPath(workspace, fixtureRequire.resolve('@bosdev/lexaflow-library'))
  const stubEntry = await ownPath(workspace, createRequire(libraryEntry).resolve('@openai/codex-sdk'))
  const sdkDirectory = await ownPath(workspace, dirname(stubEntry))
  const companion = await ownPath(workspace, createRequire(stubEntry).resolve('@openai/codex/bin/codex.js'))
  assert.equal(ManifestSchema.parse(JSON.parse(await readFile(join(sdkDirectory, 'package.json'), 'utf8'))).name, '@openai/codex-sdk')
  const actualSdk = await realpath(join(repositoryRoot, 'packages/lexaflow-library/node_modules/@openai/codex-sdk'))
  const actualManifest = ManifestSchema.parse(JSON.parse(await readFile(join(actualSdk, 'package.json'), 'utf8')))
  assert.equal(actualManifest.name, '@openai/codex-sdk')
  assert.equal(actualManifest.version, SDK_VERSION)
  assert.equal(digest(await readFile(join(actualSdk, 'dist/index.js'))), SDK_ENTRY_HASH)
  await rm(sdkDirectory, { recursive: true })
  await mkdir(sdkDirectory)
  await cp(join(actualSdk, 'dist'), join(sdkDirectory, 'dist'), { recursive: true })
  await cp(join(actualSdk, 'package.json'), join(sdkDirectory, 'package.json'))
  await cp(join(consumersRoot, 'fixtures/native/codex.js'), companion)
  const sdkFiles = await files(sdkDirectory)
  return { workspace: 'native', sdkName: '@openai/codex-sdk', sdkVersion: SDK_VERSION, sdkDirectory: relative(workspace, sdkDirectory), sdkEntryHash: SDK_ENTRY_HASH, sdkFiles, companion: relative(workspace, companion), companionHash: digest(await readFile(companion)) }
}

export async function assertNativeConsumer(metadata: NativeConsumer): Promise<string> {
  const workspace = await realpath(join(workRoot, metadata.workspace))
  const sdk = await ownPath(workspace, join(workspace, metadata.sdkDirectory))
  const companion = await ownPath(workspace, join(workspace, metadata.companion))
  const manifest = ManifestSchema.parse(JSON.parse(await readFile(join(sdk, 'package.json'), 'utf8')))
  assert.deepEqual(manifest, { name: metadata.sdkName, version: metadata.sdkVersion })
  assert.deepEqual(await files(sdk), metadata.sdkFiles, 'Staged actual SDK changed after setup')
  assert.equal(digest(await readFile(join(sdk, 'dist/index.js'))), metadata.sdkEntryHash)
  assert.equal(digest(await readFile(companion)), metadata.companionHash)
  assert.equal(digest(await readFile(join(consumersRoot, 'fixtures/native/codex.js'))), metadata.companionHash)
  return workspace
}
