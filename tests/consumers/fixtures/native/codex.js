#!/usr/bin/env node
import assert from 'node:assert/strict'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const control = JSON.parse(readFileSync(`${fileURLToPath(import.meta.url)}.control.json`, 'utf8'))
const record = (file, value) => {
  const destination = join(control.root, file)
  const temporary = `${destination}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(value))
  renameSync(temporary, destination)
}
const emit = value => process.stdout.write(`${JSON.stringify(value)}\n`)
if (process.argv[2] === 'login' && process.argv[3] === 'status') {
  record('login-pid.json', { pid: process.pid })
  process.stdout.write('Logged in using ChatGPT (closed actual-SDK fixture)\n')
} else {
  const held = existsSync(join(control.root, 'native-1.json'))
  const index = held ? 2 : 1
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  assert.ok(Array.isArray(payload.items) && payload.items.length === 1)
  assert.equal(payload.items[0].text, 'Hello friend')
  assert.equal(typeof payload.items[0].id, 'string')
  process.on('SIGTERM', () => record(`term-${index}.json`, { received: true }))
  emit({ type: 'thread.started', thread_id: `closed-native-${index}` })
  emit({ type: 'turn.started' })
  record(`native-${index}.json`, { pid: process.pid })
  if (held) {
    setInterval(() => {}, 1000)
  } else {
    const timer = setInterval(() => {
      if (!existsSync(join(control.root, 'release-first'))) return
      clearInterval(timer)
      emit({ type: 'item.completed', item: { id: 'closed-first', type: 'agent_message', text: JSON.stringify({ items: payload.items.map(item => ({ id: item.id, text: 'Hallo Freund' })) }) } })
      emit({ type: 'turn.completed', usage: { input_tokens: 7, cached_input_tokens: 2, output_tokens: 3 } })
    }, 5)
  }
}
