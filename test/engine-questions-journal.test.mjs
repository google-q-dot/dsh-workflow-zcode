/**
 * Durable questions: the journal must be the single source of truth for what a
 * workflow asked, who answered it and which answer won. These tests exercise
 * the API in isolation on temporary databases, including the restart path.
 *
 * They deliberately do not import the plugin or start a workflow: the journal
 * is the contract, and a bug here is what would strand a prompt in the panel.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openJournal, QUESTION_STATUS, RUN_STATUS } from '../src/engine/journal.mjs'

const QUESTION_FIELDS = [
  'requestId', 'runId', 'parentSessionId', 'actorSiteId', 'actorOrdinal', 'actorName',
  'childSessionId', 'question', 'context', 'options', 'status', 'answer', 'answeredBy',
  'reason', 'timeCreated', 'timeUpdated',
]

/** One running run, plus its parent session. */
function seedRunningRun(journal, { id = 'run-1', sessionId = 'sess-1' } = {}) {
  journal.createRun({
    id,
    parentSessionId: sessionId,
    cwd: '/tmp/work',
    name: id,
    scriptText: '',
    scriptHash: 'h',
    plan: {},
    args: {},
  })
  journal.markRunning(id)
  return { runId: id, sessionId }
}

function ask(journal, { requestId = 'req-1', runId = 'run-1', sessionId = 'sess-1', ...rest } = {}) {
  return journal.createQuestion({
    requestId,
    runId,
    parentSessionId: sessionId,
    actorSiteId: 'actor#1',
    actorOrdinal: 1,
    actorName: '审阅员',
    childSessionId: 'sess_child',
    question: '这个方案可以继续吗？',
    context: { phase: '复核', nested: { n: 1 } },
    options: ['继续', '停止'],
    ...rest,
  })
}

async function withTempJournal(run) {
  const directory = await mkdtemp(join(tmpdir(), 'zcode-questions-'))
  const file = join(directory, 'runs.db')
  try {
    return await run(file)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('questions: create/get/list round-trip the full record and its JSON payloads', () => {
  const journal = openJournal()
  try {
    const { runId, sessionId } = seedRunningRun(journal)
    const created = ask(journal, { runId, sessionId })

    assert.equal(created.status, QUESTION_STATUS.pending)
    assert.deepEqual(Object.keys(created), QUESTION_FIELDS)
    assert.equal(created.requestId, 'req-1')
    assert.equal(created.runId, runId)
    assert.equal(created.parentSessionId, sessionId)
    assert.equal(created.actorSiteId, 'actor#1')
    assert.equal(created.actorOrdinal, 1)
    assert.equal(created.actorName, '审阅员')
    assert.equal(created.childSessionId, 'sess_child')
    assert.deepEqual(created.question, '这个方案可以继续吗？')
    assert.deepEqual(created.context, { phase: '复核', nested: { n: 1 } })
    assert.deepEqual(created.options, ['继续', '停止'])
    assert.equal(created.answer, null)
    assert.equal(created.answeredBy, null)
    assert.equal(created.reason, null)
    assert.equal(typeof created.timeCreated, 'number')
    assert.equal(created.timeUpdated, created.timeCreated)

    assert.deepEqual(journal.getQuestion('req-1'), created)
    assert.deepEqual(journal.listQuestions(runId), [created])
    assert.equal(journal.getQuestion('missing'), undefined)
    assert.deepEqual(journal.listQuestions('missing'), [])
  } finally {
    journal.close()
  }
})

test('questions: creation is gated on a running run and the owning Session', () => {
  const journal = openJournal()
  try {
    journal.createRun({ id: 'run-pending', parentSessionId: 'sess-1', cwd: '/w', name: 'n', capsMaxConcurrency: 1 })
    assert.throws(
      () => ask(journal, { runId: 'run-pending', sessionId: 'sess-1' }),
      (error) => error.code === 'question_run_not_running',
    )
    // A completed run can never have an answer delivered; creation is refused
    // for the same reason reconcile cancels anything left behind.
    seedRunningRun(journal, { id: 'run-done' })
    journal.settleRun('run-done', { status: RUN_STATUS.completed })
    assert.throws(
      () => ask(journal, { runId: 'run-done' }),
      (error) => error.code === 'question_run_not_running',
    )
    assert.throws(
      () => ask(journal, { requestId: 'missing-run', runId: 'nope' }),
      (error) => error.code === 'question_run_not_running',
    )

    seedRunningRun(journal, { id: 'run-live' })
    assert.throws(
      () => ask(journal, { requestId: 'foreign', runId: 'run-live', sessionId: 'sess-other' }),
      (error) => error.code === 'question_parent_mismatch',
    )
    ask(journal, { requestId: 'req-dup', runId: 'run-live', sessionId: 'sess-1' })
    assert.throws(
      () => ask(journal, { requestId: 'req-dup', runId: 'run-live', sessionId: 'sess-1' }),
      (error) => error.code === 'question_duplicate_request',
    )

    // Only the successful creation wrote anything.
    assert.equal(journal.listQuestions('run-live').length, 1)
    assert.equal(journal.listEventsOfType('run-live', 'question-asked').length, 1)
    assert.equal(journal.listEventsOfType('run-pending', 'question-asked').length, 0)
  } finally {
    journal.close()
  }
})

test('questions: answer is one atomic transition with exactly one event', () => {
  const journal = openJournal()
  try {
    const { runId, sessionId } = seedRunningRun(journal)
    ask(journal, { runId, sessionId })

    const answered = journal.answerQuestion('req-1', runId, { approved: true, note: '继续' }, 'user-42')
    assert.equal(answered.status, QUESTION_STATUS.answered)
    assert.deepEqual(answered.answer, { approved: true, note: '继续' })
    assert.equal(answered.answeredBy, 'user-42')
    assert.ok(answered.timeUpdated >= answered.timeCreated)

    // Losing race: the pending guard means no second transition and no event.
    assert.equal(journal.answerQuestion('req-1', runId, { approved: false }, 'user-2'), undefined)
    assert.equal(journal.cancelQuestion('req-1', runId, 'too late'), undefined)
    assert.equal(journal.cancelPendingQuestions(runId).length, 0)

    const answeredEvents = journal.listEventsOfType(runId, 'question-answered')
    assert.equal(answeredEvents.length, 1)
    assert.deepEqual(answeredEvents[0].payload, answered)
    assert.equal(journal.listEventsOfType(runId, 'question-cancelled').length, 0)
    // The trace keeps the winner's answer, not the loser's.
    assert.deepEqual(journal.getQuestion('req-1').answer, { approved: true, note: '继续' })
    assert.equal(journal.getQuestion('req-1').answeredBy, 'user-42')
  } finally {
    journal.close()
  }
})

test('questions: answer is refused once the run is no longer running', () => {
  const journal = openJournal()
  try {
    const { runId, sessionId } = seedRunningRun(journal)
    ask(journal, { runId, sessionId })
    journal.settleRun(runId, { status: RUN_STATUS.failed, failure: { code: 'boom' } })

    assert.equal(journal.answerQuestion('req-1', runId, 'yes', 'user'), undefined)
    const pending = journal.getQuestion('req-1')
    assert.equal(pending.status, QUESTION_STATUS.pending)
    // Cancelling still works: a settled run may need to clear its prompt.
    const cancelled = journal.cancelQuestion('req-1', runId, 'run already settled')
    assert.equal(cancelled.status, QUESTION_STATUS.cancelled)
  } finally {
    journal.close()
  }
})

test('questions: cancelPendingQuestions moves only pending rows and reports them', () => {
  const journal = openJournal()
  try {
    const { runId, sessionId } = seedRunningRun(journal)
    for (const id of ['q-a', 'q-b', 'q-c']) ask(journal, { requestId: id, runId, sessionId })
    journal.answerQuestion('q-b', runId, 'ok', 'user')

    const cancelled = journal.cancelPendingQuestions(runId, 'run cancelled')
    assert.deepEqual(cancelled.map((question) => question.requestId), ['q-a', 'q-c'])
    for (const question of cancelled) {
      assert.equal(question.status, QUESTION_STATUS.cancelled)
      assert.equal(question.reason, 'run cancelled')
      assert.equal(question.answer, null)
      assert.equal(question.answeredBy, null)
    }
    // The answered row is untouched and does not produce a second event.
    assert.equal(journal.getQuestion('q-b').status, QUESTION_STATUS.answered)
    const cancelEvents = journal.listEventsOfType(runId, 'question-cancelled')
    assert.deepEqual(cancelEvents.map((event) => event.payload.requestId), ['q-a', 'q-c'])

    // Idempotent: nothing pending remains.
    assert.deepEqual(journal.cancelPendingQuestions(runId), [])
    const again = journal.cancelQuestion('q-a', runId, 'again')
    assert.equal(again, undefined)
    assert.equal(journal.listEventsOfType(runId, 'question-cancelled').length, 2)
  } finally {
    journal.close()
  }
})

test('questions: two journal connections race one answer; exactly one wins', async () => {
  await withTempJournal(async (file) => {
    const first = openJournal({ file })
    const second = openJournal({ file })
    try {
      const { runId, sessionId } = seedRunningRun(first)
      ask(first, { runId, sessionId })

      const winner = first.answerQuestion('req-1', runId, 'first', 'user-a')
      const loser = second.answerQuestion('req-1', runId, 'second', 'user-b')
      assert.equal(winner.status, QUESTION_STATUS.answered)
      assert.equal(loser, undefined)
      assert.equal(second.getQuestion('req-1').answer, 'first')
      assert.equal(second.getQuestion('req-1').answeredBy, 'user-a')
      assert.equal(first.listEventsOfType(runId, 'question-answered').length, 1)
    } finally {
      first.close()
      second.close()
    }
  })
})

test('questions: answers, pending prompts and events survive a close/reopen', async () => {
  await withTempJournal(async (file) => {
    const seed = openJournal({ file })
    try {
      const { runId, sessionId } = seedRunningRun(seed)
      ask(seed, { requestId: 'answered', runId, sessionId })
      ask(seed, { requestId: 'pending', runId, sessionId, question: '还等一个回答' })
      seed.answerQuestion('answered', runId, { value: 42 }, 'user')
    } finally {
      seed.close()
    }

    const reopened = openJournal({ file })
    try {
      const answered = reopened.getQuestion('answered')
      assert.equal(answered.status, QUESTION_STATUS.answered)
      assert.deepEqual(answered.answer, { value: 42 })
      assert.equal(answered.answeredBy, 'user')
      assert.equal(reopened.getQuestion('pending').status, QUESTION_STATUS.pending)
      assert.deepEqual(reopened.listQuestions('run-1').map((question) => question.requestId), ['answered', 'pending'])
      assert.equal(reopened.listEventsOfType('run-1', 'question-asked').length, 2)
      assert.equal(reopened.listEventsOfType('run-1', 'question-answered').length, 1)

      // The transition is still single-winner after the restart.
      assert.equal(reopened.answerQuestion('answered', 'run-1', 'again', 'user-2'), undefined)
      assert.equal(reopened.cancelQuestion('pending', 'run-1', 'shutdown').status, QUESTION_STATUS.cancelled)
    } finally {
      reopened.close()
    }
  })
})

test('questions: reconcile settles interrupted runs and converges their pending prompts', () => {
  const journal = openJournal()
  try {
    // An interrupted run with a pending prompt and no lease.
    seedRunningRun(journal, { id: 'run-dead' })
    ask(journal, { requestId: 'orphan-dead', runId: 'run-dead', sessionId: 'sess-1' })
    journal.putNode({
      runId: 'run-dead', siteId: 'ask#1', ordinal: 1, kind: 'ask', inputHash: 'h', status: 'running',
    })

    // A prompt left pending on a run that already settled.
    seedRunningRun(journal, { id: 'run-settled' })
    ask(journal, { requestId: 'orphan-settled', runId: 'run-settled', sessionId: 'sess-1' })
    journal.settleRun('run-settled', { status: RUN_STATUS.cancelled })

    // A run owned by this very PID is still live (plugin reload); neither the
    // run nor its prompt may be reconciled.
    seedRunningRun(journal, { id: 'run-live' })
    ask(journal, { requestId: 'live-prompt', runId: 'run-live', sessionId: 'sess-1' })
    assert.equal(journal.claimRun('run-live', `${process.pid}:instance-a`), true)

    const outcome = journal.reconcileInterruptedRuns()
    // Historical shape is exact, the question count is supplementary.
    assert.deepEqual(outcome, { runs: 1, nodes: 1 })
    assert.equal(outcome.questions, 2)

    assert.equal(journal.getRun('run-dead').status, RUN_STATUS.failed)
    assert.equal(journal.getRun('run-dead').failure.code, 'host_restart')
    assert.equal(journal.getQuestion('orphan-dead').status, QUESTION_STATUS.cancelled)
    assert.equal(journal.getQuestion('orphan-dead').reason, 'run_settled')
    assert.equal(journal.getQuestion('orphan-settled').status, QUESTION_STATUS.cancelled)

    // Live run and its prompt are untouched.
    assert.equal(journal.getRun('run-live').status, RUN_STATUS.running)
    assert.equal(journal.getQuestion('live-prompt').status, QUESTION_STATUS.pending)

    // One cancel event per converged prompt; a second reconcile adds none.
    assert.equal(journal.listEventsOfType('run-dead', 'question-cancelled').length, 1)
    assert.equal(journal.listEventsOfType('run-settled', 'question-cancelled').length, 1)
    const second = journal.reconcileInterruptedRuns()
    assert.deepEqual(second, { runs: 0, nodes: 0 })
    assert.equal(second.questions, 0)
    assert.equal(journal.listEventsOfType('run-dead', 'question-cancelled').length, 1)
    assert.equal(journal.listEventsOfType('run-settled', 'question-cancelled').length, 1)
  } finally {
    journal.close()
  }
})

test('questions: reconcile on a second connection keeps a live same-PID lease', async () => {
  await withTempJournal(async (file) => {
    const owner = openJournal({ file })
    const restarted = openJournal({ file })
    try {
      const { runId, sessionId } = seedRunningRun(owner)
      ask(owner, { runId, sessionId })
      owner.claimRun(runId, `${process.pid}:instance-a`)

      const outcome = restarted.reconcileInterruptedRuns()
      assert.deepEqual(outcome, { runs: 0, nodes: 0 })
      assert.equal(restarted.getRun(runId).status, RUN_STATUS.running)
      assert.equal(restarted.getQuestion('req-1').status, QUESTION_STATUS.pending)

      // The live owner can still answer; reconciliation did not cancel it.
      const answered = owner.answerQuestion('req-1', runId, 'a', 'user-a')
      assert.equal(answered.status, QUESTION_STATUS.answered)
      assert.equal(restarted.getQuestion('req-1').answer, 'a')
    } finally {
      owner.close()
      restarted.close()
    }
  })
})

test('leases: a live owner is never pre-empted, even on a settled run', () => {
  const journal = openJournal()
  try {
    seedRunningRun(journal, { id: 'run-settled' })
    journal.settleRun('run-settled', { status: RUN_STATUS.completed })

    // Same process, another instance: still live.
    assert.equal(journal.claimRun('run-settled', `${process.pid}:previous-instance`), true)
    assert.equal(journal.takeRunLease('run-settled', `${process.pid}:new-instance`), false)
    assert.equal(journal.getRunLease('run-settled').token, `${process.pid}:previous-instance`)
    assert.equal(journal.releaseRun('run-settled', `${process.pid}:previous-instance`), true)

    // Another live PID: never pre-empted either.
    assert.equal(journal.claimRun('run-settled', `${process.ppid}:another-live-host`), true)
    assert.equal(journal.takeRunLease('run-settled', 'other-token'), false)
    assert.equal(journal.getRunLease('run-settled').token, `${process.ppid}:another-live-host`)

    // A dead owner is reclaimable even while the run row still says running.
    seedRunningRun(journal, { id: 'run-crashed' })
    assert.equal(journal.claimRun('run-crashed', '99999999:ghost'), true)
    assert.equal(journal.takeRunLease('run-crashed', 'new-owner'), true)
    assert.equal(journal.getRunLease('run-crashed').token, 'new-owner')

    // A legacy token with no readable PID keeps the old, cautious rule: only a
    // settled run may have it cleared.
    seedRunningRun(journal, { id: 'run-legacy' })
    assert.equal(journal.claimRun('run-legacy', 'legacy-owner'), true)
    assert.equal(journal.takeRunLease('run-legacy', 'legacy-new-owner'), false)
    journal.settleRun('run-legacy', { status: RUN_STATUS.completed })
    assert.equal(journal.takeRunLease('run-legacy', 'legacy-new-owner'), true)
  } finally {
    journal.close()
  }
})

test('questions: deleting a run removes its prompts and events', () => {
  const journal = openJournal()
  try {
    const { runId, sessionId } = seedRunningRun(journal)
    ask(journal, { runId, sessionId })
    journal.answerQuestion('req-1', runId, 'ok', 'user')
    assert.equal(journal.deleteRun(runId), true)
    assert.equal(journal.getQuestion('req-1'), undefined)
    assert.equal(journal.listQuestions(runId).length, 0)
    assert.equal(journal.listEvents(runId).length, 0)
  } finally {
    journal.close()
  }
})

test('questions: every question method is safe after close', () => {
  const journal = openJournal()
  seedRunningRun(journal)
  ask(journal)
  journal.close()

  assert.equal(journal.getQuestion('req-1'), undefined)
  assert.deepEqual(journal.listQuestions('run-1'), [])
  assert.equal(journal.answerQuestion('req-1', 'run-1', 'x', 'user'), undefined)
  assert.equal(journal.cancelQuestion('req-1', 'run-1'), undefined)
  assert.deepEqual(journal.cancelPendingQuestions('run-1'), [])
  assert.deepEqual(journal.reconcilePendingQuestions(), [])
})
