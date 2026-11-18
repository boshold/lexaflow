import { inspect } from 'node:util'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { loadValidationCredentials } from './credentials.ts'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })
it('loads only explicit injection and exposes safe readiness without key serialization', async () => {
  const key = 'sentinel-not-a-real-api-key'
  const credentials = await loadValidationCredentials({ environment: { ANTHROPIC_API_KEY: key, ANTHROPIC_KEY: 'ignored-sentinel' }, envFile: '/does/not/exist' })
  expect(credentials.anthropicApiKey()).toBe(key)
  expect(credentials.readiness()).toEqual({ anthropic: true, source: 'environment' })
  expect(JSON.stringify(credentials)).not.toContain(key)
  expect(inspect(credentials)).not.toContain(key)
  const alternate = await loadValidationCredentials({ environment: { ANTHROPIC_KEY: key } })
  expect(alternate.anthropicApiKey()).toBe(key)
  const missing = await loadValidationCredentials({ environment: {} })
  expect(missing.readiness()).toEqual({ anthropic: false, source: 'missing' })
  expect(() => missing.anthropicApiKey()).toThrow('VALIDATION_CREDENTIAL_MISSING')
})
it('reads an explicit env file without expanding shell expressions or writing secrets', async () => {
  const directory = await mkdtemp(resolve('tests/compat/.work/credentials-')); directories.push(directory)
  const path = join(directory, 'fake.env')
  const original = 'ANTHROPIC_KEY="sentinel-$(never-run)-${NOT_EXPANDED}"\nACCOUNT_ID=never-log-this\n'
  await writeFile(path, original)
  const credentials = await loadValidationCredentials({ environment: { LEXAFLOW_VALIDATION_ENV_FILE: path } })
  expect(credentials.anthropicApiKey()).toBe('sentinel-$(never-run)-${NOT_EXPANDED}')
  expect(JSON.stringify(credentials)).toBe('{"anthropic":true,"source":"env-file"}')
  expect(await readFile(path, 'utf8')).toBe(original)
})
it('reports unavailable files without paths, secret values or account identifiers', async () => {
  await expect(loadValidationCredentials({ environment: {}, envFile: '/missing/secret-account-id.env' })).rejects.toThrow(/^VALIDATION_CREDENTIAL_FILE_UNAVAILABLE$/)
})
