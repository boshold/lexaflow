import { registerHooks } from 'node:module'

const fakeLibrary = new URL('./recipe-library.mjs', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@bosdev/lexaflow-library') return { url: fakeLibrary, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
