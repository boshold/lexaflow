import { describe, it, expect } from 'vitest'
import { isExcludedPath, isSourceFile, resolveWatchRoots, escapeKeyPattern, matchKeys } from '../../../src/utils/glob.js'

describe('resolveWatchRoots', () => {
  it('returns the static base of each glob', () => {
    expect(resolveWatchRoots(['locales/source/**/*.json'], '/p')).toEqual(['/p/locales/source'])
  })

  it('falls back to cwd for globs without a static base', () => {
    expect(resolveWatchRoots(['**/*.json'], '/p')).toEqual(['/p'])
  })

  it('keeps plain file paths and dedupes roots', () => {
    expect(resolveWatchRoots(['src/*.json', 'src/**/*.yaml', 'en.json'], '/p')).toEqual(['/p/src', '/p/en.json'])
  })
})

describe('isSourceFile', () => {
  it('matches relative paths against source globs', () => {
    expect(isSourceFile('locales/source/common.json', ['locales/source/**/*.json'])).toBe(true)
    expect(isSourceFile('locales/source/readme.md', ['locales/source/**/*.json'])).toBe(false)
  })
})

describe('isExcludedPath', () => {
  it('detects excluded directories below cwd', () => {
    expect(isExcludedPath('/p/node_modules/x/en.json', '/p')).toBe(true)
    expect(isExcludedPath('/p/locales/.git', '/p')).toBe(true)
    expect(isExcludedPath('/p/locales/en.json', '/p')).toBe(false)
  })

  it('ignores excluded names above cwd', () => {
    expect(isExcludedPath('/dist/p/locales/en.json', '/dist/p')).toBe(false)
  })
})

describe('escapeKeyPattern', () => {
  const keys = ['shelf.loans', 'shelf.loans*', 'list[0].title', 'list0.title', 'a(b)', 'a+b', 'a!b', 'a{b,c}', 'ab', 'a|b', 'a@b']
  it.each(keys)('matches exactly %s', key => {
    expect(matchKeys(keys, escapeKeyPattern(key))).toEqual([key])
  })
})
