import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const input = JSON.parse(await readFile(process.argv[2], 'utf8'))
const require = createRequire(process.env.LEXAFLOW_RUNTIME_MANIFEST)
const { createI18n } = require('vue-i18n')
const version = require('vue-i18n/package.json').version
if (version !== '11.4.23') throw new Error(`Unexpected runtime profile ${version}`)
const i18n = createI18n({ legacy: false, locale: input.locale, fallbackLocale: false, messages: { [input.locale]: input.messages }, missingWarn: false, fallbackWarn: false })
const values = input.cases.map(test => {
  if (test.api === 't') {
    const keys = Object.keys(test.arguments)
    const args = keys.length > 0 && keys.every(key => /^\d+$/.test(key)) ? keys.map(key => test.arguments[key]) : test.arguments
    return i18n.global.t(test.key, args, ...(test.count === undefined ? [] : [test.count]))
  }
  let resource = i18n.global.tm(test.key)
  for (const segment of test.resourcePath) {
    if (typeof segment === 'number' ? !Array.isArray(resource) : Array.isArray(resource)) throw new Error('Typed runtime path changed container kind')
    if (resource === null || typeof resource !== 'object' || !Object.hasOwn(resource, segment)) throw new Error('Missing runtime resource path')
    resource = resource[segment]
  }
  return i18n.global.rt(resource, test.arguments, ...(test.count === undefined ? [] : [test.count]))
})
console.log(JSON.stringify({ version, values }))
