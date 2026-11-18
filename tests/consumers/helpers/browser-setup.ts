import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { runProcess, setupEnvironment, workRoot } from './process.ts'

const [cliPath, browserPath] = process.argv.slice(2)
assert.ok(cliPath && browserPath && process.argv.length === 4, 'Usage: node tests/consumers/helpers/browser-setup.ts <absolute-agent-browser> <absolute-chrome>')
assert.ok(isAbsolute(cliPath) && isAbsolute(browserPath), 'Browser setup requires explicit absolute executable paths')
const executable = await realpath(cliPath)
const browser = await realpath(browserPath)
for (const file of [executable, browser]) await access(file, constants.X_OK)
await mkdir(join(workRoot, 'browser-setup-home'), { recursive: true })
const env = { ...setupEnvironment(), HOME: join(workRoot, 'browser-setup-home') }
const cliVersion = await runProcess(executable, ['--version'], { cwd: workRoot, env })
assert.equal(cliVersion.code, 0, cliVersion.stderr)
const version = cliVersion.stdout.trim()
assert.equal(version, 'agent-browser 0.41.1', 'Consumer browser protocol is pinned')
const browserVersion = await runProcess(browser, ['--version'], { cwd: workRoot, env })
assert.equal(browserVersion.code, 0, browserVersion.stderr)
assert.match(browserVersion.stdout, /(?:Chrome|Chromium)\s+(?:for Testing\s+)?\d+\./)
const digest = async (file: string): Promise<string> => createHash('sha256').update(await readFile(file)).digest('hex')
const tools = z.object({ executable: z.string().min(1), browser: z.string().min(1), executableHash: z.string().regex(/^[a-f0-9]{64}$/), browserHash: z.string().regex(/^[a-f0-9]{64}$/), version: z.literal('agent-browser 0.41.1') }).strict().parse({ executable, browser, executableHash: await digest(executable), browserHash: await digest(browser), version })
const metadata = join(workRoot, 'browser-tools.json')
await writeFile(`${metadata}.tmp`, JSON.stringify(tools, null, 2))
await rename(`${metadata}.tmp`, metadata)
await writeFile(join(workRoot, 'browser-setup.json'), JSON.stringify({ ...tools, browserVersion: browserVersion.stdout.trim(), node: process.version }, null, 2))
console.log(JSON.stringify({ version, browserVersion: browserVersion.stdout.trim(), node: process.version }))
