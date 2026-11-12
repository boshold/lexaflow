import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun'

const LOCKFILES: readonly [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
]

const INSTALL_COMMANDS: Record<PackageManager, string> = {
  pnpm: 'pnpm add -D',
  npm: 'npm i -D',
  yarn: 'yarn add -D',
  bun: 'bun add -d',
}

export function detectPackageManager(cwd: string = process.cwd()): PackageManager {
  let dir = resolve(cwd)
  for (;;) {
    const match = LOCKFILES.find(([file]) => existsSync(join(dir, file)))
    if (match) return match[1]
    const parent = dirname(dir)
    if (parent === dir) return 'npm'
    dir = parent
  }
}

export function installHint(packageName: string, cwd?: string): string {
  return `${INSTALL_COMMANDS[detectPackageManager(cwd)]} ${packageName}`
}
