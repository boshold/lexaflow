import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

const ResultSchema = z.object({
  esmReadsCjs: z.number(), cjsReadsEsm: z.number(), unchanged: z.boolean(), cloned: z.boolean(), typed: z.boolean(),
})

describe('usage carriers across package entrypoints', () => {
  it('shares immutable failure observations between ESM and CJS consumers', () => {
    const source = `
      import { createRequire } from 'node:module';
      import { getAdapterErrorUsage, withAdapterUsage } from './dist/index.js';
      const cjs = createRequire(import.meta.url)('./dist/index.cjs');
      const original = new TypeError('fixture');
      const usage = { requests: 1, inputTokens: null, outputTokens: 2, costUsd: null, paidEquivalentUsd: null, model: 'fixture' };
      const fromCjs = cjs.withAdapterUsage(original, usage);
      const fromEsm = withAdapterUsage(original, usage);
      usage.requests = 9;
      const read = getAdapterErrorUsage(fromCjs);
      read.requests = 99;
      process.stdout.write(JSON.stringify({
        esmReadsCjs: getAdapterErrorUsage(fromCjs).requests,
        cjsReadsEsm: cjs.getAdapterErrorUsage(fromEsm).requests,
        unchanged: getAdapterErrorUsage(original) === undefined,
        cloned: original !== fromCjs && original !== fromEsm,
        typed: fromCjs instanceof TypeError && fromEsm instanceof TypeError,
      }));
    `
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' })
    expect(ResultSchema.parse(JSON.parse(output))).toEqual({ esmReadsCjs: 1, cjsReadsEsm: 1, unchanged: true, cloned: true, typed: true })
  })
})
