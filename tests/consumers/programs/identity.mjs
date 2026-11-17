import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function identify(entry) {
  entry = realpathSync(entry)
  let directory = dirname(entry)
  for (;;) {
    if (existsSync(join(directory, 'package.json'))) {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
      return { directory: realpathSync(directory), entry, name: manifest.name, version: manifest.version, engines: manifest.engines }
    }
    const parent = dirname(directory)
    assert.notEqual(parent, directory)
    directory = parent
  }
}
const direct = Object.fromEntries(['@bosdev/lexaflow-library', '@bosdev/lexaflow', '@bosdev/lexaflow-nuxt'].map(name => [name, identify(fileURLToPath(import.meta.resolve(name)))]))
const edges = ['@bosdev/lexaflow', '@bosdev/lexaflow-nuxt'].map(name => ({ from: name, ...identify(createRequire(direct[name].entry).resolve('@bosdev/lexaflow-library')) }))
function resolvePeer(name) {
  try {
    let entry
    try { entry = createRequire(direct['@bosdev/lexaflow-library'].entry).resolve(name) }
    catch (error) {
      if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error
      entry = fileURLToPath(import.meta.resolve(name))
    }
    return realpathSync(entry)
  } catch (error) {
    assert.ok(error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND')
    return null
  }
}
const peers = Object.fromEntries(['@anthropic-ai/claude-agent-sdk', '@openai/codex-sdk'].map(name => [name, resolvePeer(name)]))
process.stdout.write(`${JSON.stringify({ node: process.version, direct, edges, peers })}\n`)
