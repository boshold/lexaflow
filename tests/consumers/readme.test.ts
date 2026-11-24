import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'
import { currentNuxtConsumer, nuxtWorkspace } from './helpers/nuxt.ts'
import { hash } from './helpers/packages.ts'
import { consumerEnvironment, repositoryRoot, runProcess, setupEnvironment, type ProcessResult } from './helpers/process.ts'

function output(result: ProcessResult): unknown {
  expect(result.code, result.stderr || result.stdout).toBe(0)
  return JSON.parse(result.stdout)
}
const ObjectSchema = z.record(z.string(), z.unknown())

it('runs the README quick start with packed packages and no provider credentials', async () => {
  await currentNuxtConsumer()
  const workspace = nuxtWorkspace
  const cwd = await mkdtemp(join(workspace, 'readme-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const env = await consumerEnvironment(workspace)
  const run = (args: string[]) => runProcess(join(workspace, 'node_modules/.bin/lexaflow'), args, { cwd, env })
  const readme = await readFile(join(repositoryRoot, 'README.md'), 'utf8')
  const snippet = (language: string) => {
    const block = readme.split(`   \`\`\`${language}\n`)[1]?.split('   ```')[0]
    return z.string().min(1).parse(block)
  }
  const git = await runProcess('git', ['init', '--quiet'], { cwd })
  expect(git.code, git.stderr).toBe(0)
  const registryConfig = z.string().min(1).parse(readme.split('```ini\n')[1]?.split('\n```')[0])
  await writeFile(join(cwd, '.npmrc'), registryConfig)
  await writeFile(join(cwd, 'pnpm-workspace.yaml'), 'packages: []\n')
  const registry = await runProcess('pnpm', ['config', 'get', '@bosdev:registry'], {
    cwd, env: { ...setupEnvironment(), NODE_AUTH_TOKEN: 'offline-example' },
  })
  expect(registry.code, registry.stderr).toBe(0)
  expect(new URL(registry.stdout.trim()).href).toBe('https://registry.npmjs.org/')
  const initialized = await run(['init'])
  expect(initialized.code, initialized.stderr).toBe(0)
  expect((await run(['validate'])).code).toBe(0)
  const starter = await run(['translate', '--dry', '--json'])
  expect(ObjectSchema.parse(output(starter))).toMatchObject({ pending: 4, failed: 0 })
  const source = snippet('json')
  await writeFile(join(cwd, 'locales/source/common.json'), source)
  await writeFile(join(cwd, 'lexaflow.config.ts'), snippet('ts'))
  const snapshot = async () => {
    const files = await readdir(cwd, { recursive: true, withFileTypes: true })
    const paths = files.filter(file => file.isFile()).map(file => join(file.parentPath, file.name)).sort()
    return Promise.all(paths.map(async path => {
      return [relative(cwd, path), hash(await readFile(path))]
    }))
  }
  const before = await snapshot()
  expect((await run(['validate'])).code).toBe(0)
  const dry = await run(['translate', '--dry', '--json'])
  expect(ObjectSchema.parse(output(dry))).toMatchObject({ pending: 8, failed: 0, estimate: { total: { requests: expect.any(Number) } } })
  const check = await run(['translate', '--check', '--json'])
  expect(check.code).toBe(3)
  expect(ObjectSchema.parse(JSON.parse(check.stdout))).toMatchObject({
    pendingGroups: expect.arrayContaining([expect.objectContaining({ key: 'save', locale: 'de', reason: 'missing' })]),
  })
  const missingKey = await run(['translate', '--non-interactive', '--json'])
  expect(missingKey.code).toBe(2)
  expect(ObjectSchema.parse(JSON.parse(missingKey.stdout))).toMatchObject({
    error: { code: 'CONFIG_INVALID', message: expect.stringContaining('ANTHROPIC_API_KEY') },
  })
  expect(await snapshot()).toEqual(before)

  await writeFile(join(cwd, 'fake.config.mjs'), `import config from './lexaflow.config.ts'
const words = { Hello: 'Hallo', Home: 'Startseite', Settings: 'Einstellungen', 'Save changes': 'Speichern' }
export default {
  ...config,
  adapter: {
    name: 'readme-fixture',
    validateConfig() {},
    async checkStatus() { return { available: true } },
    async translateBatch(request) {
      const translations = request.texts.map(text => ({
        id: text.id,
        translatedValue: text.value.replace(/Hello|Home|Settings|Save changes/g, word => words[word]),
      }))
      return { translations }
    },
  },
}`)
  const translated = await run(['translate', '--config', 'fake.config.mjs', '--json'])
  expect(ObjectSchema.parse(output(translated))).toMatchObject({ translated: 8, pending: 0 })
  expect(JSON.parse(await readFile(join(cwd, 'i18n/locales/de.json'), 'utf8'))).toMatchObject({ greeting: 'Hallo {name}' })
  expect((await run(['qa'])).code).toBe(0)
  expect((await run(['translate', '--check'])).code).toBe(0)
  await writeFile(join(cwd, 'locales/source/common.json'), source.replace('Save changes', 'Save document'))
  const changed = await run(['translate', '--dry'])
  expect(changed.code, changed.stderr).toBe(0)
  expect(changed.stdout.match(/common::save/g)).toHaveLength(2)
  expect(changed.stdout).toContain('2 pending')

  const nuxtConfig = z.string().parse(readme.split('\n```ts\n')[1]?.split('\n```')[0])
  const greeting = z.string().parse(readme.split('\n```vue\n')[1]?.split('\n```')[0])
  await writeFile(join(cwd, 'package.json'), '{"private":true,"type":"module"}')
  await symlink(join(workspace, 'node_modules'), join(cwd, 'node_modules'), 'dir')
  const fixtureOptions = `
    rootDir: import.meta.dirname,
    workspaceDir: import.meta.dirname,
    compatibilityDate: '2026-11-17',
    devtools: { enabled: false },
    telemetry: false,
    postcss: { plugins: { cssnano: { preset: 'default' } } },
    nitro: { prerender: { routes: ['/de'] } },`
  await writeFile(join(cwd, 'nuxt.config.ts'), nuxtConfig.replace('defineNuxtConfig({', 'defineNuxtConfig({' + fixtureOptions))
  await mkdir(join(cwd, 'app/pages'), { recursive: true })
  await writeFile(join(cwd, 'app/pages/index.vue'), `<template>${greeting}</template>`)
  const generated = await runProcess(join(workspace, 'node_modules/.bin/nuxt'), ['generate'], { cwd, env, timeoutMs: 180_000 })
  expect(generated.code, generated.stderr + generated.stdout).toBe(0)
  expect(await readFile(join(cwd, '.output/public/de/index.html'), 'utf8')).toContain('Hallo Ada')
}, 240_000)
