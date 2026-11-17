import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigError, LOCAL_CONFIG_EXTENSIONS, PROVIDER_INFO, isAiProvider } from '@bosdev/lexaflow-library'
import type { AiProvider, ProviderDetection } from '@bosdev/lexaflow-library'
import { consola } from 'consola'
import { z } from 'zod'

export const EXIT_CANCELLED = 130
export const LOCAL_CONFIG_FILE = 'lexaflow.config.local.json'
export const LOCAL_CONFIG_IGNORE = 'lexaflow.config.local.*'
// Any other local config would shadow the .json or be shadowed by it.
const OTHER_LOCAL_CONFIG_EXTENSIONS = LOCAL_CONFIG_EXTENSIONS.filter(extension => extension !== '.json')

const RecordSchema = z.record(z.string(), z.unknown())

export interface PickAiProviderOptions {
  cwd: string
  current?: AiProvider
  env?: NodeJS.ProcessEnv
}

export function stateText(detection: ProviderDetection, env: NodeJS.ProcessEnv = process.env): string {
  const withHint = (text: string): string => (detection.hint ? `${text} (${detection.hint})` : text)
  switch (detection.state) {
    case 'ready': {
      const apiKeyEnv = PROVIDER_INFO[detection.provider].apiKeyEnv
      if (detection.kind !== 'api') return 'ready'
      return apiKeyEnv !== undefined && (env[apiKeyEnv] ?? '') !== '' ? `${apiKeyEnv} found` : 'key configured'
    }
    case 'missing-key':
      return withHint('no key')
    case 'missing-sdk':
      return withHint('SDK not installed')
    case 'missing-cli':
      return withHint('CLI not found')
    case 'not-logged-in':
      return withHint('not logged in')
    case 'unknown':
      return withHint('login state unknown')
  }
}

function initialProvider(detections: ProviderDetection[], current: AiProvider | undefined): string | undefined {
  if (current !== undefined) return current
  return detections.find(detection => detection.state === 'ready')?.provider ?? detections[0]?.provider
}

async function selectProvider(
  detections: ProviderDetection[],
  options: PickAiProviderOptions,
): Promise<AiProvider | undefined> {
  const nameWidth = Math.max(...detections.map(detection => detection.provider.length))
  const labelWidth = Math.max(...detections.map(detection => detection.label.length))
  let initial = initialProvider(detections, options.current)
  for (;;) {
    const answer = await consola.prompt('Which AI provider should lexaflow use?', {
      type: 'select',
      cancel: 'symbol',
      ...(initial === undefined ? {} : { initial }),
      options: detections.map(detection => ({
        value: detection.provider,
        label: `${detection.provider.padEnd(nameWidth)}  ${detection.label.padEnd(labelWidth)}  ${stateText(detection, options.env)}${detection.provider === options.current ? ' (current)' : ''}`,
      })),
    })
    if (typeof answer !== 'string' || !isAiProvider(answer)) return undefined
    const detection = detections.find(entry => entry.provider === answer)
    if (detection === undefined || detection.state === 'ready') return answer
    if (detection.state === 'unknown') {
      consola.warn(`Could not confirm the ${detection.label} login for free; the run checks it before translating.`)
      return answer
    }
    consola.warn(`${answer} is not ready: ${detection.hint ?? stateText(detection, options.env)}`)
    initial = answer
  }
}

function otherLocalConfig(cwd: string): string | undefined {
  return OTHER_LOCAL_CONFIG_EXTENSIONS
    .map(extension => `lexaflow.config.local${extension}`)
    .find(file => existsSync(join(cwd, file)))
}

function readLocalJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {}
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new ConfigError(`Cannot update ${LOCAL_CONFIG_FILE}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const parsed = RecordSchema.safeParse(raw)
  if (!parsed.success) throw new ConfigError(`Cannot update ${LOCAL_CONFIG_FILE}: expected a JSON object`)
  return parsed.data
}

export function saveLocalProvider(cwd: string, provider: AiProvider): string | undefined {
  const other = otherLocalConfig(cwd)
  if (other !== undefined) {
    consola.info(`${other} exists; add this to it to keep the choice: ai: { provider: '${provider}' }`)
    return undefined
  }
  const path = join(cwd, LOCAL_CONFIG_FILE)
  const config = readLocalJson(path)
  const ai = RecordSchema.safeParse(config.ai)
  config.ai = { ...(ai.success ? ai.data : {}), provider }
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`)
  consola.success(`Saved ai.provider "${provider}" to ${LOCAL_CONFIG_FILE}`)
  return path
}

function runGit(cwd: string, args: string[]): number | undefined {
  const result = spawnSync('git', args, { cwd, stdio: 'ignore' })
  return result.error ? undefined : (result.status ?? undefined)
}

function gitignoreMentions(cwd: string): boolean {
  const path = join(cwd, '.gitignore')
  if (!existsSync(path)) return false
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .some(line => line.trim() === LOCAL_CONFIG_IGNORE || line.trim() === LOCAL_CONFIG_FILE)
}

function isInsideGitRepo(cwd: string): boolean | undefined {
  const status = runGit(cwd, ['rev-parse', '--is-inside-work-tree'])
  return status === undefined ? undefined : status === 0
}

export function ensureLocalConfigIgnored(cwd: string): boolean {
  const insideRepo = isInsideGitRepo(cwd)
  if (insideRepo === false) return false
  if (insideRepo === undefined && !existsSync(join(cwd, '.git'))) return false

  const ignored = insideRepo === true
    ? runGit(cwd, ['check-ignore', '-q', '--no-index', LOCAL_CONFIG_FILE]) === 0
    : gitignoreMentions(cwd)
  if (ignored) return false

  const path = join(cwd, '.gitignore')
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const separator = existing === '' || existing.endsWith('\n') ? '' : '\n'
  appendFileSync(path, `${separator}${LOCAL_CONFIG_IGNORE}\n`)
  consola.info(`Added ${LOCAL_CONFIG_IGNORE} to .gitignore`)
  return true
}

export function ensureGitIgnorePatterns(cwd: string, patterns: readonly string[]): boolean {
  const insideRepo = isInsideGitRepo(cwd)
  if (insideRepo === false || insideRepo === undefined && !existsSync(join(cwd, '.git'))) return false
  const file = join(cwd, '.gitignore')
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const lines = new Set(existing.split(/\r?\n/).map(line => line.trim()))
  const missing = patterns.filter(pattern => !lines.has(pattern))
  if (missing.length === 0) return false
  appendFileSync(file, `${existing === '' || existing.endsWith('\n') ? '' : '\n'}${missing.join('\n')}\n`)
  return true
}

export async function pickAiProvider(
  detections: ProviderDetection[],
  options: PickAiProviderOptions,
): Promise<AiProvider | undefined> {
  const provider = await selectProvider(detections, options)
  if (provider === undefined) return undefined

  const save = await consola.prompt('Save as your default for this project?', {
    type: 'confirm',
    initial: true,
    cancel: 'symbol',
  })
  if (typeof save !== 'boolean') return undefined
  if (save) {
    saveLocalProvider(options.cwd, provider)
    ensureLocalConfigIgnored(options.cwd)
  }
  return provider
}
