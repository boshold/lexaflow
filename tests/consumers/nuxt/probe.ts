import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { consumerEnvironment, runProcess } from '../helpers/process.ts'
import { currentNuxtConsumer, nuxtWorkspace } from '../helpers/nuxt.ts'

await currentNuxtConsumer()
const probes: Array<[string, string[], string]> = [['graph-probe.mjs', [], 'nuxt-graph.json'], ['parser-oracle.mjs', [join(nuxtWorkspace, 'package.json')], 'nuxt-parser-older.json']]
for (const [file, args, artifact] of probes) {
  const result = await runProcess(process.execPath, [join(nuxtWorkspace, file), ...args], { cwd: nuxtWorkspace, env: await consumerEnvironment(nuxtWorkspace) })
  assert.equal(result.code, 0, result.stderr)
  await writeFile(join(nuxtWorkspace, artifact), result.stdout)
  console.log(result.stdout)
}
