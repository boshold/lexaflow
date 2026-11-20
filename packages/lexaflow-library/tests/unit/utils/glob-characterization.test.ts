import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { escapeKeyPattern, isSourceFile, matchKeys, resolveSourceFiles, resolveWatchRoots } from '../../../src/utils/glob.js'

const isWindows = process.platform === 'win32'

describe('matchKeys characterization', () => {
  const keys = [
    'checkout', 'checkout.title', 'checkout.a.b', 'checkout.', 'checkoutx', 'cart.checkout.title', 'Checkout.title',
    '.hidden', 'x.hidden', 'a.b.c', 'a.a', 'a.b', 'a', 'b', 'a.x', 'list[0].title', 'list0.title', 'a*b', 'axb',
    'door.lock', 'bike.lock_front', 'bike.lockx', '1', '2', 'checkout/x', 'dup', 'dup',
  ]

  it.each([
    ['checkout.*', ['checkout.title', 'checkout.a.b', 'checkout.']],
    ['checkout.**', ['checkout.title', 'checkout.a.b', 'checkout.']],
    ['checkout.?', []],
    ['*.title', ['checkout.title', 'cart.checkout.title', 'Checkout.title', 'list[0].title', 'list0.title']],
    ['**.title', ['checkout.title', 'cart.checkout.title', 'Checkout.title', 'list[0].title', 'list0.title']],
    ['checkout.**.b', ['checkout.a.b']],
    ['a.*.c', ['a.b.c']],
    ['Checkout.*', ['Checkout.title']],
    ['{door.lock,bike.lock_*}', ['door.lock', 'bike.lock_front']],
    ['checkout.{a,b}.*', ['checkout.a.b']],
    ['{1..3}', ['1', '2']],
    ['.hidden', ['.hidden']],
    ['*hidden', ['x.hidden']],
    ['a\\*b', ['a*b']],
    ['list[0].title', ['list[0].title', 'list0.title']],
    ['list\\[0\\].title', ['list[0].title']],
    ['a.[ab]', ['a.a', 'a.b']],
    ['a.[!a]', ['a.a']],
    ['+(a|b)', ['a', 'b']],
    ['@(a|b).x', ['a.x']],
    ['checkout/*', ['checkout/x']],
    ['dup', ['dup']],
  ])('%s', (pattern, expected) => {
    expect(matchKeys(keys, pattern)).toEqual(expected)
  })

  it('* and ** match across dots but skip leading-dot keys; only * stops at slashes', () => {
    const all = keys.filter((key, index) => key !== '.hidden' && keys.indexOf(key) === index)
    expect(matchKeys(keys, '**')).toEqual(all)
    expect(matchKeys(keys, '*')).toEqual(all.filter(key => key !== 'checkout/x'))
  })

  it('negation returns every other key, leading-dot keys included', () => {
    expect(matchKeys(keys, '!checkout.*')).toEqual([
      'checkout', 'checkoutx', 'cart.checkout.title', 'Checkout.title', '.hidden', 'x.hidden', 'a.b.c', 'a.a', 'a.b', 'a', 'b', 'a.x',
      'list[0].title', 'list0.title', 'a*b', 'axb', 'door.lock', 'bike.lock_front', 'bike.lockx', '1', '2', 'checkout/x', 'dup',
    ])
    expect(matchKeys(keys, '!*')).toEqual(['.hidden', 'checkout/x'])
  })

  it('negated extglob', () => {
    expect(matchKeys(['checkout.title', 'checkoutx', 'cart.title', 'Checkout.title'], '!(checkout)*')).toEqual(['cart.title', 'Checkout.title'])
  })

  it.skipIf(isWindows)('backslash escapes the next character', () => {
    expect(matchKeys(['checkoutx', 'checkout\\x', 'checkout.x'], 'checkout\\x')).toEqual(['checkoutx', 'checkout\\x'])
  })

  it('rejects an empty pattern', () => {
    expect(() => matchKeys(keys, '')).toThrow(TypeError)
  })

  it('escaped keys match literally', () => {
    const special = ['a.*', 'a^b', 'a$b', 'a,b', 'a b', 'a\\b', 'list[0].title', '.hidden', 'äöü.ß']
    for (const key of special) expect(matchKeys([...special, 'a.x', 'ab'], escapeKeyPattern(key))).toEqual([key])
  })
})

describe('isSourceFile characterization', () => {
  it.each([
    ['locales/source/de.json', ['locales/source/**/*.json'], true],
    ['locales/source/nested/deep/de.json', ['locales/source/**/*.json'], true],
    ['locales/source/de.JSON', ['locales/source/**/*.json'], false],
    ['locales/source/.hidden.json', ['locales/source/**/*.json'], false],
    ['locales/source/.dir/de.json', ['locales/source/**/*.json'], false],
    ['locales/source/de.json5', ['locales/source/**/*.{json,json5}'], true],
    ['./locales/de.json', ['locales/*.json'], false],
    ['locales/de.json', ['./locales/*.json'], true],
    ['de.json', ['*.json'], true],
    ['sub/de.json', ['*.json'], false],
    ['locales/skip.json', ['locales/*.json', '!locales/skip.json'], true],
    ['other/x.json', ['!locales/**'], true],
    ['locales/x.json', ['!locales/**'], false],
  ])('%s against %j is %s', (path, patterns, expected) => {
    expect(isSourceFile(path, patterns)).toBe(expected)
  })

  it.skipIf(isWindows)('treats backslashes as literal characters on posix', () => {
    expect(isSourceFile('locales\\de.json', ['locales/*.json'])).toBe(false)
  })
})

describe('resolveWatchRoots characterization', () => {
  it.each([
    ['locales/{a,b}/*.json', '/p/locales'],
    ['{a,b}/*.json', '/p'],
    ['!locales/x/*.json', '/p/locales/x'],
    ['./locales/*.json', '/p/locales'],
    ['/abs/dir/**', '/abs/dir'],
    ['a/b[0]/c/*.json', '/p/a'],
    ['a/+(b|c)/*.json', '/p/a'],
    ['a/b?/c', '/p/a'],
    ['../up/**/*.json', '/up'],
    ['dir/', '/p/dir'],
  ])('%s -> %s', (pattern, expected) => {
    expect(resolveWatchRoots([pattern], '/p')).toEqual([expected])
  })

  it.skipIf(isWindows)('keeps escaped glob characters in the base', () => {
    expect(resolveWatchRoots(['a/\\*/x.json'], '/p')).toEqual(['/p/a/\\*/x.json'])
  })
})

describe('resolveSourceFiles characterization', () => {
  let root = ''
  const files = [
    'a.json', 'b.yaml', '.root.json', 'sub/c.json', 'sub/deep/d.json', 'sub/.hidden.json', 'sub/x.JSON', '.dot/a.json',
    'node_modules/pkg/a.json', '.git/a.json', 'dist/a.json', 'sub/dist/a.json', '.output/a.json', '.nuxt/a.json', '.next/a.json',
  ]

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'lexaflow-glob-'))
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), '{}')
    }
  })

  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const resolved = (patterns: string[]) => resolveSourceFiles(patterns, root).map(file => file.slice(root.length + 1).split('\\').join('/'))

  it.each([
    [['**/*.json'], ['a.json', 'sub/c.json', 'sub/deep/d.json']],
    [['**'], ['a.json', 'b.yaml', 'sub/c.json', 'sub/deep/d.json', 'sub/x.JSON']],
    [['*.{json,yaml}'], ['a.json', 'b.yaml']],
    [['sub/*.json', 'a.json'], ['a.json', 'sub/c.json']],
    [['**/*.json', '!sub/**'], ['a.json']],
    [['!sub/**'], ['.dot/a.json', '.root.json', 'a.json', 'b.yaml', 'sub/.hidden.json']],
    [['!sub/**', 'sub/c.json'], ['sub/c.json']],
    [['sub/c.json', '!sub/**'], []],
    [['**/*.json', '**/*.json'], ['a.json', 'sub/c.json', 'sub/deep/d.json']],
    [['./**/*.json'], ['a.json', 'sub/c.json', 'sub/deep/d.json']],
    [['**/.*.json'], ['.root.json', 'sub/.hidden.json']],
    [['dist/*.json', 'node_modules/**'], []],
  ])('%j', (patterns, expected) => {
    expect(resolved(patterns)).toEqual(expected)
  })

  it('returns sorted absolute paths', () => {
    expect(resolveSourceFiles(['sub/**/*.json', 'a.json'], root)).toEqual([join(root, 'a.json'), join(root, 'sub/c.json'), join(root, 'sub/deep/d.json')])
  })
})
