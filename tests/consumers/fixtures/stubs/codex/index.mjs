import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const consumerStub = Object.freeze({
  name: '@openai/codex-sdk',
  version: '0.171.0',
  path: fileURLToPath(import.meta.url),
})

const state = { clients: 0, generations: 0, nativeEvents: 0 }

export function getConsumerStubState() {
  return { ...state }
}

export class Codex {
  constructor(options) {
    state.clients += 1
    assert.equal(typeof options.codexPathOverride, 'string')
    assert.ok(options.codexPathOverride.endsWith('codex-bridge.cjs'))
    assert.equal(options.config.forced_login_method, 'chatgpt')
    this.options = options
  }

  startThread(options) {
    assert.equal(options.sandboxMode, 'read-only')
    assert.equal(options.approvalPolicy, 'never')
    assert.equal(options.networkAccessEnabled, false)
    const client = this.options
    return {
      async runStreamed(prompt, request) {
        request.signal?.throwIfAborted()
        assert.equal(typeof prompt, 'string')
        assert.equal(typeof request.outputSchema, 'object')
        state.generations += 1
        return {
          events: (async function* () {
            const child = spawn(client.codexPathOverride, ['exec', '--json'], {
              cwd: options.workingDirectory,
              env: client.env,
              stdio: ['pipe', 'pipe', 'pipe'],
            })
            const closed = new Promise((resolve, reject) => {
              child.once('error', reject)
              child.once('close', (code, signal) => resolve({ code, signal }))
            })
            void closed.catch(() => {})
            const abort = () => child.kill('SIGTERM')
            request.signal?.addEventListener('abort', abort, { once: true })
            const lines = createInterface({ input: child.stdout })
            child.stderr.resume()
            child.stdin.on('error', () => {})
            child.stdin.end(`${JSON.stringify({ prompt })}\n`)
            try {
              for await (const line of lines) {
                state.nativeEvents += 1
                yield JSON.parse(line)
              }
              const outcome = await closed
              assert.equal(outcome.code, 0, 'controlled Codex companion did not complete')
              assert.equal(outcome.signal, null)
            } finally {
              request.signal?.removeEventListener('abort', abort)
              lines.close()
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
              await closed
            }
          })(),
        }
      },
    }
  }
}
