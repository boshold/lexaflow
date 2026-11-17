import { appendFileSync } from 'node:fs'
import { ConfigError } from '@bosdev/lexaflow-library'

export function adapter(root, behavior) {
  const record = event => appendFileSync(`${root}/provider.jsonl`, `${JSON.stringify({ event })}\n`)
  return {
    name: 'installed-lifecycle-fake',
    capabilities: { usage: true },
    validateConfig() { record('validate'); if (behavior === 'unready') throw new ConfigError('Synthetic unavailable provider') },
    async checkStatus() {
      record('status')
      if (behavior === 'unready') throw new ConfigError('Synthetic unavailable provider')
      return { available: true }
    },
    async translateBatch(request) {
      record('batch')
      if (behavior === 'failed') throw new Error('Synthetic provider failure')
      if (behavior === 'budget' || behavior === 'quota') return { translations: [], aborted: { reason: behavior, message: 'Synthetic bounded stop' } }
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value.replace('Hallo', 'Hello') })) }
    },
  }
}
