/** consola level for --quiet (warnings and errors), the default (info) and --verbose (debug) */
export function toLogLevel(opts: { verbose?: unknown; quiet?: unknown }): number {
  if (opts.quiet === true) return 2
  if (opts.verbose === true) return 4
  return 3
}
