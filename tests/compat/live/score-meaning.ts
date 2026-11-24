import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

const [directory, assessmentFile, sealedHash, ...extra] = process.argv.slice(2)
assert.ok(directory && assessmentFile && sealedHash && extra.length === 0,
  'Use <run directory> <assessment file> <sealed assessment SHA-256>')
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const locale = z.enum(['en', 'pl', 'ja'])
const mode = z.enum(['off', 'baseline', 'candidate'])
const id = z.uuid()
const sealed = await readFile(assessmentFile)
assert.equal(digest(sealed), sealedHash, 'Assessment differs from its recorded hash')
const assessment = z.object({
  candidate: z.string().regex(/^[a-f0-9]{7,40}$/), blindSha256: z.string().regex(/^[a-f0-9]{64}$/), reviewer: z.string().min(1),
  rows: z.array(z.object({ id, verdict: z.enum(['correct', 'incorrect', 'withheld']) })).min(1),
}).parse(JSON.parse(sealed.toString()))
const blind = await readFile(join(directory, 'blind.json'))
assert.equal(digest(blind), assessment.blindSha256, 'Assessment refers to different blind outputs')
const outputs = z.array(z.object({ id, locale, source: z.string(), output: z.string().nullable() })).parse(JSON.parse(blind.toString()))
const dispatch = z.object({ commit: z.string().regex(/^[a-f0-9]{40}$/), corpusHash: z.string().regex(/^[a-f0-9]{64}$/) }).parse(JSON.parse(await readFile(join(directory, 'dispatch.json'), 'utf8')))
assert.ok(dispatch.commit.startsWith(assessment.candidate), 'Assessment refers to a different commit')
const keys = z.array(z.object({ id, locale, mode, valid: z.boolean(), withheld: z.boolean(), key: z.string() }))
  .parse(JSON.parse(await readFile(join(directory, 'key.json'), 'utf8')))
const verdicts = new Map(assessment.rows.map(row => [row.id, row.verdict]))
const remaining = new Map(outputs.map(row => [row.id, row]))
assert.equal(remaining.size, outputs.length, 'Duplicate blind ID')
assert.equal(verdicts.size, assessment.rows.length, 'Duplicate assessment ID')
assert.equal(verdicts.size, remaining.size, 'Incomplete assessment')
const conditions = new Set<string>()
const sources = new Map<string, boolean>()
const byMode = Object.fromEntries(mode.options.map(name => [name, new Map<string, Record<string, number>>()]))
for (const key of keys) {
  const output = remaining.get(key.id)
  const verdict = verdicts.get(key.id)
  assert.ok(output && verdict, 'Unknown, duplicate or unassessed key')
  remaining.delete(key.id)
  assert.equal(key.locale, output.locale)
  assert.equal(key.key, digest(output.source).slice(0, 12))
  assert.equal(key.withheld, output.output === null)
  assert.equal(verdict === 'withheld', key.withheld, 'Withheld verdict disagrees with output')
  if (sources.has(key.key)) assert.equal(key.valid, sources.get(key.key), 'Inconsistent source label')
  sources.set(key.key, key.valid)
  const condition = JSON.stringify([key.key, key.locale, key.mode, key.valid])
  assert.ok(!conditions.has(condition), 'Duplicate challenge condition')
  conditions.add(condition)
  for (const group of [key.locale, 'all']) {
    const buckets = byMode[key.mode]
    const counts = buckets.get(group) ?? {}
    const outcome = (key.valid ? 'valid_' : 'flawed_') + verdict
    counts[outcome] = (counts[outcome] ?? 0) + 1
    buckets.set(group, counts)
  }
}
assert.equal(remaining.size, 0, 'Missing challenge keys')
for (const [source, valid] of sources) {
  for (const target of locale.options) for (const arm of mode.options) {
    assert.ok(conditions.has(JSON.stringify([source, target, arm, valid])), 'Incomplete challenge comparison')
  }
}
console.log(JSON.stringify({ ...dispatch, sealedSha256: sealedHash, reviewer: assessment.reviewer,
  byMode: Object.fromEntries(mode.options.map(name => [name, Object.fromEntries(byMode[name])])) }, null, 2))
