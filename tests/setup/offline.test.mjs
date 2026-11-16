import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { test } from 'node:test'

const preload = new URL('./offline.mjs', import.meta.url).pathname

for (const selection of ['test:live', 'vitest.live.config.ts', '--config=vitest.live.config.ts', 'packages/lexaflow-library/tests/live/quality.live.test.ts']) {
  test(`offline runs reject ${selection}`, () => {
    const result = spawnSync(process.execPath, ['--import', preload, '--input-type=module', '-e', 'throw new Error("TEST_BODY_EXECUTED")', '--', selection], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /OFFLINE_LIVE_TEST_DENIED/)
    assert.doesNotMatch(result.stderr, /TEST_BODY_EXECUTED/)
  })
}

for (const [name, expression] of [
  ['TCP', "import('node:net').then(({connect}) => connect(443, 'api.anthropic.com'))"],
  ['TLS', "import('node:tls').then(({connect}) => connect(443, 'api.anthropic.com'))"],
  ['HTTP', "import('node:http').then(({get}) => get('http://api.anthropic.com'))"],
  ['HTTPS', "import('node:https').then(({get}) => get('https://api.anthropic.com'))"],
  ['fetch', "fetch('https://api.anthropic.com').catch(error => { console.error(error.cause); process.exitCode = 1 })"],
  ['undeclared loopback', "import('node:net').then(({connect}) => connect(443, '127.0.0.1'))"],
]) {
  test(`${name} cannot reach the network`, () => {
    const result = spawnSync(process.execPath, ['--import', preload, '--input-type=module', '-e', expression], {
      encoding: 'utf8',
      env: { ...process.env, LEXAFLOW_TEST_LOOPBACK_PORTS: '' },
      timeout: 5_000,
    })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /OFFLINE_NETWORK_DENIED/)
  })
}

test('declared loopback stubs remain usable', async () => {
  const server = createServer(socket => socket.end())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, ['--import', preload, '--input-type=module', '-e', `import { connect } from 'node:net'; connect(${address.port}, '127.0.0.1').on('error', () => process.exitCode = 1)`], {
      env: { ...process.env, LEXAFLOW_TEST_LOOPBACK_PORTS: String(address.port) },
      timeout: 5_000,
      stdio: 'ignore',
    })
    const code = await new Promise(resolve => child.once('exit', resolve))
    assert.equal(code, 0)
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
