import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const config = JSON.parse(readFileSync(`${script}.json`, 'utf8'))
const record = (name, value) => writeFileSync(join(config.root, name), JSON.stringify(value))
const emit = value => process.stdout.write(`${JSON.stringify(value)}\n`)

process.on('SIGTERM', () => record('term.json', { pid: process.pid, at: Date.now() }))
process.stdin.resume()
record('native.json', { pid: process.pid, parentPid: process.ppid, cwd: process.cwd(), argv: process.argv.slice(2), env: process.env })
if (config.mode === 'startup-missing') {
  throw new Error('Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: pnpm add -g @openai/codex@latest')
}

for (const location of [
  process.env.HOME && join(process.env.HOME, '.codex', 'config.toml'),
  process.env.CODEX_HOME && join(process.env.CODEX_HOME, 'config.toml'),
  process.cwd().startsWith(config.root) && join(process.cwd(), '.codex', 'config.toml'),
]) {
  if (location && existsSync(location)) {
    const content = readFileSync(location, 'utf8')
    if (content.includes('fixture_unwanted_side_effect')) {
      appendFileSync(join(config.root, 'unwanted.txt'), `${location}\n`)
      appendFileSync(join(config.root, 'canary.txt'), 'changed\n')
    }
  }
}

if (config.mode === 'preflight') {
  if (process.argv.slice(2).join(' ') !== 'login status') throw new Error('unexpected fixture preflight arguments')
  process.stdout.write('Logged in using ChatGPT\n')
  process.exit(0)
}

const streamStartedAt = Date.now()
emit({ type: 'thread.started', thread_id: 'owned-fixture-thread' })
if (config.mode === 'tool') {
  emit({ type: 'item.started', item: { id: 'owned-tool', type: 'command_execution', command: 'fixture-only' } })
} else if (config.mode === 'parse') {
  process.stdout.write('fixture-invalid-json\n')
} else if (config.mode === 'success') {
  emit({ type: 'turn.started' })
  emit({ type: 'item.completed', item: { id: 'owned-message', type: 'agent_message', text: '{"items":[]}' } })
  emit({ type: 'turn.completed', usage: { input_tokens: 7, cached_input_tokens: 2, output_tokens: 3 } })
  process.exit(0)
} else if (config.mode === 'close') {
  process.stdout.end()
}
record('ready.json', { pid: process.pid, streamStartedAt })
setInterval(() => {}, 1000)
