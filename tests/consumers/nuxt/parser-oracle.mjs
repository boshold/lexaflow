import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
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
const inputs = { linked: '@:product', modified: '@.upper:product', quoted: "@:{'product'}", linkedNewline: '@:product\nweiter', linkedTab: '@:product\tweiter', malformed: '{name' }
const results = {}
for (const [name, message] of Object.entries(inputs)) {
  const errors = []
  compiler.baseCompile(message, { onError: error => errors.push(error.code) })
  let rendered = null
  let renderError = false
  const i18n = createI18n({ legacy: false, locale: 'de', missingWarn: false, fallbackWarn: false, messages: { de: { product: 'Paper', message } } })
  try { rendered = i18n.global.t('message') } catch { renderError = true } finally { i18n.dispose() }
  results[name] = { errors, rendered, renderError }
}
// vue-i18n trims spaces next to `|`; a literal keeps them
const plurals = {}
for (const [name, message] of Object.entries({ edgeLiteral: "Anhang:{' '} | Anhänge: ", edgePlain: 'Anhang: | Anhänge: ' })) {
  const i18n = createI18n({ legacy: false, locale: 'de', missingWarn: false, fallbackWarn: false, messages: { de: { message } } })
  try { plurals[name] = [1, 2].map(count => i18n.global.t('message', count)) } finally { i18n.dispose() }
}
console.log(JSON.stringify({ versions: { vue: version('vue', createRequire(require.resolve('vue-i18n'))), runtime: version('vue-i18n'), compiler: version('@intlify/message-compiler') }, results, plurals }))
