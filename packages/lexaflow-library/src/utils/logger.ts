import { consola } from 'consola'
import type { ConsolaInstance } from 'consola/core'

const loggers = new Set<ReturnType<typeof consola.withTag>>()

export function createLogger(tag: string): ConsolaInstance {
  const logger = consola.withTag(tag)
  loggers.add(logger)
  return logger
}

export function setLogLevel(level: number): void {
  consola.level = level
  for (const logger of loggers) logger.level = level
}
