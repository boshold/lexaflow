export async function withLiveHeartbeat<T>(operation: () => Promise<T>, write: (message: string) => void = console.info): Promise<T> {
  const timer = setInterval(() => write('Live validation is running; admission limits remain unchanged.'), 30_000)
  timer.unref()
  try { return await operation() }
  finally { clearInterval(timer) }
}
