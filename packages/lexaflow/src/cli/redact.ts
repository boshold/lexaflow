const SECRET_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i
const MIN_SECRET_LENGTH = 8
/** Well-known API key shapes (OpenAI/Anthropic `sk-`, Google `AIza`, DeepL free `:fx`). */
const KEY_PATTERNS = [/\bsk-[A-Za-z0-9_-]{8,}/g, /\bAIza[0-9A-Za-z_-]{20,}/g, /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:fx\b/gi]
export const REDACTED = '[redacted]'

export interface SecretRedactor {
  (text: string): string
  /** Also redact these values, such as keys a loaded config holds */
  add(values: Iterable<string | undefined>): void
}

/**
 * Last line of defence for everything the CLI prints: values of secret-like environment variables
 * (`*KEY*`, `*TOKEN*`, ...), registered config keys and well-known key shapes.
 */
export function createSecretRedactor(env: NodeJS.ProcessEnv = process.env): SecretRedactor {
  const secrets = new Set<string>()
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.length < MIN_SECRET_LENGTH) continue
    if (SECRET_NAME.test(name)) secrets.add(value)
  }
  const sortSecrets = () => [...secrets].sort((a, b) => b.length - a.length)
  let ordered = sortSecrets()
  const redact = (text: string): string => {
    let result = text
    for (const secret of ordered) if (result.includes(secret)) result = result.split(secret).join(REDACTED)
    for (const pattern of KEY_PATTERNS) result = result.replace(pattern, REDACTED)
    return result
  }
  return Object.assign(redact, {
    add(values: Iterable<string | undefined>) {
      for (const value of values) if (value !== undefined && value.length >= MIN_SECRET_LENGTH && !value.startsWith('$')) secrets.add(value)
      ordered = sortSecrets()
    },
  })
}
