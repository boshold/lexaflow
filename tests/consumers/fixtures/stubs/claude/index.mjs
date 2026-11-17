import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

export const consumerStub = Object.freeze({
  name: '@anthropic-ai/claude-agent-sdk',
  version: '0.3.322',
  path: fileURLToPath(import.meta.url),
})

const state = { queries: 0, accountChecks: 0, generations: 0, closed: 0 }

export function getConsumerStubState() {
  return { ...state }
}

function translate(prompt) {
  const payload = JSON.parse(prompt)
  assert.ok(Array.isArray(payload.items) && payload.items.length > 0)
  return {
    items: payload.items.map(item => {
      assert.equal(typeof item.id, 'string')
      assert.equal(item.text, 'Hello friend')
      return { id: item.id, text: 'Hallo Freund' }
    }),
  }
}

export function query({ prompt, options }) {
  state.queries += 1
  assert.deepEqual(options.tools, [])
  assert.deepEqual(options.settingSources, [])
  assert.deepEqual(options.mcpServers, {})
  assert.equal(options.strictMcpConfig, true)
  assert.equal(options.permissionMode, 'dontAsk')
  let closed = false
  return {
    async accountInfo() {
      state.accountChecks += 1
      return { apiProvider: 'firstParty', subscriptionType: 'consumer-stub', apiKeySource: 'none' }
    },
    close() {
      if (!closed) state.closed += 1
      closed = true
    },
    async *[Symbol.asyncIterator]() {
      assert.equal(closed, false)
      assert.equal(typeof prompt, 'object')
      for await (const message of prompt) {
        options.abortController.signal.throwIfAborted()
        assert.equal(message.type, 'user')
        assert.equal(typeof message.message.content, 'string')
        state.generations += 1
        const output = translate(message.message.content)
        yield { type: 'system', subtype: 'init', apiKeySource: 'none', tools: ['StructuredOutput'], mcp_servers: [] }
        yield {
          type: 'result', subtype: 'success', is_error: false,
          terminal_reason: 'completed', stop_reason: 'end_turn', result: '', structured_output: output,
          modelUsage: {
            'consumer-stub-claude': {
              inputTokens: 11, outputTokens: 7, cacheReadInputTokens: 3,
              cacheCreationInputTokens: 0, costUSD: 0.001,
            },
          },
        }
      }
    },
  }
}
