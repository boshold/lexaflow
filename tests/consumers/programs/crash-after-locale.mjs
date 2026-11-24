import { promises as fs } from 'node:fs'
import { resolve } from 'node:path'

// Interrupt the installed writer immediately after replacing its first locale.
const rename = fs.rename.bind(fs)
fs.rename = async (from, to) => {
  await rename(from, to)
  if (to === resolve('locales/en.json') && String(from).endsWith('.stage')) process.kill(process.pid, 'SIGKILL')
}
