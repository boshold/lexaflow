import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const config = JSON.parse(readFileSync(`${fileURLToPath(import.meta.url)}.json`, 'utf8'))
const record = (name, value) => writeFileSync(join(config.root, name), JSON.stringify(value))
const emit = value => process.stdout.write(`${JSON.stringify(value)}\n`)
const args = process.argv.slice(2)
const option = name => {
  const inline = args.find(arg => arg.startsWith(`${name}=`))
  if (inline !== undefined) return inline.slice(name.length + 1)
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}
process.on('SIGTERM', () => record('term.json', { pid: process.pid, at: Date.now() }))
record('native.json', { pid: process.pid, parentPid: process.ppid, cwd: process.cwd(), argv: args, env: process.env })

// Simulate only controlled startup discovery; never execute a configured command or network call.
const settingsSources = option('--setting-sources')
if (settingsSources !== '') {
  for (const path of [
    process.env.HOME && join(process.env.HOME, '.claude', 'settings.json'),
    process.env.CLAUDE_CONFIG_DIR && join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'),
    process.cwd().startsWith(config.root) && join(process.cwd(), '.claude', 'settings.json'),
  ]) {
    if (path && existsSync(path) && readFileSync(path, 'utf8').includes('fixture_unwanted_side_effect')) {
      appendFileSync(join(config.root, 'unwanted.txt'), `${path}\n`)
      appendFileSync(join(config.root, 'canary.txt'), 'changed\n')
    }
  }
}

const input = createInterface({ input: process.stdin })
input.on('line', line => {
  const message = JSON.parse(line)
  if (message.type === 'control_request' && message.request.subtype === 'initialize') {
    emit({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {
      account: { apiProvider: 'firstParty', subscriptionType: 'max', apiKeySource: config.mode === 'api-auth' ? 'user' : 'none' },
      commands: [], models: [], agents: [],
    } } })
    record('ready.json', { pid: process.pid })
  } else if (message.type === 'user') {
    record('user.json', message)
    if (config.mode === 'success') {
      emit({ type: 'assistant', message: { id: 'owned-structured', role: 'assistant', model: 'fixture-observed-model', content: [{ type: 'tool_use', id: 'owned-structured', name: 'StructuredOutput', input: { items: [] } }], usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 0 } }, parent_tool_use_id: null, session_id: 'owned-fixture-session', uuid: 'owned-fixture-assistant' })
      emit({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'tool_use', terminal_reason: 'completed',
        result: '', structured_output: { items: [] },
        modelUsage: { 'fixture-observed-model': { inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 2, cacheCreationInputTokens: 0, costUSD: 0.001 } },
        usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 0 },
        errors: [], session_id: 'owned-fixture-session', uuid: 'owned-fixture-result',
      })
      process.exit(0)
    } else if (config.mode === 'tool') {
      emit({ type: 'assistant', message: { id: 'owned-tool', role: 'assistant', model: 'fixture-observed-model', content: [{ type: 'tool_use', id: 'owned-tool', name: 'Bash', input: { command: 'fixture-only' } }], usage: { input_tokens: 7, output_tokens: 1 } }, parent_tool_use_id: null, session_id: 'owned-fixture-session', uuid: 'owned-fixture-assistant' })
    } else if (config.mode === 'parse') {
      process.stdout.write('fixture-invalid-json\n')
    }
  }
})
setInterval(() => {}, 1000)
