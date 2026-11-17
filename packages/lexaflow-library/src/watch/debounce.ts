export interface Debounce {
  (fn: () => void): void
  cancel(): void
}

export function createDebounce(ms: number): Debounce {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const debounced: Debounce = (fn) => {
    cancel()
    timer = setTimeout(() => {
      timer = undefined
      fn()
    }, ms)
  }
  debounced.cancel = cancel
  return debounced
}
