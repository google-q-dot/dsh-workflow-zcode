/**
 * Cross-run subagent reuse: named + persona + same parent only, never a live
 * run, never a busy session, and a safe fallback when the old log is gone.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openJournal } from '../src/engine/journal.mjs'
import { createActorPool } from '../src/engine/actor-pool.mjs'
import { selectReusableActorSession } from '../index.mjs'

function seedRun(journal, {
  id, parentSessionId = 'parent-1', status = 'completed', name = 'reviewer', persona = '严格审查', sessionId = `sess_dwf-${id}-actor_1_1`,
}) {
  journal.createRun({ id, parentSessionId, cwd: '/tmp', name: id, scriptText: '', scriptHash: 'h', plan: {}, args: {} })
  journal.settleRun(id, { status })
  journal.putActor({ runId: id, siteId: 'actor#1', ordinal: 1, name, persona, sessionId })
  return sessionId
}

test('reuse selects only a named, persona-matching actor of the same parent', () => {
  const journal = openJournal()
  const session = seedRun(journal, { id: 'run-old' })
  const claim = (id) => { assert.equal(id, session); return true }

  assert.equal(selectReusableActorSession({
    journal, parentSessionId: 'parent-1', runId: 'run-new', name: 'reviewer', persona: '严格审查', claim,
  }), session)

  // A second actor in the same run must not be handed the same session.
  const used = new Set([session])
  assert.equal(selectReusableActorSession({
    journal, parentSessionId: 'parent-1', runId: 'run-new', name: 'reviewer', persona: '严格审查', used,
  }), undefined)

  assert.equal(selectReusableActorSession({
    journal, parentSessionId: 'parent-2', runId: 'run-new', name: 'reviewer', persona: '严格审查',
  }), undefined)
  assert.equal(selectReusableActorSession({
    journal, parentSessionId: 'parent-1', runId: 'run-new', name: 'reviewer', persona: '别的设定',
  }), undefined)
  assert.equal(selectReusableActorSession({
    journal, parentSessionId: 'parent-1', runId: 'run-new', name: '', persona: '严格审查',
  }), undefined)
})

test('a live run, another parent, and a refused claim never yield a reusable session', () => {
  const journal = openJournal()
  const live = seedRun(journal, { id: 'run-live' })
  assert.equal(selectReusableActorSession({
    journal, parentSessionId: 'parent-1', runId: 'run-new', name: 'reviewer', persona: '严格审查',
  }), live)
  // Mark it running: the same actor row is no longer a settled candidate.
  journal.markResumed('run-live')
  assert.equal(selectReusableActorSession({
    journal, parentSessionId: 'parent-1', runId: 'run-new', name: 'reviewer', persona: '严格审查',
  }), undefined)

  const settled = seedRun(journal, { id: 'run-busy', sessionId: 'sess-busy' })
  assert.equal(selectReusableActorSession({
    journal, parentSessionId: 'parent-1', runId: 'run-new', name: 'reviewer', persona: '严格审查',
    claim: () => false,
  }), undefined)
  assert.equal(settled, 'sess-busy')
})

test('the most recently settled run wins', async () => {
  const journal = openJournal()
  seedRun(journal, { id: 'run-1', sessionId: 'sess-1' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  seedRun(journal, { id: 'run-2', sessionId: 'sess-2' })
  assert.equal(selectReusableActorSession({
    journal, parentSessionId: 'parent-1', runId: 'run-new', name: 'reviewer', persona: '严格审查',
  }), 'sess-2')
})

test('a named actor resumes the claimed session and reports actor-reused', async () => {
  const events = []
  const runtime = {
    claimReusableActor: async ({ name }) => (name === 'reviewer' ? 'sess-old' : undefined),
    resumeActor: async ({ sessionId }) => ({ sessionId }),
    createActor: async ({ sessionId }) => ({ sessionId }),
    releaseActor: async () => {},
    sendTurn: async () => {},
    readReply: async () => 'ok',
    dispose: async () => {},
  }
  const pool = createActorPool({ runId: 'run-new', cwd: '/tmp', runtime, onEvent: (event) => events.push(event) })
  await pool.ask({ siteId: 'actor#1', ordinal: 1, name: 'reviewer', persona: '严格审查', instructions: 'hi' })
  assert.equal(pool.list()[0].sessionId, 'sess-old')
  assert.equal(events.find((event) => event.type === 'actor-reused')?.sessionId, 'sess-old')
  await pool.dispose()
})

test('a missing reused session falls back to a fresh session without losing the run', async () => {
  const events = []
  let created
  const runtime = {
    claimReusableActor: async () => 'sess-gone',
    resumeActor: async () => { throw Object.assign(new Error('gone'), { code: 'actor_session_missing' }) },
    releaseActor: async (sessionId) => { assert.equal(sessionId, 'sess-gone') },
    createActor: async ({ sessionId }) => { created = sessionId; return { sessionId } },
    sendTurn: async () => {},
    readReply: async () => 'ok',
    dispose: async () => {},
  }
  const pool = createActorPool({ runId: 'run-new', cwd: '/tmp', runtime, onEvent: (event) => events.push(event) })
  await pool.ask({ siteId: 'actor#1', ordinal: 1, name: 'reviewer', persona: '严格审查', instructions: 'hi' })
  assert.equal(created, 'sess_dwf-run-new-actor_1_1')
  assert.equal(events.some((event) => event.type === 'actor-reused'), false)
  await pool.dispose()
})

test('a busy reused session is never shared, but the run falls back to a new one', async () => {
  let created
  const runtime = {
    claimReusableActor: async () => 'sess-busy',
    resumeActor: async () => { throw Object.assign(new Error('busy'), { code: 'actor_session_busy' }) },
    releaseActor: async () => {},
    createActor: async ({ sessionId }) => { created = sessionId; return { sessionId } },
    sendTurn: async () => {},
    readReply: async () => 'ok',
    dispose: async () => {},
  }
  const pool = createActorPool({ runId: 'run-new', cwd: '/tmp', runtime })
  await pool.ask({ siteId: 'actor#1', ordinal: 1, name: 'reviewer', persona: '严格审查', instructions: 'hi' })
  assert.equal(created, 'sess_dwf-run-new-actor_1_1')
  assert.notEqual(pool.list()[0].sessionId, 'sess-busy')
  await pool.dispose()
})

test('an unarchive failure is never replaced by a fresh session', async () => {
  let created = false
  const runtime = {
    claimReusableActor: async () => 'sess-archived',
    resumeActor: async () => { throw Object.assign(new Error('unarchive failed'), { code: 'actor_unarchive_failed' }) },
    releaseActor: async () => {},
    createActor: async () => { created = true; return { sessionId: 'new' } },
    sendTurn: async () => {},
    readReply: async () => 'ok',
    dispose: async () => {},
  }
  const pool = createActorPool({ runId: 'run-new', cwd: '/tmp', runtime })
  await assert.rejects(
    pool.ask({ siteId: 'actor#1', ordinal: 1, name: 'reviewer', persona: '严格审查', instructions: 'hi' }),
    /unarchive failed/,
  )
  assert.equal(created, false)
  await pool.dispose()
})

test('without a reuse provider a named actor always gets a new session', async () => {
  let created
  const runtime = {
    createActor: async ({ sessionId }) => { created = sessionId; return { sessionId } },
    sendTurn: async () => {},
    readReply: async () => 'ok',
    dispose: async () => {},
  }
  const pool = createActorPool({ runId: 'run-new', cwd: '/tmp', runtime })
  await pool.ask({ siteId: 'actor#1', ordinal: 1, name: 'reviewer', instructions: 'hi' })
  assert.equal(created, 'sess_dwf-run-new-actor_1_1')
  await pool.dispose()
})
test('session and run leases are exclusive, and a settled run releases its claims', () => {
  const journal = openJournal()
  seedRun(journal, { id: 'run-old', sessionId: 'sess-old' })
  const first = journal.claimActorSession({ sessionId: 'sess-old', runId: 'run-old', token: 'owner-a' })
  assert.equal(first.token, 'owner-a')
  const second = journal.claimActorSession({ sessionId: 'sess-old', runId: 'run-new', token: 'owner-b' })
  assert.equal(second.token, 'owner-a')
  assert.equal(journal.releaseActorSession('owner-b'), false)
  assert.equal(journal.releaseActorSession('owner-a'), true)
  assert.equal(journal.claimActorSession({ sessionId: 'sess-old', runId: 'run-new', token: 'owner-b' }).token, 'owner-b')

  assert.equal(journal.takeRunLease('run-new', 'run-token'), true)
  assert.equal(journal.takeRunLease('run-new', 'other-token'), false)
  assert.equal(journal.releaseRun('run-new', 'run-token'), true)

  // A stale claim left on a settled run is safe to clear; a live run's is not.
  assert.equal(journal.releaseActorSession('owner-b'), true)
  journal.claimActorSession({ sessionId: 'sess-old', runId: 'run-old', token: 'stale' })
  journal.createRun({ id: 'run-live', parentSessionId: 'parent-1', cwd: '/tmp', name: 'live', scriptText: '', scriptHash: 'h', plan: {}, args: {} })
  journal.claimActorSession({ sessionId: 'sess-live', runId: 'run-live', token: 'live' })
  assert.equal(journal.releaseSettledActorSessionLeases(), 1)
  assert.equal(journal.getActorSessionLease('sess-old'), undefined)
  assert.equal(journal.getActorSessionLease('sess-live')?.token, 'live')

  // Run ownership left by a dead host is cleared once its run is settled.
  assert.equal(journal.takeRunLease('run-old', 'stale-run'), true)
  assert.equal(journal.releaseSettledRunLeases(), 1)
  assert.equal(journal.getRunLease('run-old'), undefined)

  // A crashed owner's lease can be taken over even if its row still says running.
  assert.equal(journal.claimRun('run-live', '99999999:dead-owner'), true)
  assert.equal(journal.getRunLease('run-live').token, '99999999:dead-owner')
  assert.equal(journal.takeRunLease('run-live', 'live-owner'), true)
  assert.equal(journal.getRunLease('run-live').token, 'live-owner')
})
