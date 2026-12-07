/**
 * The two answer channels share one coordinator: a real pending question is
 * created by `ask`, answered through the panel's HTTP route, and the waiting
 * child promise resumes with that exact answer. Ownership, duplicate replies
 * and settled questions stay typed errors.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { openJournal, RUN_STATUS } from '../src/engine/journal.mjs'
import { createQuestionCoordinator } from '../src/engine/question-coordinator.mjs'
import { registerRunRoutes } from '../index.mjs'

const tick = () => new Promise((resolve) => setImmediate(resolve))

function seedRunningRun(journal, runId = 'dwfrun-q') {
  journal.createRun({
    id: runId,
    parentSessionId: 'sess-parent',
    cwd: '/tmp/work',
    name: 'ask-parent',
    scriptText: 'return 1',
    scriptHash: 'hash',
    plan: { source: 'return 1', phases: [] },
    args: {},
    capsMaxConcurrency: 1,
  })
  journal.markRunning(runId)
  return runId
}

function routesFor({ journal, coordinator }) {
  const routes = new Map()
  const ctx = {
    inject(_deps, callback) {
      callback({
        get: (name) => (name === 'connection'
          ? {
            fetch: {
              register(route) {
                routes.set(route.path, route)
                return () => routes.delete(route.path)
              },
            },
          }
          : undefined),
        effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
      })
      return () => {}
    },
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
  }
  registerRunRoutes(ctx, {
    listRuns: async () => ({ runs: [] }),
    readRun: async () => ({ status: 'running' }),
    deleteRun: async () => true,
  }, { journal, activeRuns: new Map(), questionCoordinator: coordinator })
  return routes
}

async function call(routes, path, body) {
  const route = routes.get(path)
  assert.ok(route !== undefined, `route ${path} must exist`)
  const response = await route.fetch(new Request(`http://local${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
  }))
  return JSON.parse(await response.text())
}

test('the panel /reply route resumes the exact child waiter it answered', async () => {
  const journal = openJournal({ file: ':memory:' })
  try {
    const runId = seedRunningRun(journal)
    const wake = []
    const coordinator = createQuestionCoordinator({
      journal,
      wakeup: { question: async (row) => { wake.push(row); return { delivered: true } } },
      wakeTimeoutMs: 0,
    })
    const pending = coordinator.ask({
      runId,
      parentSessionId: 'sess-parent',
      actorSiteId: 'actor#1',
      actorOrdinal: 1,
      actorName: '调研员',
      childSessionId: 'sess-child',
      question: '部署到哪个环境？',
      context: '测试环境已就绪',
      options: ['staging', 'production'],
    })
    await tick()
    const [question] = journal.listQuestions(runId)
    assert.equal(question.status, 'pending')
    assert.equal(wake.length, 1, 'the parent is woken once for the question')

    const routes = routesFor({ journal, coordinator })
    const wrongSession = await call(routes, '/api/dsh-workflow-zcode/reply', {
      runId,
      requestId: question.requestId,
      sessionId: 'someone-else',
      answer: 'staging',
    })
    assert.equal(wrongSession.ok, false)
    assert.equal(wrongSession.error.code, 'forbidden')

    const answered = await call(routes, '/api/dsh-workflow-zcode/reply', {
      runId,
      requestId: question.requestId,
      sessionId: 'sess-parent',
      answer: 'staging',
    })
    assert.equal(answered.ok, true, JSON.stringify(answered))
    assert.equal(answered.value.question.status, 'answered')
    assert.equal(answered.value.question.answer, 'staging')

    const outcome = await pending
    assert.deepEqual(outcome, {
      ok: true,
      requestId: question.requestId,
      answer: 'staging',
      answeredBy: 'user',
    })
    assert.equal(journal.getQuestion(question.requestId).status, 'answered')

    const duplicate = await call(routes, '/api/dsh-workflow-zcode/reply', {
      runId,
      requestId: question.requestId,
      sessionId: 'sess-parent',
      answer: 'staging',
    })
    assert.equal(duplicate.ok, false, 'a duplicate answer must not fabricate success')
    await coordinator.close()
    await coordinator.close()
  } finally {
    journal.close()
  }
})

test('two concurrent waiters are independent; answering one does not release the other', async () => {
  const journal = openJournal({ file: ':memory:' })
  try {
    const runId = seedRunningRun(journal)
    const coordinator = createQuestionCoordinator({
      journal,
      wakeup: { question: async () => ({ delivered: true }) },
      wakeTimeoutMs: 0,
    })
    const first = coordinator.ask({
      runId, parentSessionId: 'sess-parent', actorSiteId: 'actor#1', actorOrdinal: 1,
      actorName: '甲', childSessionId: 'sess-a', question: '第一个问题',
    })
    const second = coordinator.ask({
      runId, parentSessionId: 'sess-parent', actorSiteId: 'actor#2', actorOrdinal: 1,
      actorName: '乙', childSessionId: 'sess-b', question: '第二个问题',
    })
    await tick()
    const rows = journal.listQuestions(runId)
    assert.equal(rows.length, 2)
    const firstRow = rows.find((row) => row.question === '第一个问题')
    const secondRow = rows.find((row) => row.question === '第二个问题')
    assert.ok(firstRow !== undefined && secondRow !== undefined)

    const firstReply = coordinator.reply({
      runId,
      requestId: firstRow.requestId,
      sessionId: 'sess-parent',
      answer: '先答第一个',
      answeredBy: 'user',
    })
    assert.equal(firstReply.ok, true)
    assert.equal((await first).answer, '先答第一个')
    assert.equal(journal.getQuestion(secondRow.requestId).status, 'pending', 'the other waiter is still pending')
    assert.equal(coordinator.size(), 1)

    coordinator.reply({
      runId,
      requestId: secondRow.requestId,
      sessionId: 'sess-parent',
      answer: '再答第二个',
      answeredBy: 'user',
    })
    assert.equal((await second).answer, '再答第二个')
    await coordinator.close()
  } finally {
    journal.close()
  }
})

test('cancelling the run or aborting the child settles waiters instead of hanging', async () => {
  const journal = openJournal({ file: ':memory:' })
  try {
    const runId = seedRunningRun(journal)
    const coordinator = createQuestionCoordinator({
      journal,
      wakeup: { question: async () => ({ delivered: true }) },
      wakeTimeoutMs: 0,
    })
    const abort = new AbortController()
    const aborted = coordinator.ask({
      runId, parentSessionId: 'sess-parent', actorSiteId: 'actor#1', actorOrdinal: 1,
      childSessionId: 'sess-abort', question: '会被中断的问题', signal: abort.signal,
    })
    await tick()
    abort.abort('user stopped the tool')
    const failure = await aborted
    assert.equal(failure.ok, false)
    assert.equal(failure.error.code, 'aborted')

    const runWide = coordinator.ask({
      runId, parentSessionId: 'sess-parent', actorSiteId: 'actor#2', actorOrdinal: 1,
      childSessionId: 'sess-run', question: 'run 结束时的问题',
    })
    await tick()
    await coordinator.cancelRun(runId, 'run_ended')
    const cancelled = await runWide
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.error.code, 'run_cancelled')
    assert.equal(journal.listQuestions(runId).every((row) => row.status === 'cancelled'), true)

    await coordinator.close()
  } finally {
    journal.close()
  }
})

test('a settled run refuses /reply before the boundary is reached', async () => {
  const journal = openJournal({ file: ':memory:' })
  try {
    const runId = seedRunningRun(journal)
    const coordinator = createQuestionCoordinator({
      journal,
      wakeup: { question: async () => ({ delivered: true }) },
      wakeTimeoutMs: 0,
    })
    journal.settleRun(runId, { status: RUN_STATUS.completed, result: { value: 1 } })
    const routes = routesFor({ journal, coordinator })
    const response = await call(routes, '/api/dsh-workflow-zcode/reply', {
      runId,
      requestId: 'qst-any',
      sessionId: 'sess-parent',
      answer: 'late',
    })
    assert.equal(response.ok, false)
    assert.equal(response.error.code, 'not-running')
    await coordinator.close()
  } finally {
    journal.close()
  }
})
