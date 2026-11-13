import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const exitModule = fileURLToPath(new URL('../../src/cli/exit.ts', import.meta.url))

describe('exitAfterFlush', () => {
  it('writes all stdout to a pipe before exiting with the code', () => {
    const size = 1024 * 1024
    const child = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { exitAfterFlush } from ${JSON.stringify(exitModule)}
process.stdout.write(JSON.stringify({ data: 'x'.repeat(${size}) }))
await exitAfterFlush(1)`,
    ], { encoding: 'utf8', maxBuffer: 4 * size })

    expect(child.status).toBe(1)
    expect(child.stdout.length).toBe(size + 11)
    expect(JSON.parse(child.stdout)).toEqual({ data: 'x'.repeat(size) })
  })

  it('exits with the command code and no stack when the reader closes early', async () => {
    const child = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `import { exitAfterFlush } from ${JSON.stringify(exitModule)}
process.stdout.write('x'.repeat(1024 * 1024))
await exitAfterFlush(3)`,
    ], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.stdout.once('data', () => child.stdout.destroy())

    const code = await new Promise<number | null>(resolve => child.on('close', resolve))
    expect(stderr).toBe('')
    expect(code).toBe(3)
  })
})
