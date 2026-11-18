import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(process.argv[2])
function version(name, resolver = require) {
  let directory = dirname(resolver.resolve(name))
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
      if (manifest.name === name) return manifest.version
    } catch {}
    const parent = dirname(directory)
    assert.notEqual(parent, directory)
    directory = parent
  }
}
const compiler = require('@intlify/message-compiler')
const { createI18n } = require('vue-i18n')
const messages = { first: '@:second', second: '@:first' }
const syntaxErrors = []
for (const message of Object.values(messages)) compiler.baseCompile(message, { onError: error => syntaxErrors.push(error.code) })
const warnings = []
console.warn = (...args) => { if (warnings.length < 16) warnings.push(args.map(String).join(' ')) }
const i18n = createI18n({ legacy: false, locale: 'de', missingWarn: false, fallbackWarn: false, messages: { de: messages } })
let rendered = null
let errorName = null
try { rendered = i18n.global.t('first') }
catch (error) { errorName = error instanceof Error ? error.name : 'unknown' }
finally { i18n.dispose() }
console.log(`CYCLE_RESULT=${JSON.stringify({ versions: { vue: version('vue', createRequire(require.resolve('vue-i18n'))), runtime: version('vue-i18n'), compiler: version('@intlify/message-compiler') }, syntaxErrors, rendered, errorName, warnings })}`)
