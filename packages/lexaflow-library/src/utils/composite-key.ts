export function compositeKey(namespace: string, key: string): string {
  return `${namespace}::${key}`
}
