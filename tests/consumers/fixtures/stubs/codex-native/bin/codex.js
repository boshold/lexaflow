#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
if (args.length === 2 && args[0] === 'login' && args[1] === 'status') {
  process.stdout.write('Logged in using ChatGPT (closed consumer stub)\n')
} else {
  assert.deepEqual(args, ['exec', '--json'])
  const lines = createInterface({ input: process.stdin })
  let handled = false
  for await (const line of lines) {
    assert.equal(handled, false)
    handled = true
    const payload = JSON.parse(JSON.parse(line).prompt)
    assert.ok(Array.isArray(payload.items) && payload.items.length > 0)
    const items = payload.items.map(item => {
      assert.equal(typeof item.id, 'string')
      assert.equal(item.text, 'Hello friend')
      return { id: item.id, text: 'Hallo Freund' }
    })
    for (const event of [
      { type: 'thread.started', thread_id: 'consumer-stub-thread' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'consumer-stub-message', type: 'agent_message', text: JSON.stringify({ items }) } },
      { type: 'turn.completed', usage: { input_tokens: 19, output_tokens: 7, cached_input_tokens: 3 } },
    ]) process.stdout.write(`${JSON.stringify(event)}\n`)
  }
  assert.equal(handled, true)
}
