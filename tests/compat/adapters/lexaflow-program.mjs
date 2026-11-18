import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { config, controller } from './provider.mjs'

const require = createRequire(process.env.LEXAFLOW_COMPAT_MANIFEST)
const entry = require.resolve('@bosdev/lexaflow-library')
if (!entry.includes('/tests/consumers/.work/api/node_modules/')) throw new Error('Expected installed packed library')
const library = await import(pathToFileURL(entry).href)
library.setLogLevel(-999)
const input = JSON.parse(await readFile('input.json', 'utf8'))
const engine = library.createEngine(config, { cwd: process.cwd() })
try {
  const report = await engine.translate({ mode: input.scenario.mode, humanEdits: input.scenario.humanEdits, signal: controller.signal })
  await writeFile('report.json', JSON.stringify(report))
  console.log(JSON.stringify({ report, error: null }))
} catch (error) {
  console.log(JSON.stringify({ report: null, error: { code: error.code ?? 'ERROR', message: error.message } }))
  process.exitCode = 1
}
