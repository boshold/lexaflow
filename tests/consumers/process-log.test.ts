import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runProcess, setupEnvironment, workRoot } from './helpers/process.ts'

let cwd: string
let logFile: string

beforeEach(async () => {
  await mkdir(workRoot, { recursive: true })
  cwd = await mkdtemp(join(workRoot, 'process-log-'))
  logFile = join(cwd, 'consumer.log')
})
afterEach(async () => { await rm(cwd, { recursive: true, force: true }) })

it('retains both streams and the timeout reason after terminating a consumer', async () => {
  const program = [
    "console.log('first test passed')",
    "console.error('second test started; Bearer synthetic-credential')",
    "setInterval(() => {}, 1000)",
  ].join('\n')
  await expect(runProcess(process.execPath, ['-e', program], {
    cwd, env: setupEnvironment(), timeoutMs: 1500, logFile,
  })).rejects.toThrow('exceeded 1500ms')
  const log = await readFile(logFile, 'utf8')
  expect(log).toContain('first test passed')
  expect(log).toContain('second test started; Bearer [redacted]')
  expect(log).toContain('exceeded 1500ms')
  expect(log).not.toContain('synthetic-credential')
})

it('retains the allowed prefix of a single oversized chunk', async () => {
  await expect(runProcess(process.execPath, ['-e', "process.stdout.write('X'.repeat(4096))"], {
    cwd, env: setupEnvironment(), maxOutputBytes: 32, logFile,
  })).rejects.toThrow('output limit exceeded')
  expect(await readFile(logFile, 'utf8')).toBe(`${'X'.repeat(32)}\n\nConsumer process output limit exceeded\n`)
})

it('reports the exit code and redacts credentials in a failing test', async () => {
  const program = "console.error('failing assertion: api_key=synthetic-value'); process.exitCode = 7"
  const result = await runProcess(process.execPath, ['-e', program], { cwd, env: setupEnvironment(), logFile })
  expect(result.code).toBe(7)
  const log = await readFile(logFile, 'utf8')
  expect(log).toContain('failing assertion: api_key=[redacted]')
  expect(log).toContain('exited with code 7')
  expect(log).not.toContain('synthetic-value')
})

it('keeps a diagnostic when the hosted executable cannot start', async () => {
  await expect(runProcess(join(cwd, 'missing-executable'), [], { cwd, env: setupEnvironment(), logFile })).rejects.toThrow('could not start')
  expect(await readFile(logFile, 'utf8')).toContain('Consumer process could not start')
})
