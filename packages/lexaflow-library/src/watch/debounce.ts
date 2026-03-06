export function createDebounce(ms: number): (fn: () => void) => void {
  let timer: ReturnType<typeof setTimeout> | undefined

  function debounced(fn: () => void): void {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      fn()
    }, ms)
  }

  return debounced
}
