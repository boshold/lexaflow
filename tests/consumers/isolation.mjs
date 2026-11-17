import { builtinModules, registerHooks } from 'node:module'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = process.env.LEXAFLOW_CONSUMER_ROOT
if (!root) throw new Error('CONSUMER_ROOT_REQUIRED')
const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]))
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context)
    if (builtins.has(specifier) || result.url.startsWith('node:') || result.url.startsWith('data:')) return result
    if (result.url.startsWith('file:')) {
      const path = relative(root, realpathSync(fileURLToPath(result.url)))
      if (path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))) return result
    }
    const error = new Error(`Cannot find package '${specifier}' inside the isolated consumer`)
    error.code = 'ERR_MODULE_NOT_FOUND'
    throw error
  },
})
