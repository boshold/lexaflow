import { consola } from 'consola'

const loggers = new Set<ReturnType<typeof consola.withTag>>()

export function createLogger(tag: string) {
  const logger = consola.withTag(tag)
  loggers.add(logger)
  return logger
}

export function setLogLevel(level: number): void {
  consola.level = level
  for (const logger of loggers) logger.level = level
}
