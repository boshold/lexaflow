const guarded = new WeakSet<NodeJS.WriteStream>()
const broken = new WeakSet<NodeJS.WriteStream>()

/**
 * A reader that closes early (`lexaflow qa --json | head`) is not an error of the command: further
 * output is dropped and the command still ends with its own exit code.
 */
export function ignoreBrokenPipe(stream: NodeJS.WriteStream): void {
  if (guarded.has(stream)) return
  guarded.add(stream)
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error
    broken.add(stream)
  })
}

function flush(stream: NodeJS.WriteStream): Promise<void> {
  ignoreBrokenPipe(stream)
  if (broken.has(stream) || stream.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    stream.once('error', () => resolve())
    stream.write('', () => resolve())
  })
}

/** process.exit drops buffered output to a pipe (for example `lexaflow qa --json | jq`); flush first. */
export async function exitAfterFlush(code: number): Promise<never> {
  process.exitCode = code
  await Promise.all([flush(process.stdout), flush(process.stderr)])
  process.exit(code)
}
