import { extname } from 'node:path'
import { parseJson } from './json.js'
import { parseJson5 } from './json5.js'
import { parseYaml } from './yaml.js'
import JSON5 from 'json5'
import { stringify as stringifyYaml } from 'yaml'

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

/** Writes source data in the format of the file extension (`.json5`, `.yaml`/`.yml`, else JSON). */
export function serializeSourceFile(filePath: string, data: Record<string, unknown>): string {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.json5') return `${JSON5.stringify(data, null, 2)}\n`
  if (ext === '.yaml' || ext === '.yml') return stringifyYaml(data)
  return `${JSON.stringify(data, null, 2)}\n`
}
