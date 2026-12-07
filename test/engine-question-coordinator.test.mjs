/**
 * Parent-question coordination: the in-process waiter, the durable row, and the
 * parent wake seam.
 *
 * Every test uses a real journal in a throwaway SQLite file, because the point
 * of the coordinator is that the durable CAS and the waiting child agree. A
 * fake wake seam stands in for the parent session, so no model call is needed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openJournal, RUN_STATUS } from '../src/engine/journal.mjs'
import { createQuestionCoordinator } from '../src/engine/question-coordinator.mjs'

const RUN_ID = 'run-question'
const PARENT = 'sess-parent'

function makeJournal({ status = RUN_STATUS.running } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-question-'))
  const journal = openJournal({ file: join(dir, 'journal.db') })
  journal.createRun({
    id: RUN_ID,
    parentSessionId: PARENT,
    cwd: '/work/project',
    name: 'questions',
    scriptText: 'return 1',
    scriptHash: 'h',
    plan: {},
    args: {},
  })
  if (status === RUN_STATUS.running) journal.markRunning(RUN_ID)
  return {
    journal,
    cleanup() {
      try {
        journal.close()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

const flush = async (rounds = 6) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(predicate, message) {
  for (let round = 0; round < 500; round += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  assert.fail(message ?? 'condition was never met')
}

const askInput = (overrides = {}) => ({
  runId: RUN_ID,
  parentSessionId: PARENT,
  actorSiteId: 'ask',
  actorOrdinal: 2,
  actorName: 'Alice',
  childSessionId: 'sess-child',
  question: '继续吗？',
  context: '第一步已完成',
  options: ['继续', '停止'],
  ...overrides,
})

test('a question is persisted, then answered by its parent session', async () => {
  const { journal, cleanup } = makeJournal()
  const woke = []
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: { question: async (row) => { woke.push(row); return { delivered: true } } },
    wakeTimeoutMs: 0,
  })
  try {
    const pending = coordinator.ask(askInput())
    await waitFor(() => woke.length === 1, 'the parent should be woken')

    const row = journal.getQuestion(woke[0].requestId)
    assert.equal(row.status, 'pending')
    assert.equal(row.question, '继续吗？')
    assert.equal(row.context, '第一步已完成')
    assert.deepEqual(row.options, ['继续', '停止'])
    assert.equal(row.actorSiteId, 'ask')
    assert.equal(row.actorOrdinal, 2)

    const foreign = coordinator.reply({
      runId: RUN_ID, requestId: row.requestId, sessionId: 'sess-other', answer: '偷看',
    })
    assert.equal(foreign.ok, false)
    assert.equal(foreign.reason, 'parent_mismatch')

    const wrongRun = coordinator.reply({
      runId: 'other-run', requestId: row.requestId, sessionId: PARENT, answer: 'x',
    })
    assert.equal(wrongRun.reason, 'wrong_run')

    const accepted = coordinator.reply({
      runId: RUN_ID, requestId: row.requestId, sessionId: PARENT, answer: ' 继续 ', answeredBy: 'user',
    })
    assert.equal(accepted.ok, true)
    assert.equal(accepted.question.status, 'answered')
    const result = await pending
    assert.deepEqual(result, {
      ok: true,
      requestId: row.requestId,
      answer: '继续',
      answeredBy: 'user',
    })
    const stored = journal.getQuestion(row.requestId)
    assert.equal(stored.status, 'answered')
    assert.equal(stored.answer, '继续')
    assert.equal(stored.answeredBy, 'user')
    assert.equal(coordinator.size(), 0)
  } finally {
    await coordinator.close()
    cleanup()
  }
})

test('a reply that lands while the wake is in flight is not lost', async () => {
  const { journal, cleanup } = makeJournal()
  let coordinator
  const wakeup = {
    // A parent that answers synchronously inside the wake: the waiter must
    // already exist even though `ask` has not returned yet.
    question: (row) => {
      const outcome = coordinator.reply({
        runId: RUN_ID, requestId: row.requestId, sessionId: PARENT, answer: '马上答',
      })
      assert.equal(outcome.ok, true)
      return Promise.resolve({ delivered: true })
    },
  }
  coordinator = createQuestionCoordinator({ journal, wakeup, wakeTimeoutMs: 0 })
  try {
    const result = await coordinator.ask(askInput())
    assert.equal(result.ok, true)
    assert.equal(result.answer, '马上答')
    assert.equal(coordinator.size(), 0)
  } finally {
    await coordinator.close()
    cleanup()
  }
})

test('a losing durable CAS reports reply_mismatch instead of a false success', async () => {
  const { journal, cleanup } = makeJournal()
  const woke = []
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: { question: async (row) => { woke.push(row); return { delivered: true } } },
    wakeTimeoutMs: 0,
  })
  try {
    const pending = coordinator.ask(askInput())
    await waitFor(() => woke.length === 1)
    const row = journal.getQuestion(woke[0].requestId)
    // Another writer wins first: the journal row is no longer pending.
    journal.cancelQuestion(row.requestId, RUN_ID, 'other-writer')

    const outcome = coordinator.reply({
      runId: RUN_ID, requestId: row.requestId, sessionId: PARENT, answer: '慢了一步',
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.reason, 'reply_mismatch')
    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'reply_mismatch')
    assert.equal(journal.getQuestion(row.requestId).status, 'cancelled')
  } finally {
    await coordinator.close()
    cleanup()
  }
})

test('cancelRun releases every waiter and durably cancels the rows', async () => {
  const { journal, cleanup } = makeJournal()
  const woke = []
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: { question: async (row) => { woke.push(row); return { delivered: true } } },
    wakeTimeoutMs: 0,
  })
  try {
    const first = coordinator.ask(askInput())
    const second = coordinator.ask(askInput({ childSessionId: 'sess-child-2', actorOrdinal: 3 }))
    await waitFor(() => woke.length === 2)

    const cancelled = await coordinator.cancelRun(RUN_ID, 'run_aborted')
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.cancelled.length, 2)
    for (const result of [await first, await second]) {
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'run_cancelled')
    }
    for (const row of journal.listQuestions(RUN_ID)) {
      assert.equal(row.status, 'cancelled')
      assert.equal(row.reason, 'run_aborted')
    }
    assert.equal(coordinator.size(), 0)
  } finally {
    await coordinator.close()
    cleanup()
  }
})

test('cancelChild only releases the named child; close releases the rest', async () => {
  const { journal, cleanup } = makeJournal()
  const woke = []
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: { question: async (row) => { woke.push(row); return { delivered: true } } },
    wakeTimeoutMs: 0,
  })
  try {
    const first = coordinator.ask(askInput({ childSessionId: 'child-a' }))
    const second = coordinator.ask(askInput({ childSessionId: 'child-b', actorOrdinal: 4 }))
    await waitFor(() => woke.length === 2)

    const cancelled = await coordinator.cancelChild(RUN_ID, 'child-a', 'child_closed')
    assert.equal(cancelled.cancelled.length, 1)
    const firstResult = await first
    assert.equal(firstResult.error.code, 'child_cancelled')
    assert.equal(coordinator.size(), 1, 'the other child stays pending')
    assert.equal(coordinator.listPending(RUN_ID)[0].childSessionId, 'child-b')

    await coordinator.close()
    const secondResult = await second
    assert.equal(secondResult.error.code, 'coordinator_closed')
    assert.equal(journal.getQuestion(woke[1].requestId).status, 'cancelled')
    // Closing twice is safe and the same promise.
    await coordinator.close()
    const afterClose = await coordinator.ask(askInput())
    assert.equal(afterClose.ok, false)
    assert.equal(afterClose.error.code, 'coordinator_closed')
    assert.equal(journal.listQuestions(RUN_ID).length, 2, 'a closed coordinator creates no rows')
  } finally {
    cleanup()
  }
})

test('an abort signal and the run signal both settle the waiter', async () => {
  const { journal, cleanup } = makeJournal()
  const woke = []
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: { question: async (row) => { woke.push(row); return { delivered: true } } },
    wakeTimeoutMs: 0,
  })
  try {
    const controller = new AbortController()
    const pending = coordinator.ask(askInput({ signal: controller.signal }))
    await waitFor(() => woke.length === 1)
    controller.abort()
    const result = await pending
    assert.equal(result.error.code, 'aborted')
    assert.equal(journal.getQuestion(woke[0].requestId).status, 'cancelled')

    const runController = new AbortController()
    const pendingRun = coordinator.ask(askInput({ childSessionId: 'child-run', runSignal: runController.signal }))
    await waitFor(() => woke.length === 2)
    runController.abort()
    const runResult = await pendingRun
    assert.equal(runResult.error.code, 'run_cancelled')
    assert.equal(journal.getQuestion(woke[1].requestId).status, 'cancelled')
  } finally {
    await coordinator.close()
    cleanup()
  }
})

test('a definite wake refusal cancels the question', async () => {
  const { journal, cleanup } = makeJournal()
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: { question: async () => ({ delivered: false, reason: 'parent-archived' }) },
    wakeTimeoutMs: 0,
  })
  try {
    const result = await coordinator.ask(askInput())
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'wakeup_delivery_failed')
    assert.match(result.error.message, /parent-archived/)
    const [row] = journal.listQuestions(RUN_ID)
    assert.equal(row.status, 'cancelled')
    assert.equal(row.reason, 'wakeup_delivery_failed')
  } finally {
    await coordinator.close()
    cleanup()
  }
})

test('a late wake failure never rewrites an answered question', async () => {
  const { journal, cleanup } = makeJournal()
  let settleWake
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: {
      question: () => new Promise((resolve) => { settleWake = resolve }),
    },
    wakeTimeoutMs: 0,
  })
  try {
    const pending = coordinator.ask(askInput())
    await waitFor(() => settleWake !== undefined)
    const [row] = journal.listQuestions(RUN_ID)
    const answered = coordinator.reply({
      runId: RUN_ID, requestId: row.requestId, sessionId: PARENT, answer: '已答',
    })
    assert.equal(answered.ok, true)
    await pending
    settleWake({ delivered: false, reason: 'too late' })
    await flush(8)
    const stored = journal.getQuestion(row.requestId)
    assert.equal(stored.status, 'answered')
    assert.equal(stored.answer, '已答')
  } finally {
    await coordinator.close()
    cleanup()
  }
})

test('a delivered wake that never answers times out without hanging', async () => {
  const { journal, cleanup } = makeJournal()
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: { question: () => new Promise(() => {}) },
    wakeTimeoutMs: 20,
  })
  try {
    const pending = coordinator.ask(askInput())
    // The timeout timer is unref'd so it never pins the host process; a test
    // that awaits the promise alone would let the event loop drain first.
    await new Promise((resolve) => setTimeout(resolve, 60))
    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'timed_out')
    const [row] = journal.listQuestions(RUN_ID)
    assert.equal(row.status, 'cancelled')
    assert.equal(row.reason, 'timed_out')
  } finally {
    await coordinator.close()
    cleanup()
  }
})

test('a composition without a wake seam still allows a sidebar answer', async () => {
  const { journal, cleanup } = makeJournal()
  const coordinator = createQuestionCoordinator({ journal, wakeTimeoutMs: 0 })
  try {
    const pending = coordinator.ask(askInput())
    await waitFor(() => coordinator.listPending(RUN_ID).length === 1)
    const [row] = coordinator.listPending(RUN_ID)
    assert.equal(row.status, 'pending')
    assert.equal(row.delivered, false)
    const answered = coordinator.reply({
      runId: RUN_ID, requestId: row.requestId, sessionId: PARENT, answer: '从侧栏回答',
    })
    assert.equal(answered.ok, true)
    const result = await pending
    assert.equal(result.answer, '从侧栏回答')
  } finally {
    await coordinator.close()
    cleanup()
  }
})

test('input and journal ownership failures are returned, never thrown', async () => {
  const { journal, cleanup } = makeJournal()
  const coordinator = createQuestionCoordinator({ journal, wakeTimeoutMs: 0 })
  const other = makeJournal({ status: RUN_STATUS.pending })
  try {
    const empty = await coordinator.ask(askInput({ question: '   ' }))
    assert.equal(empty.error.code, 'invalid_question')
    const noOptions = await coordinator.ask(askInput({ options: ['ok', 3] }))
    assert.equal(noOptions.error.code, 'invalid_question')
    assert.equal(journal.listQuestions(RUN_ID).length, 0, 'invalid asks create no durable row')

    const foreign = await coordinator.ask(askInput({ parentSessionId: 'sess-other' }))
    assert.equal(foreign.ok, false)
    assert.equal(foreign.error.code, 'question_parent_mismatch')
    assert.equal(journal.listQuestions(RUN_ID).length, 0)

    const otherCoordinator = createQuestionCoordinator({ journal: other.journal, wakeTimeoutMs: 0 })
    const pendingRun = await otherCoordinator.ask(askInput())
    assert.equal(pendingRun.ok, false)
    assert.equal(pendingRun.error.code, 'question_run_not_running')
    assert.equal(other.journal.listQuestions(RUN_ID).length, 0)
    await otherCoordinator.close()
  } finally {
    await coordinator.close()
    other.cleanup()
    cleanup()
  }
})

test('a teardown that sweeps the row before the waiter registers releases the child', async () => {
  const { journal, cleanup } = makeJournal()
  // The exact race: createQuestion commits, a teardown cancels the pending row,
  // and only then does `ask` reach the registration step.
  const racing = {
    createQuestion(row) {
      const created = journal.createQuestion(row)
      journal.cancelQuestion(row.requestId, row.runId, 'swept')
      return created
    },
    getQuestion: (requestId) => journal.getQuestion(requestId),
    answerQuestion: (...args) => journal.answerQuestion(...args),
    cancelQuestion: (...args) => journal.cancelQuestion(...args),
    cancelPendingQuestions: (...args) => journal.cancelPendingQuestions(...args),
  }
  let woke = 0
  const coordinator = createQuestionCoordinator({
    journal: racing,
    wakeup: { question: async () => { woke += 1; return { delivered: true } } },
    wakeTimeoutMs: 0,
  })
  try {
    const result = await coordinator.ask(askInput())
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'run_cancelled')
    assert.equal(woke, 0, 'a question already swept must not wake the parent')
    assert.equal(coordinator.size(), 0)
    const [row] = journal.listQuestions(RUN_ID)
    assert.equal(row.status, 'cancelled')
  } finally {
    await coordinator.close()
    cleanup()
  }
})

test('a rejected wake after the answer never becomes an unhandled rejection', async () => {
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  const { journal, cleanup } = makeJournal()
  let rejectWake
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: { question: () => new Promise((_resolve, reject) => { rejectWake = reject }) },
    wakeTimeoutMs: 0,
  })
  try {
    const pending = coordinator.ask(askInput())
    await waitFor(() => rejectWake !== undefined)
    const [row] = journal.listQuestions(RUN_ID)
    const answered = coordinator.reply({
      runId: RUN_ID, requestId: row.requestId, sessionId: PARENT, answer: '先回答',
    })
    assert.equal(answered.ok, true)
    await pending
    rejectWake(new Error('the parent session went away'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(rejections, [])
    assert.equal(journal.getQuestion(row.requestId).status, 'answered')
  } finally {
    process.off('unhandledRejection', onRejection)
    await coordinator.close()
    cleanup()
  }
})

test('a run teardown during createQuestion is remembered for the in-flight ask', async () => {
  const { journal, cleanup } = makeJournal()
  let coordinator
  const racing = {
    createQuestion(row) {
      const created = journal.createQuestion(row)
      // Teardown starts while `ask` is still awaiting the insert.
      void coordinator.cancelRun(row.runId, 'race-torn-down')
      return created
    },
    getQuestion: (requestId) => journal.getQuestion(requestId),
    answerQuestion: (...args) => journal.answerQuestion(...args),
    cancelQuestion: (...args) => journal.cancelQuestion(...args),
    cancelPendingQuestions: (...args) => journal.cancelPendingQuestions(...args),
  }
  let woke = 0
  coordinator = createQuestionCoordinator({
    journal: racing,
    wakeup: { question: async () => { woke += 1; return { delivered: true } } },
    wakeTimeoutMs: 0,
  })
  try {
    const result = await coordinator.ask(askInput())
    assert.equal(result.ok, false)
    assert.equal(['run_cancelled', 'question_not_recorded', 'question_run_not_running'].includes(result.error.code), true)
    assert.equal(woke, 0)
    assert.equal(coordinator.size(), 0)
  } finally {
    await coordinator.close()
    cleanup()
  }
})
