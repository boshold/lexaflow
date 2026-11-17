import assert from 'node:assert/strict'
import { watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export default function closeControl(_options, nuxt) {
  assert.equal(typeof nuxt.close, 'function')
  const directory = join(nuxt.options.rootDir, '.cases/nuxt-close')
  let closing
  const close = () => closing ??= (async () => {
    watcher.close()
    const startedAt = Date.now()
    await nuxt.close()
    writeFileSync(join(directory, 'completed.json'), JSON.stringify({ state: 'closed', pid: process.pid, startedAt, closedAt: Date.now() }))
  })()
  const watcher = watch(directory, (_event, file) => {
    if (String(file) !== 'request') return
    void close().catch(error => writeFileSync(join(directory, 'completed.json'), JSON.stringify({ state: 'failed', errorName: error instanceof Error ? error.name : 'unknown' })))
  })
  nuxt.hook('close', () => { watcher.close() })
}
