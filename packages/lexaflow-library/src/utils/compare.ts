/** Plain UTF-16 code-unit order, the same as `Array.prototype.sort()` and `jsonsort`. */
export function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}
