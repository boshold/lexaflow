import { describe, expect, it } from 'vitest'
import { transactionArtifactPath, TransactionJournalSchema, type TransactionJournal } from '../../../src/lock/transaction.js'

const id = '00000000-0000-4000-8000-000000000001'
const before = 'a'.repeat(64)
const after = 'b'.repeat(64)
const lockPath = '/project/.lexaflow-lock.json'
const owner = { pid: 1, startedAt: '2026-11-20T10:00:00.000Z', token: '00000000-0000-4000-8000-000000000002' }

function resource(file: string, beforeHash: string | null = before, replaced = false): TransactionJournal['resources'][number] {
  return {
    path: file, beforeHash, afterHash: after, replaced,
    backupPath: beforeHash === null ? null : transactionArtifactPath(file, id, 'backup'),
    stagedPath: transactionArtifactPath(file, id, 'stage'),
  }
}

const journal: TransactionJournal = {
  version: 1, id, locale: 'de', projectLockPath: lockPath, beforeRevision: 1, afterRevision: 2, state: 'prepared',
  resources: [resource('/project/de.json'), resource(lockPath)], owner,
}

function issues(input: unknown): string[] {
  const result = TransactionJournalSchema.safeParse(input)
  return result.success ? [] : result.error.issues.map(issue => issue.message)
}

const transition = 'Invalid project revision transition'

describe('transaction journal schema', () => {
  it('accepts a locale commit that raises the project revision by one', () => {
    expect(issues(journal)).toEqual([])
    expect(issues({ ...journal, afterRevision: 3 })).toEqual([transition])
    expect(issues({ ...journal, beforeRevision: null })).toEqual([transition])
  })

  it('accepts a commit without project lock only without revisions', () => {
    const standalone = { ...journal, projectLockPath: null, beforeRevision: null, afterRevision: null, resources: [resource('/project/de.json')] }
    expect(issues(standalone)).toEqual([])
    expect(issues({ ...standalone, beforeRevision: 1 })).toEqual([transition])
    expect(issues({ ...standalone, afterRevision: 1 })).toEqual([transition])
    expect(issues({ ...standalone, lockRebuild: true })).toEqual([transition])
  })

  it('accepts an untrusted lock rebuild only from no revision to revision 1 over an existing lock', () => {
    const rebuild = { ...journal, lockRebuild: true, beforeRevision: null, afterRevision: 1 }
    expect(issues(rebuild)).toEqual([])
    expect(issues({ ...rebuild, afterRevision: 2 })).toEqual([transition])
    expect(issues({ ...rebuild, beforeRevision: 7 })).toEqual([transition])
    expect(issues({ ...rebuild, resources: [resource('/project/de.json'), resource(lockPath, null)] })).toEqual([transition])
    expect(issues({ ...rebuild, projectLockPath: null, resources: [resource('/project/de.json')] })).toEqual([transition])
  })

  it('accepts a lock merge only as a single localeless lock resource with a rising revision', () => {
    const merge = { ...journal, merge: true, locale: null, beforeRevision: 3, afterRevision: 5, resources: [resource(lockPath)] }
    expect(issues(merge)).toEqual([])
    expect(issues({ ...merge, afterRevision: 3 })).toEqual([transition])
    expect(issues({ ...merge, beforeRevision: null })).toEqual([transition])
    expect(issues({ ...merge, afterRevision: null })).toEqual([transition])
    expect(issues({ ...merge, locale: 'de' })).toEqual([transition])
    expect(issues({ ...merge, lockRebuild: true })).toEqual([transition])
    expect(issues({ ...merge, resources: [resource('/project/de.json'), resource(lockPath)] })).toEqual([transition])
    expect(issues({ ...merge, beforeRevision: 0, afterRevision: 1, resources: [resource(lockPath, null)] })).toEqual([])
    expect(issues({ ...merge, resources: [resource(lockPath, null)] })).toEqual([transition])
  })

  it('refuses duplicate resources, foreign artifact paths and a project lock that is not last', () => {
    expect(issues({ ...journal, resources: [resource('/project/de.json'), resource('/project/de.json'), resource(lockPath)] }))
      .toEqual(['Duplicate transaction resource'])
    const artifacts = 'Resource artifacts must be adjacent and transaction-bound'
    expect(issues({ ...journal, resources: [{ ...resource('/project/de.json'), stagedPath: '/tmp/de.json.stage' }, resource(lockPath)] })).toEqual([artifacts])
    expect(issues({ ...journal, resources: [{ ...resource('/project/de.json', null), backupPath: transactionArtifactPath('/project/de.json', id, 'backup') }, resource(lockPath)] }))
      .toEqual([artifacts])
    expect(issues({ ...journal, resources: [resource(lockPath), resource('/project/de.json')] })).toEqual(['The project lock must be the final transaction resource'])
  })

  it('matches replaced resources to the journal phase', () => {
    const phase = 'Journal progress does not match its phase'
    const partly = [resource('/project/de.json', before, true), resource(lockPath)]
    expect(issues({ ...journal, state: 'committing', resources: partly })).toEqual([])
    expect(issues({ ...journal, state: 'prepared', resources: partly })).toEqual([phase])
    expect(issues({ ...journal, state: 'committed', resources: partly })).toEqual([phase])
    expect(issues({ ...journal, state: 'committed', resources: [resource('/project/de.json', before, true), resource(lockPath, before, true)] })).toEqual([])
  })

  it('returns validation issues when all journal resources are missing', () => {
    for (const fields of [{}, { lockRebuild: true, beforeRevision: null, afterRevision: 1 }, { merge: true, locale: null }]) {
      expect(TransactionJournalSchema.safeParse({ ...journal, ...fields, resources: [] }).success).toBe(false)
    }
  })
})
