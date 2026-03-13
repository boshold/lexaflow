import { extname } from 'node:path'
import { parseJson } from './json.js'
import { parseJson5 } from './json5.js'
import { parseYaml } from './yaml.js'

const SUPPORTED_FORMATS = ['.json', '.json5', '.yaml', '.yml'] as const

const parserMap: Record<string, (content: string) => Record<string, unknown>> = {
  '.json': parseJson,
  '.json5': parseJson5,
  '.yaml': parseYaml,
  '.yml': parseYaml,
}

export function parseSourceFile(filePath: string, content: string): Record<string, unknown> {
  const ext = extname(filePath).toLowerCase()
  const parser = parserMap[ext]

  if (!parser) {
    throw new Error(
      `Unsupported file format "${ext}" for "${filePath}". Supported formats: ${SUPPORTED_FORMATS.join(', ')}`,
    )
  }

  try {
    return parser(content)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Error parsing "${filePath}": ${message}`)
  }
}
