import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { assertInstalledProduct, currentConsumers } from '../../consumers/helpers/packages.ts'
import { repositoryRoot, runProcess, workRoot } from '../../consumers/helpers/process.ts'
import { assertDispatch, assertOfflineTransport } from '../network-guard.ts'
import { AdapterEvidenceSchema, type AdapterInput, type ToolAdapter } from '../schemas.ts'

const directory = dirname(fileURLToPath(import.meta.url))
const ReportSchema = z.object({ failed: z.number(), pending: z.number(), protected: z.number().default(0), diagnostics: z.array(z.object({ severity: z.string() }).passthrough()).optional() }).passthrough()

async function optionalJson(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null; throw error }
}

export const lexaflowAdapter: ToolAdapter = {
  tool: 'lexaflow',
  async run(input: AdapterInput) {
    assertOfflineTransport(input.fixture, 'fake')
    assertDispatch(input.limits, 0)
    const prepared = await currentConsumers()
    const artifact = prepared.artifacts.find(item => item.name === '@bosdev/lexaflow-library')
    if (artifact === undefined) throw new Error('Missing current library tarball')
    const installedRoot = join(workRoot, 'api')
    await assertInstalledProduct(join(installedRoot, 'node_modules/@bosdev/lexaflow-library'), artifact, installedRoot)
    const cli = prepared.artifacts.find(item => item.name === '@bosdev/lexaflow')
    if (cli === undefined) throw new Error('Missing current CLI tarball')
    await assertInstalledProduct(join(installedRoot, 'node_modules/@bosdev/lexaflow'), cli, installedRoot)
    const { projectDir, fixture, scenario, boundary } = input
    const unsupported = (reason: string) => AdapterEvidenceSchema.parse({ version: artifact.version, boundary, status: 'unsupported', reason, output: null, requests: 0, exitCode: null, report: null, observations: [] })
    if (fixture.compatibility === 'unsupported') return unsupported('This tool-specific state/review/history fixture has no neutral mapping through the translation adapter; separate product coverage is not comparative evidence')
    if (input.limits.maxOutputTokens !== undefined) return unsupported('Custom injected adapter has no output-token enforcement')
    if (boundary === 'installed-cli' && scenario.fault === 'abort') return unsupported('SDK AbortSignal is not an installed CLI option; CLI signal behavior has separate Phase4 evidence')
    await mkdir(join(projectDir, 'output'), { recursive: true })
    await mkdir(join(projectDir, '.home'), { recursive: true })
    await writeFile(join(projectDir, 'source.json'), JSON.stringify(scenario.source))
    await writeFile(join(projectDir, 'input.json'), JSON.stringify(input))
    if (scenario.initialTarget !== null) await writeFile(join(projectDir, 'output', `${fixture.targetLocale}.json`), JSON.stringify(scenario.initialTarget))
    await cp(join(directory, 'lexaflow-provider.mjs'), join(projectDir, 'provider.mjs'))
    await cp(join(directory, 'lexaflow-program.mjs'), join(projectDir, 'program.mjs'))
    await writeFile(join(projectDir, 'lexaflow.config.ts'), "export { config as default } from './provider.mjs'\n")
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: join(projectDir, '.home'), CODEX_HOME: join(projectDir, '.home/.codex'), CLAUDE_CONFIG_DIR: join(projectDir, '.home/.claude'),
      CI: 'true', NO_COLOR: '1', LANG: 'C.UTF-8',
      LEXAFLOW_COMPAT_MANIFEST: join(workRoot, 'api/package.json'),
      NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')}`,
      PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false', PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false', PNPM_CONFIG_OFFLINE: 'true', COREPACK_ENABLE_NETWORK: '0',
    }
    const command = boundary === 'sdk-injection' ? process.execPath : join(workRoot, 'api/node_modules/.bin/lexaflow')
    const args = boundary === 'sdk-injection' ? ['program.mjs'] : ['translate', '--mode', scenario.mode, '--human-edits', scenario.humanEdits, '--non-interactive', '--json']
    const result = await runProcess(command, args, { cwd: projectDir, env, timeoutMs: Math.min(60_000, Math.max(1, input.limits.deadlineAt - Date.now())) })
    await writeFile(join(projectDir, 'stdout.log'), result.stdout)
    await writeFile(join(projectDir, 'stderr.log'), result.stderr)
    const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(result.stdout))
    const report = boundary === 'sdk-injection' ? parsed.report : parsed
    const summary = ReportSchema.safeParse(report)
    const protectedOnly = summary.success && summary.data.failed === 0 && summary.data.pending > 0 && summary.data.pending === summary.data.protected && !summary.data.diagnostics?.some(item => item.severity === 'error')
    const refused = !summary.success || summary.data.failed > 0 || (summary.data.pending > 0 && !protectedOnly) || summary.data.diagnostics?.some(item => item.severity === 'error') === true || (result.code !== 0 && !(result.code === 3 && protectedOnly))
    const output = await optionalJson(join(projectDir, 'output', `${fixture.targetLocale}.json`))
    let requests = 0
    try { requests = (await readFile(join(projectDir, 'requests.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).length }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
    if (requests > input.limits.maxRequests) throw new Error('COMPAT_REQUEST_LIMIT: adapter exceeded admission')
    return AdapterEvidenceSchema.parse({ version: artifact.version, boundary, status: refused ? 'refused' : 'completed', reason: refused ? 'Product reported diagnostics, pending work or provider refusal; see retained report' : null, output, requests, exitCode: result.code, report: { report, error: parsed.error ?? null }, observations: ['Packed installed product; custom config adapter injection; echo is structural evidence only', 'Usage was not supplied by fake provider and remains unknown', ...(protectedOnly ? ['Human preservation completed with protected pending work; CLI exit 3 is retained and remains unsuccessful for CI'] : [])] })
  },
}
