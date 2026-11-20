/** `parent` equals `child` or is one of its ancestors */
export function isPathPrefix(parent: readonly unknown[], child: readonly unknown[]): boolean {
  return parent.length <= child.length && parent.every((part, index) => part === child[index])
}
