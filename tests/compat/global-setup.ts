import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export default async function setup(): Promise<void> {
  await mkdir(join(import.meta.dirname, '.work'), { recursive: true })
}
