/**
 * Parent questions at the service boundary.
 *
 * Two contracts are pinned here:
 *
 * 1. **Projection** — a run's questions and its still-pending subset are part
 *    of the trace row, the run list carries the pending count, and the control
 *    `getRun` exposes both arrays. A journal written before the question API
 *    existed must still project as an empty list, never as a crash.
 * 2. **Answering** — an external caller may only answer its own run's pending
 *    question, and the final verdict always comes from the coordinator's
 *    atomic compare-and-set. A stale read must never be turned into a
 *    fabricated success.
 *
 * The journal and the coordinator are both in-memory doubles: these tests are
 * about the boundary, not about SQLite.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createTraceStore, projectQuestion, projectRunQuestions } from '../src/engine/trace-projection.mjs'
import { createWorkflowControlService, WorkflowServiceError } from '../src/engine/control-service.mjs'

const RUN_ID = 'dwfrun-q1'
const PARENT = 'sess-parent'

function questionRow(overrides = {}) {
  return {
    requestId: 'qst_1',
    runId: RUN_ID,
    parentSessionId: PARENT,
    actorSiteId: 'actor#1',
    actorOrdinal: 0,
    actorName: '调研员',
    childSessionId: 'sess-child-1',
    question: '继续吗？',
    context: '第一阶段已完成',
    options: ['继续', '停止'],
    status: 'pending',
    answer: null,
    answeredBy: null,
    reason: null,
    timeCreated: 1000,
    timeUpdated: 1000,
    ...overrides,
  }
}

function makeRun(overrides = {}) {
  const now = Date.now()
  return {
    id: RUN_ID,
    parentSessionId: PARENT,
    cwd: '/w',
    name: 'ask-demo',
    plan: { phases: [] },
    status: 'running',
    capsMaxConcurrency: 2,
    spentTokens: 0,
    resumeCount: 0,
    timeCreated: now - 500,
    timeUpdated: now,
    ...overrides,
  }
}

/**
 * A journal double: only the members the two projections actually read.
 * `questions` is mutable so a test can model a row settling between calls.
 */
function makeJournal({ run = makeRun(), questions = [questionRow()], supportQuestions = true } = {}) {
  const state = {
    run,
    questions: questions.map((row) => ({ ...row })),
  }
  const journal = {
    state,
    getRun: (id) => (id === state.run.id ? state.run : undefined),
    listRuns: () => [state.run],
    listNodes: () => [],
    listEvents: () => [],
    listEventsOfType: () => [],
    listActors: () => [],
    listArtifacts: () => [],
    getQuestion: (requestId) => state.questions.find((row) => row.requestId === requestId),
  }
  if (supportQuestions) {
    journal.listQuestions = (runId) => state.questions
      .filter((row) => row.runId === runId)
      .map((row) => ({ ...row }))
  }
  return journal
}

/**
 * A coordinator double that records the exact arguments it received.
 *
 * With a journal it also performs the compare-and-set the real coordinator
 * owns, so the control service's post-write verification sees a committed row.
 * `cas: false` models a coordinator that claims success without committing —
 * exactly the optimistic reply the service must not turn into a fake success.
 */
function makeCoordinator(handler, { journal = null, cas = true } = {}) {
  const calls = []
  const commit = (args) => {
    if (cas !== true || journal === null) return
    const row = journal.state.questions.find((entry) => entry.requestId === args.requestId)
    if (row === undefined || row.status !== 'pending') return
    row.status = 'answered'
    row.answer = args.answer
    row.answeredBy = args.answeredBy
    row.timeUpdated = (row.timeUpdated ?? 0) + 1
  }
  const settle = (args, verdict) => {
    if (verdict !== null && typeof verdict === 'object' && verdict.ok === true) commit(args)
    return verdict
  }
  return {
    calls,
    reply(args) {
      calls.push(args)
      const verdict = handler(args)
      if (verdict !== null && typeof verdict === 'object' && typeof verdict.then === 'function') {
        return verdict.then((settled) => settle(args, settled))
      }
      return settle(args, verdict)
    },
  }
}

function build(journal, questionCoordinator) {
  return createWorkflowControlService({ journal, activeRuns: new Map(), questionCoordinator })
}

const isServiceError = (code) => (error) => error instanceof WorkflowServiceError && error.code === code

test('trace projection: questions are copied, ordered, and split into pending', async () => {
  const answered = questionRow({
    requestId: 'qst_2',
    question: '已经继续了',
    status: 'answered',
    answer: '继续',
    answeredBy: 'user',
    timeCreated: 2000,
    timeUpdated: 2000,
  })
  const journal = makeJournal({ questions: [answered, questionRow()] })
  const trace = await createTraceStore(journal).readRun(RUN_ID)

  assert.equal(trace.questions.length, 2)
  // Creation order, not storage order.
  assert.deepEqual(trace.questions.map((question) => question.requestId), ['qst_1', 'qst_2'])
  assert.equal(trace.pendingQuestions.length, 1)
  assert.equal(trace.pendingQuestions[0].requestId, 'qst_1')
  assert.equal(trace.pendingQuestions[0].status, 'pending')
  assert.equal(trace.pendingQuestions[0].actorName, '调研员')
  assert.equal(trace.pendingQuestions[0].childSessionId, 'sess-child-1')
  assert.deepEqual(trace.pendingQuestions[0].options, ['继续', '停止'])

  const settled = trace.questions.find((question) => question.requestId === 'qst_2')
  assert.equal(settled.answer, '继续')
  assert.equal(settled.answeredBy, 'user')
  assert.equal(settled.status, 'answered')

  // The route serialises this: everything must survive JSON unchanged.
  assert.deepEqual(JSON.parse(JSON.stringify(trace)), trace)
})

test('trace projection: the run list carries a pending question count', async () => {
  const journal = makeJournal({
    questions: [
      questionRow(),
      questionRow({ requestId: 'qst_2', status: 'answered', answer: '好', answeredBy: 'parent-model' }),
      questionRow({ requestId: 'qst_3', question: '还有吗？' }),
    ],
  })
  const listed = await createTraceStore(journal).listRuns({ parentSessionId: PARENT })
  assert.equal(listed.runs.length, 1)
  assert.equal(listed.runs[0].pendingQuestionCount, 2)
  assert.equal('questions' in listed.runs[0], false, 'the list row stays compact')
})

test('trace projection: a journal without the question API yields empty arrays', async () => {
  const journal = makeJournal({ supportQuestions: false })
  const store = createTraceStore(journal)
  const trace = await store.readRun(RUN_ID)
  assert.deepEqual(trace.questions, [])
  assert.deepEqual(trace.pendingQuestions, [])
  assert.equal((await store.listRuns({})).runs[0].pendingQuestionCount, 0)
})

test('projectRunQuestions: a malformed list or row never invents a value', () => {
  assert.deepEqual(projectRunQuestions({}, RUN_ID), { questions: [], pendingQuestions: [] })
  assert.deepEqual(projectRunQuestions({ listQuestions: () => null }, RUN_ID), { questions: [], pendingQuestions: [] })

  const projected = projectQuestion({ requestId: 'qst_x' })
  assert.equal(projected.requestId, 'qst_x')
  assert.equal(projected.status, null)
  assert.equal(projected.answer, null)
  assert.equal(projected.options, null)
  assert.equal(projected.actorOrdinal, null)
})

test('control getRun: the run carries questions and the pending subset', async () => {
  const journal = makeJournal({
    questions: [questionRow(), questionRow({ requestId: 'qst_2', status: 'cancelled', reason: 'run_ended' })],
  })
  const service = build(journal)
  const detail = await service.getRun({ runId: RUN_ID, sessionId: PARENT })

  assert.equal(detail.questions.length, 2)
  assert.equal(detail.pendingQuestions.length, 1)
  assert.equal(detail.pendingQuestions[0].requestId, 'qst_1')
  assert.equal(detail.questions.find((question) => question.requestId === 'qst_2').reason, 'run_ended')
})

test('replyQuestion: only the owning parent session may answer', async () => {
  const journal = makeJournal()
  const coordinator = makeCoordinator(() => ({ ok: true, question: questionRow({ status: 'answered' }) }))
  const service = build(journal, coordinator)

  await assert.rejects(
    service.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: 'sess-impostor', answer: '继续' }),
    isServiceError('WORKFLOW_FORBIDDEN'),
  )
  assert.equal(coordinator.calls.length, 0, 'an unauthorized caller never reaches the coordinator')

  // A legacy run with no recorded parent session cannot be answered either.
  const legacy = makeJournal({ run: makeRun({ parentSessionId: null }) })
  await assert.rejects(
    build(legacy, coordinator).replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' }),
    isServiceError('WORKFLOW_FORBIDDEN'),
  )
  assert.equal(coordinator.calls.length, 0)
})

test('replyQuestion: a settled run or a settled question is refused before the coordinator', async () => {
  const completed = makeJournal({ run: makeRun({ status: 'completed' }) })
  const coordinator = makeCoordinator(() => ({ ok: true, question: questionRow() }))
  await assert.rejects(
    build(completed, coordinator).replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' }),
    isServiceError('WORKFLOW_NOT_RUNNING'),
  )

  const settled = makeJournal({
    questions: [questionRow({ status: 'answered', answer: '继续', answeredBy: 'user' })],
  })
  await assert.rejects(
    build(settled, coordinator).replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '再继续' }),
    isServiceError('WORKFLOW_QUESTION_NOT_PENDING'),
  )
  assert.equal(coordinator.calls.length, 0)
})

test('replyQuestion: a question of another run or an unknown id is not found', async () => {
  const foreign = makeJournal({ questions: [questionRow({ runId: 'other-run' })] })
  const coordinator = makeCoordinator(() => ({ ok: true, question: questionRow() }))
  await assert.rejects(
    build(foreign, coordinator).replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' }),
    isServiceError('WORKFLOW_QUESTION_NOT_FOUND'),
  )
  await assert.rejects(
    build(makeJournal(), coordinator).replyQuestion({ runId: RUN_ID, requestId: 'qst_missing', sessionId: PARENT, answer: '继续' }),
    isServiceError('WORKFLOW_QUESTION_NOT_FOUND'),
  )
  assert.equal(coordinator.calls.length, 0)
})

test('replyQuestion: the coordinator receives the exact call including answeredBy', async () => {
  const journal = makeJournal()
  const coordinator = makeCoordinator(async (args) => ({
    ok: true,
    question: questionRow({
      status: 'answered',
      answer: args.answer,
      answeredBy: args.answeredBy,
      timeUpdated: 3000,
    }),
  }), { journal })
  const service = build(journal, coordinator)

  const result = await service.replyQuestion({
    runId: RUN_ID,
    requestId: 'qst_1',
    sessionId: PARENT,
    answer: '  继续  ',
    answeredBy: 'user',
  })

  assert.deepEqual(coordinator.calls, [{
    runId: RUN_ID,
    requestId: 'qst_1',
    sessionId: PARENT,
    answer: '继续',
    answeredBy: 'user',
  }])
  assert.equal(result.status, 'answered')
  assert.equal(result.answered, true)
  assert.equal(result.answeredBy, 'user')
  assert.equal(result.question.status, 'answered')
  assert.equal(result.question.answer, '继续')
  assert.equal(result.question.answeredBy, 'user')
})

test('replyQuestion: parent-model is the default answer source', async () => {
  const journal = makeJournal()
  const coordinator = makeCoordinator((args) => ({
    ok: true,
    question: questionRow({ status: 'answered', answer: args.answer, answeredBy: args.answeredBy }),
  }), { journal })
  const service = build(journal, coordinator)
  const result = await service.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' })
  assert.equal(coordinator.calls[0].answeredBy, 'parent-model')
  assert.equal(result.answeredBy, 'parent-model')
})

test('replyQuestion: the coordinator verdict wins over a stale pending read', async () => {
  const coordinator = makeCoordinator(() => ({ ok: false, reason: 'not_pending' }))
  const service = build(makeJournal(), coordinator)
  // The journal still says `pending`; only the coordinator saw the race.
  await assert.rejects(
    service.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' }),
    (error) => error instanceof WorkflowServiceError
      && error.code === 'WORKFLOW_QUESTION_NOT_PENDING'
      && error.reason === 'not_pending',
  )
  assert.equal(coordinator.calls.length, 1, 'the CAS owner was asked, not bypassed')
})

test('replyQuestion: an optimistic coordinator verdict is not a fake success', async () => {
  const journal = makeJournal()
  // The coordinator says `ok` but its durable CAS never committed the row.
  const coordinator = makeCoordinator(() => ({
    ok: true,
    question: questionRow({ status: 'answered', answer: '继续', answeredBy: 'parent-model' }),
  }), { journal, cas: false })
  const service = build(journal, coordinator)

  await assert.rejects(
    service.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' }),
    isServiceError('WORKFLOW_QUESTION_CONFLICT'),
  )
  // The journal still records the truth: nobody answered it.
  assert.equal(journal.getQuestion('qst_1').status, 'pending')
})

test('replyQuestion: an answer that lost the CAS race is a conflict, not a success', async () => {
  const journal = makeJournal()
  const coordinator = makeCoordinator(() => {
    // Another writer won while this caller was in flight.
    const row = journal.state.questions[0]
    row.status = 'answered'
    row.answer = '别人的答案'
    row.answeredBy = 'user'
    return { ok: true, question: questionRow({ status: 'answered', answer: '继续', answeredBy: 'parent-model' }) }
  }, { journal, cas: false })
  const service = build(journal, coordinator)

  await assert.rejects(
    service.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' }),
    isServiceError('WORKFLOW_QUESTION_CONFLICT'),
  )
  assert.equal(journal.getQuestion('qst_1').answer, '别人的答案')
})

test('replyQuestion: a synchronous coordinator is awaited correctly', async () => {
  const journal = makeJournal()
  const coordinator = makeCoordinator((args) => ({
    ok: true,
    question: questionRow({ status: 'answered', answer: args.answer, answeredBy: args.answeredBy }),
  }), { journal })
  const service = build(journal, coordinator)
  const result = await service.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' })
  assert.equal(result.answered, true)
  assert.equal(journal.getQuestion('qst_1').status, 'answered')
})


test('replyQuestion: every coordinator refusal maps to a stable service error', async () => {
  const cases = [
    ['parent_mismatch', 'WORKFLOW_FORBIDDEN'],
    ['not_found', 'WORKFLOW_QUESTION_NOT_FOUND'],
    ['wrong_run', 'WORKFLOW_QUESTION_NOT_FOUND'],
    ['no_waiter', 'WORKFLOW_QUESTION_NOT_PENDING'],
    ['reply_mismatch', 'WORKFLOW_QUESTION_CONFLICT'],
    ['coordinator_not_ready', 'WORKFLOW_UNAVAILABLE'],
    ['coordinator_closed', 'WORKFLOW_UNAVAILABLE'],
    ['wakeup_delivery_failed', 'WORKFLOW_WAKEUP_FAILED'],
    ['unexpected_future_reason', 'WORKFLOW_QUESTION_FAILED'],
  ]
  for (const [reason, code] of cases) {
    const coordinator = makeCoordinator(() => ({ ok: false, reason }))
    const service = build(makeJournal(), coordinator)
    await assert.rejects(
      service.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' }),
      (error) => error instanceof WorkflowServiceError && error.code === code && error.reason === reason,
      `reason ${reason} must map to ${code}`,
    )
  }
})

test('replyQuestion: missing coordinator or a throwing coordinator is an explicit failure', async () => {
  const noCoordinator = build(makeJournal(), undefined)
  await assert.rejects(
    noCoordinator.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' }),
    isServiceError('WORKFLOW_UNAVAILABLE'),
  )

  const throwing = build(makeJournal(), makeCoordinator(() => {
    throw new Error('journal unavailable')
  }))
  await assert.rejects(
    throwing.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' }),
    isServiceError('WORKFLOW_QUESTION_FAILED'),
  )

  const garbage = build(makeJournal(), makeCoordinator(() => null))
  await assert.rejects(
    garbage.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续' }),
    isServiceError('WORKFLOW_QUESTION_FAILED'),
  )
})

test('replyQuestion: bad input is rejected without reaching the coordinator', async () => {
  const coordinator = makeCoordinator(() => ({ ok: true, question: questionRow() }))
  const service = build(makeJournal(), coordinator)

  await assert.rejects(
    service.replyQuestion({ runId: RUN_ID, requestId: '', sessionId: PARENT, answer: '继续' }),
    isServiceError('WORKFLOW_BAD_REQUEST'),
  )
  await assert.rejects(
    service.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '   ' }),
    isServiceError('WORKFLOW_BAD_REQUEST'),
  )
  await assert.rejects(
    service.replyQuestion({ runId: RUN_ID, requestId: 'qst_1', sessionId: PARENT, answer: '继续', answeredBy: 'robot' }),
    isServiceError('WORKFLOW_BAD_REQUEST'),
  )
  assert.equal(coordinator.calls.length, 0)
})
