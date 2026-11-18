import { baseCompile, type ResourceNode } from '@intlify/message-compiler'

export type VueCompileResult = { ok: true, ast: ResourceNode } | { ok: false, errors: string[] }

/** Compiles a vue-i18n message; shared by the message gate and count hints. */
export function compileVueMessage(value: string): VueCompileResult {
  // The compiler silently drops a dangling opening brace with no placeholder token.
  if (/\{\s*$/.test(value)) return { ok: false, errors: ['Unterminated closing brace'] }
  const errors: string[] = []
  try {
    const result = baseCompile(value, { jit: true, optimize: false, location: true, onError: error => { errors.push(error.message) } })
    return errors.length > 0 ? { ok: false, errors } : { ok: true, ast: result.ast }
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false, errors: [error.message] }
    throw error
  }
}
