import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
const input = JSON.parse(await readFile(process.argv[2], 'utf8'))
const require = createRequire(input.manifest)
const { createI18n } = require('vue-i18n')
const version = require('vue-i18n/package.json').version
const productRequire = createRequire(input.libraryManifest)
const { pluralRulesFor } = productRequire('@bosdev/lexaflow-library/plural-rules')
if (!['11.4.22', '11.4.23'].includes(version)) throw new Error('Unexpected runtime')
const warnings = []
const original = console.warn
console.warn = (...args) => warnings.push(String(args[0]))
try {
 const i18n = createI18n({ legacy: false, locale: input.locale, fallbackLocale: false, pluralRules: pluralRulesFor([input.locale], undefined, { mode: input.pipePlurals ?? 'source', decimals: 'last' }), messages: { [input.locale]: input.messages }, missingWarn: false, fallbackWarn: false })
 const values = input.cases.map(test => {
  if (test.api === 't') return i18n.global.t(test.key, test.arguments, ...(test.count === undefined ? [] : [test.count]))
  let value = i18n.global.tm(test.key)
  for (const segment of test.resourcePath) {
   if ((typeof segment === 'number') !== Array.isArray(value) || value === null || typeof value !== 'object' || !Object.hasOwn(value, segment)) throw new Error('Typed resource path mismatch')
   value = value[segment]
  }
  return i18n.global.rt(value, test.arguments, ...(test.count === undefined ? [] : [test.count]))
 })
 process.stdout.write(JSON.stringify({ version, values, warnings }))
} finally { console.warn = original }
