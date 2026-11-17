import { readFile } from 'node:fs/promises'
import { parseEnv } from 'node:util'

export interface CredentialOptions { environment?: NodeJS.ProcessEnv; envFile?: string }
export class ValidationCredentials {
  #anthropicKey: string | undefined
  readonly source: 'environment' | 'env-file' | 'missing'
  constructor(key: string | undefined, source: 'environment' | 'env-file' | 'missing') { this.#anthropicKey = key; this.source = source }
  anthropicApiKey(): string {
    if (this.#anthropicKey === undefined) throw new Error('VALIDATION_CREDENTIAL_MISSING')
    return this.#anthropicKey
  }
  readiness() { return { anthropic: this.#anthropicKey !== undefined, source: this.source } }
  toJSON() { return this.readiness() }
}
function keyFrom(environment: NodeJS.ProcessEnv): string | undefined {
  return environment.ANTHROPIC_API_KEY?.trim() || environment.ANTHROPIC_KEY?.trim() || undefined
}
export async function loadValidationCredentials(options: CredentialOptions = {}): Promise<ValidationCredentials> {
  const environment = options.environment ?? process.env
  const key = keyFrom(environment)
  if (key !== undefined) return new ValidationCredentials(key, 'environment')
  const envFile = options.envFile ?? environment.LEXAFLOW_VALIDATION_ENV_FILE
  if (envFile === undefined) return new ValidationCredentials(undefined, 'missing')
  try { return new ValidationCredentials(keyFrom(parseEnv(await readFile(envFile, 'utf8'))), 'env-file') }
  catch { throw new Error('VALIDATION_CREDENTIAL_FILE_UNAVAILABLE') }
}
