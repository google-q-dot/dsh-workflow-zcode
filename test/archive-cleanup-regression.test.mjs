import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWorkflowControlService } from '../src/engine/control-service.mjs'

const TERMINAL = new Set(['completed', 'failed', 'cancelled'])

function fixture({ lock = true, conditionalDelete = false } = {}) {
  const runs = new Map()
  const actors = new Map()
  const leases = new Set()
  const claimed = []
  const archived = []

  const addRun = (run, actorSessionIds = []) => {
    runs.set(run.id, { timeUpdated: 1000, parentSessionId: 'parent', ...run })
    actors.set(run.id, actorSessionIds.map((sessionId) => ({ sessionId })))
  }

  const journal = {
    getRun: (id) => runs.get(id),
    listActors: (id) => actors.get(id) ?? [],
    deleteRun: (id) => runs.delete(id),
    pruneRuns: ({ dryRun = true, protectedRunIds = [], maxDelete, statuses, olderThanMs, sessionId } = {}) => {
      const protectedIds = new Set(protectedRunIds)
      const all = [...runs.values()]
      const skipped = all.filter((run) => !TERMINAL.has(run.status))
      let matched = all.filter((run) => TERMINAL.has(run.status) && !protectedIds.has(run.id))
      if (Array.isArray(statuses)) matched = matched.filter((run) => statuses.includes(run.status))
      if (typeof sessionId === 'string') matched = matched.filter((run) => run.parentSessionId === sessionId)
      if (olderThanMs !== undefined) matched = matched.filter((run) => run.timeUpdated <= 1000 - olderThanMs)
      matched.sort((a, b) => a.timeUpdated - b.timeUpdated)
      const chosen = maxDelete === undefined ? matched : matched.slice(0, maxDelete)
      if (!dryRun) for (const run of chosen) runs.delete(run.id)
      return {
        dryRun,
        matchedCount: matched.length,
        deletedCount: dryRun ? 0 : chosen.length,
        skippedActiveCount: skipped.length,
        runs: chosen.map((run) => ({ runId: run.id })),
        skippedRuns: skipped.map((run) => ({ runId: run.id })),
      }
    },
  }
  if (conditionalDelete) {
    journal.deleteRunIfSettled = (id) => {
      const run = runs.get(id)
      if (run === undefined || !TERMINAL.has(run.status)) return false
      return runs.delete(id)
    }
  }

  const deps = {
    journal,
    activeRuns: new Map(),
    archiveSubagentSession: async (sessionId, options) => {
      archived.push([sessionId, options])
      return { archived: true }
    },
  }
  if (lock) {
    deps.withActorSessionSafetyLock = async (sessionId, task) => {
      claimed.push(sessionId)
      if (leases.has(sessionId)) return { acquired: false }
      leases.add(sessionId)
      try {
        return { acquired: true, value: await task() }
      } finally {
        leases.delete(sessionId)
      }
    }
  }
  return { deps, runs, addRun, archived, claimed }
}

test('preview reports candidates and never claims or archives', async () => {
  const f = fixture()
  f.addRun({ id: 'done', status: 'completed' }, ['shared', 'free'])
  f.addRun({ id: 'live', status: 'running' }, ['shared'])
  const service = createWorkflowControlService(f.deps)

  const preview = await service.archiveSettledSubagents({ runId: 'done', sessionId: 'parent' })
  assert.equal(preview.dryRun, true)
  assert.deepEqual(preview.sessions.map((s) => s.status), ['in-use', 'candidate'])
  assert.deepEqual(f.claimed, [])
  assert.deepEqual(f.archived, [])
})

test('actual archive leases each session and re-checks occupancy inside the lease', async () => {
  const f = fixture()
  f.addRun({ id: 'done', status: 'completed' }, ['shared', 'free'])
  f.addRun({ id: 'live', status: 'running' }, ['shared'])
  const service = createWorkflowControlService(f.deps)

  const result = await service.archiveSettledSubagents({ runId: 'done', sessionId: 'parent', dryRun: false })
  assert.deepEqual(result.sessions.map((s) => s.status), ['in-use', 'attempted'])
  assert.deepEqual(f.claimed, ['free'])
  assert.deepEqual(f.archived, [['free', { stopActivity: false }]])
})

test('a refused lease skips the session without archiving it', async () => {
  const f = fixture({ lock: 'refuse' })
  f.addRun({ id: 'done', status: 'completed' }, ['leased'])
  f.deps.withActorSessionSafetyLock = async () => ({ acquired: false })
  const service = createWorkflowControlService(f.deps)

  const result = await service.archiveSettledSubagents({ runId: 'done', sessionId: 'parent', dryRun: false })
  assert.deepEqual(result.sessions, [{ sessionId: 'leased', status: 'lease-unavailable' }])
  assert.deepEqual(f.archived, [])
})

test('a missing safety lock fails closed but deletion stays best effort', async () => {
  const f = fixture({ lock: false })
  f.addRun({ id: 'done', status: 'completed' }, ['free'])
  const service = createWorkflowControlService(f.deps)

  const result = await service.deleteRun({ runId: 'done', sessionId: 'parent' })
  assert.equal(result.deleted, true)
  assert.deepEqual(result.archive.sessions, [{ sessionId: 'free', status: 'safety-lock-unavailable' }])
  assert.deepEqual(f.archived, [])
})

test('a run reopened while archiving blocks the delete', async () => {
  const f = fixture()
  f.addRun({ id: 'done', status: 'completed' }, ['free'])
  f.deps.archiveSubagentSession = async () => {
    f.runs.get('done').status = 'running'
    return { archived: true }
  }
  const service = createWorkflowControlService(f.deps)

  await assert.rejects(
    () => service.deleteRun({ runId: 'done', sessionId: 'parent' }),
    (error) => error.code === 'WORKFLOW_RUNNING',
  )
  assert.ok(f.runs.has('done'))
})

test('conditional delete is used when the journal offers it', async () => {
  const f = fixture({ conditionalDelete: true })
  f.addRun({ id: 'done', status: 'completed' }, [])
  const service = createWorkflowControlService(f.deps)

  const result = await service.deleteRun({ runId: 'done', sessionId: 'parent' })
  assert.equal(result.deleted, true)
  assert.equal(result.conditionalDelete, undefined)
  assert.equal(result.raceNote, undefined)
})

test('prune preview is read-only and the real prune only deletes archived runs', async () => {
  const f = fixture()
  f.addRun({ id: 'old', status: 'completed' })
  f.addRun({ id: 'other', status: 'completed' })
  const service = createWorkflowControlService(f.deps)

  const preview = await service.pruneRuns({})
  assert.equal(preview.dryRun, true)
  assert.equal(preview.deletedCount, 0)
  assert.equal(preview.runs.length, 2)
  assert.deepEqual(f.archived, [])

  const result = await service.pruneRuns({ dryRun: false, maxDelete: 1 })
  assert.equal(result.deletedCount, 1)
  assert.equal(result.runs[0].runId, 'old')
  assert.ok(!f.runs.has('old'))
  assert.ok(f.runs.has('other'))
})

test('archiveSettledSubagents sweeps a session history without touching live or foreign runs', async () => {
  const f = fixture()
  f.addRun({ id: 'done-1', parentSessionId: 'parent', status: 'completed' }, ['s1'])
  f.addRun({ id: 'done-2', parentSessionId: 'parent', status: 'failed' }, ['s2'])
  f.addRun({ id: 'live', parentSessionId: 'parent', status: 'running' }, ['s3'])
  f.addRun({ id: 'foreign', parentSessionId: 'other', status: 'completed' }, ['s4'])
  const service = createWorkflowControlService(f.deps)

  const preview = await service.archiveSettledSubagents({ sessionId: 'parent' })
  assert.equal(preview.dryRun, true)
  assert.deepEqual(preview.runs.map((run) => run.runId), ['done-1', 'done-2'])
  assert.deepEqual(f.archived, [])

  const result = await service.archiveSettledSubagents({ sessionId: 'parent', dryRun: false })
  assert.equal(result.archivedCount, 2)
  assert.deepEqual(f.archived.map(([sessionId]) => sessionId).sort(), ['s1', 's2'])
  assert.equal(f.archived.some(([sessionId]) => sessionId === 's3' || sessionId === 's4'), false)
})

test('prune keeps a run that was reopened while its sessions were archived', async () => {
  const f = fixture()
  f.addRun({ id: 'a-old', status: 'completed' }, ['s1'])
  f.addRun({ id: 'b-old', status: 'completed' }, ['s2'])
  f.deps.archiveSubagentSession = async (sessionId) => {
    if (sessionId === 's1') f.runs.get('a-old').status = 'running'
    return { archived: true }
  }
  const service = createWorkflowControlService(f.deps)

  const result = await service.pruneRuns({ dryRun: false })
  assert.equal(result.deletedCount, 1)
  assert.ok(f.runs.has('a-old'), 'the reopened run keeps its row')
  assert.ok(!f.runs.has('b-old'))
})
