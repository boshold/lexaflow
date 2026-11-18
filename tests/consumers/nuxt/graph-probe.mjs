import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expectedByLocale } from './fixture-data.mjs'

function info(entry, name) {
  let directory = dirname(entry)
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
      if (manifest.name === name) return { name, version: manifest.version, directory, entry }
    } catch {}
    const parent = dirname(directory)
    assert.notEqual(parent, directory)
    directory = parent
  }
}
function direct(name) { return info(fileURLToPath(import.meta.resolve(name)), name) }
function edge(parent, name) { return info(createRequire(parent.entry).resolve(name), name) }
const library = direct('@bosdev/lexaflow-library')
const cli = direct('@bosdev/lexaflow')
const module = direct('@bosdev/lexaflow-nuxt')
const nuxt = direct('nuxt')
const i18n = direct('@nuxtjs/i18n')
const runtime = edge(i18n, 'vue-i18n')
const core = edge(runtime, '@intlify/core-base')
const plugin = edge(i18n, '@intlify/unplugin-vue-i18n')
const bundle = edge(plugin, '@intlify/bundle-utils')
console.log(JSON.stringify({ library, cli, module, cliLibrary: edge(cli, '@bosdev/lexaflow-library'), moduleLibrary: edge(module, '@bosdev/lexaflow-library'), nuxt, i18n, vue: edge(nuxt, 'vue'), runtime, core, runtimeVue: edge(runtime, 'vue'), runtimeCompiler: edge(core, '@intlify/message-compiler'), buildCompiler: edge(bundle, '@intlify/message-compiler'), productCompiler: edge(library, '@intlify/message-compiler'), expectedByLocale }))
