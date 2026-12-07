/**
 * Offline checks for the parent wakeup seam.
 *
 * Everything here is an in-memory fake: no real Session, no `runs.db`, no
 * Host. The behaviours pinned are the ones that would wake the wrong session
 * in production — archived parents, invented cold sessions, a `steer` into an
 * idle parent, duplicate settlements, and a flush failure mistaken for an
 * undelivered message.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  WAKEUP_ARTIFACT_LIMIT,
  WAKEUP_EVENT,
  WAKEUP_SUMMARY_LIMIT,
  WAKEUP_TEXT_LIMIT,
  createParentWakeup,
  isParentStopReason,
  preview,
  questionText,
  settlementAttemptKey,
  settlementText,
} from '../src/engine/parent-wakeup.mjs'

/** A journal that records events and can answer `getQuestion`. */
function fakeJournal({ questions = new Map(), appendEvent } = {}) {
  const events = []
  return {
    events,
    questions,
    appendEvent(runId, type, payload) {
      if (appendEvent !== undefined) appendEvent(runId, type, payload)
      events.push({ runId, type, payload })
      return events.length
    },
    getQuestion(requestId) {
      return questions.get(requestId)
    },
  }
}

/** One live parent Agent with a recording inbox. */
function fakeAgent({ id = 'sess-parent', status = 'idle', throws } = {}) {
  const sent = []
  const agent = {
    id,
    status,
    session: { id },
    followup(message) {
      if (throws !== undefined) throw throws
      sent.push({ mode: 'followup', message })
    },
    steer(message) {
      if (throws !== undefined) throw throws
      sent.push({ mode: 'steer', message })
    },
  }
  return { agent, sent }
}

/** A ctx exposing exactly the services a test composes. */
function fakeCtx({ live = new Map(), controller, registry, sessions, flushThrows, logger } = {}) {
  const services = {
    agents: { get: (id) => live.get(id) },
    sessions: sessions ?? {
      async flush() { return true },
    },
  }
  if (controller !== undefined) services.sessionController = controller
  if (registry !== undefined) services.workspaceRegistry = registry
  if (flushThrows !== undefined) {
    services.sessions = {
      async flush() { throw flushThrows },
    }
  }
  return {
    logger: logger ?? { warn() {} },
    get(name) {
      return services[name]
    },
  }
}

/** A registry whose archive set the tests can move. */
function fakeRegistry({ archived = [] } = {}) {
  const state = { archived: new Set(archived) }
  const calls = []
  return {
    state,
    calls,
    get archivedSessionIds() { return [...state.archived] },
    archiveSession(id) { calls.push(['archive', id]); return Promise.resolve() },
    unarchiveSession(id) { calls.push(['unarchive', id]); return Promise.resolve() },
  }
}

/** Run `wakeup.question` with one durable row. */
const questionRow = (overrides = {}) => ({
  requestId: 'qst_1',
  runId: 'dwfrun-1',
  parentSessionId: 'sess-parent',
  actorSiteId: 'actor#1',
  actorOrdinal: 1,
  actorName: '审阅员',
  childSessionId: 'sess-child',
  question: '选哪一个方案？',
  context: '两个方案都可行。',
  options: ['A', 'B'],
  status: 'pending',
  ...overrides,
})

test('an archived parent is skipped, journaled, and never unarchived', async () => {
  const { agent, sent } = fakeAgent()
  const registry = fakeRegistry({ archived: ['sess-parent'] })
  const journal = fakeJournal()
  const wakeup = createParentWakeup({
    ctx: fakeCtx({ live: new Map([['sess-parent', agent]]), registry }),
    journal,
    questionDelivery: 'followup',
  })

  const outcome = await wakeup.question(questionRow())
  assert.deepEqual(outcome, { delivered: false, reason: 'parent-archived' })
  assert.equal(sent.length, 0, 'no message may reach an archived session')
  assert.deepEqual(registry.calls, [], 'wakeup must not archive or unarchive anything')
  const skipped = journal.events.find((event) => event.type === WAKEUP_EVENT.skipped)
  assert.equal(skipped?.payload.reason, 'parent-archived')
  assert.equal(skipped?.payload.requestId, 'qst_1')
})

test('without a registry the live Agent fallback is used', async () => {
  const { agent, sent } = fakeAgent()
  const journal = fakeJournal()
  const wakeup = createParentWakeup({
    ctx: fakeCtx({ live: new Map([['sess-parent', agent]]), registry: undefined }),
    journal,
  })

  const outcome = await wakeup.question(questionRow())
  assert.equal(outcome.delivered, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].mode, 'followup', 'a question defaults to followup')
  assert.ok(journal.events.some((event) => event.type === WAKEUP_EVENT.delivered))
})

test('a cold parent is resolved through the controller and never resumed or created', async () => {
  const { agent, sent } = fakeAgent()
  const calls = []
  const controller = {
    async resolveAgent(sessionId) {
      calls.push(sessionId)
      return { agent }
    },
  }
  const agents = {
    get: () => undefined,
    resume: () => { throw new Error('wakeup must not resume a session') },
    create: () => { throw new Error('wakeup must not create a session') },
  }
  const journal = fakeJournal()
  const wakeup = createParentWakeup({
    ctx: { get: (name) => (name === 'agents' ? agents : name === 'sessionController' ? controller : undefined), logger: { warn() {} } },
    journal,
  })

  const outcome = await wakeup.question(questionRow())
  assert.equal(outcome.delivered, true)
  assert.deepEqual(calls, ['sess-parent'])
  assert.equal(sent.length, 1)
})

test('an archive that lands during cold activation refuses the delivery', async () => {
  const { agent, sent } = fakeAgent()
  const registry = fakeRegistry()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const controller = {
    async resolveAgent() {
      await gate
      return { agent }
    },
  }
  const journal = fakeJournal()
  const wakeup = createParentWakeup({
    ctx: fakeCtx({ live: new Map(), controller, registry }),
    journal,
  })

  const pending = wakeup.question(questionRow())
  registry.state.archived.add('sess-parent')
  release()
  const outcome = await pending
  assert.deepEqual(outcome, { delivered: false, reason: 'parent-archived' })
  assert.equal(sent.length, 0, 'the post-await archive check must win')
})

test('a missing controller and no live Agent is a refusal, not a guess', async () => {
  const journal = fakeJournal()
  const wakeup = createParentWakeup({
    ctx: fakeCtx({ live: new Map(), controller: undefined }),
    journal,
  })
  const outcome = await wakeup.question(questionRow())
  assert.deepEqual(outcome, { delivered: false, reason: 'parent-session-cold' })
  assert.equal(journal.events.at(-1)?.type, WAKEUP_EVENT.skipped)
})

test('questionDelivery steer is used only for a running parent', async () => {
  for (const [status, mode] of [['running', 'steer'], ['idle', 'followup']]) {
    const { agent, sent } = fakeAgent({ status })
    const journal = fakeJournal()
    const wakeup = createParentWakeup({
      ctx: fakeCtx({ live: new Map([['sess-parent', agent]]) }),
      journal,
      questionDelivery: 'steer',
    })
    const outcome = await wakeup.question(questionRow())
    assert.equal(outcome.delivered, true)
    assert.equal(sent[0].mode, mode, `a ${status} parent must receive ${mode}`)
  }
})

test('a question that settled during activation is not delivered', async () => {
  const { agent, sent } = fakeAgent()
  const questions = new Map()
  const journal = fakeJournal({ questions })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const controller = { async resolveAgent() { await gate; return { agent } } }
  const wakeup = createParentWakeup({
    ctx: fakeCtx({ live: new Map(), controller }),
    journal,
  })

  const pending = wakeup.question(questionRow())
  // The parent answered (or the run cancelled it) while the cold parent loaded.
  questions.set('qst_1', { requestId: 'qst_1', status: 'answered', answer: 'A' })
  release()
  const outcome = await pending
  assert.deepEqual(outcome, { delivered: false, reason: 'question-settled' })
  assert.equal(sent.length, 0)
})

test('the message is a valid user notice and names the answering protocol', async () => {
  const { agent, sent } = fakeAgent()
  const wakeup = createParentWakeup({ ctx: fakeCtx({ live: new Map([['sess-parent', agent]]) }), journal: fakeJournal() })
  await wakeup.question(questionRow())

  const message = sent[0].message
  assert.equal(message.role, 'user')
  assert.equal(typeof message.id, 'string')
  assert.ok(message.id.length > 0, 'the message needs a durable identity')
  assert.deepEqual(message.content.map((block) => block.type), ['text'])
  assert.equal(message.source.kind, 'zcode-workflow')
  assert.equal(message.source.form, 'notice')
  assert.ok(message.source.summary.length <= WAKEUP_SUMMARY_LIMIT, 'a notice summary must fit the Host bound')
  assert.ok(!message.source.summary.includes('\n'), 'a summary is one line')

  const text = message.content[0].text
  assert.match(text, /reply_zcode_workflow/)
  assert.match(text, /run_id/)
  assert.match(text, /request_id/)
  assert.match(text, /answer/)
  assert.match(text, /user/i, 'the parent must ask the user first')
  assert.match(text, /选哪一个方案/u)
  assert.match(text, /审阅员/)
  assert.match(text, /parent session: sess-parent/)
})

test('question text is bounded and lists at most a few options', () => {
  const text = questionText(questionRow({
    question: 'Q'.repeat(5_000),
    context: 'C'.repeat(5_000),
    options: Array.from({ length: 40 }, (_, index) => `option-${index}`),
  }))
  assert.ok(text.length <= WAKEUP_TEXT_LIMIT, 'the whole body has a ceiling')
  assert.ok(text.includes('…'), 'a truncated field marks the cut')
  assert.ok(text.includes('option-7'))
  assert.ok(!text.includes('option-39'))
})

test('settlement carries every supplied field and caps the artifact list', () => {
  const artifacts = Array.from({ length: 12 }, (_, index) => ({
    artifactId: `artifact-${index}`, kind: 'markdown', title: `标题 ${index}`,
  }))
  const text = settlementText({
    runId: 'dwfrun-9',
    workflowId: 'weekly-report',
    status: 'failed',
    durationMs: 65_000,
    attemptId: 'attempt-2',
    resumeCount: 1,
    reason: { kind: 'error', message: 'the model call failed' },
    error: { code: 'llm_failed', message: 'the model call failed' },
    value: { total: 3, items: ['a', 'b'] },
    artifacts,
    parentSessionId: 'sess-parent',
  })
  assert.match(text, /dwfrun-9/)
  assert.match(text, /weekly-report/)
  assert.match(text, /failed/)
  assert.match(text, /1m 5s/, 'a long duration is rendered, not hidden')
  assert.match(text, /attempt-2/)
  assert.match(text, /llm_failed/)
  assert.match(text, /the model call failed/)
  assert.match(text, /"total":3/)
  assert.match(text, /12/, 'the total artifact count is stated')
  assert.match(text, /parent session: sess-parent/, 'the recipient is named for a reader of the log')
  assert.match(text, /7 more not listed/, 'the unlisted remainder is named')
  assert.ok(text.includes(`artifact-${WAKEUP_ARTIFACT_LIMIT - 1}`))
  assert.ok(!text.includes(`artifact-${WAKEUP_ARTIFACT_LIMIT}`))
  assert.ok(text.length <= WAKEUP_TEXT_LIMIT)
})

test('settlement is delivered exactly once per attempt and once more after a resume', async () => {
  const { agent, sent } = fakeAgent()
  const journal = fakeJournal()
  const wakeup = createParentWakeup({ ctx: fakeCtx({ live: new Map([['sess-parent', agent]]) }), journal })
  const base = {
    runId: 'dwfrun-1',
    workflowId: 'wf',
    status: 'completed',
    durationMs: 1_200,
    value: { ok: true },
    artifacts: [],
    parentSessionId: 'sess-parent',
    attemptId: 'attempt-1',
  }

  assert.equal((await wakeup.settlement(base)).delivered, true)
  const duplicate = await wakeup.settlement({ ...base, status: 'failed' })
  assert.deepEqual(duplicate, { delivered: false, reason: 'duplicate' })
  assert.equal(sent.length, 1, 'one attempt wakes the parent once')

  // The same run resumed is a NEW attempt and must notify again; otherwise a
  // resumed run would settle silently.
  const resumed = await wakeup.settlement({ ...base, attemptId: 'attempt-1', resumeCount: 1, status: 'failed' })
  assert.equal(resumed.delivered, true)
  assert.equal(sent.length, 2)
  assert.equal(settlementAttemptKey({ runId: 'r', attemptId: 'a' }), 'r::attempt:a::resume:-')
  assert.equal(settlementAttemptKey({ runId: 'r', attemptId: 'a', resumeCount: 2 }), 'r::attempt:a::resume:2')
  assert.equal(settlementAttemptKey({ runId: 'r' }), 'r::attempt:unlabelled::resume:-')
  assert.equal(sent.every((entry) => entry.mode === 'followup'), true, 'a settlement is always a follow-up')
})

test('two concurrent settlements of one attempt admit one message', async () => {
  const { agent, sent } = fakeAgent()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const ctx = fakeCtx({ live: new Map([['sess-parent', agent]]) })
  const sessions = { async flush() { await gate; return true } }
  ctx.get = ((original) => (name) => (name === 'sessions' ? sessions : original(name)))(ctx.get)
  const wakeup = createParentWakeup({ ctx, journal: fakeJournal() })
  const input = {
    runId: 'dwfrun-2', status: 'completed', parentSessionId: 'sess-parent', attemptId: 'once',
  }
  const first = wakeup.settlement(input)
  const second = wakeup.settlement(input)
  // Both calls have passed the synchronous claim by now; let the admitted one finish.
  release()
  const outcomes = await Promise.all([first, second])
  assert.equal(outcomes.filter((outcome) => outcome.delivered === true).length, 1)
  assert.equal(outcomes.filter((outcome) => outcome.reason === 'duplicate').length, 1)
  assert.equal(sent.length, 1)
})

test('a flush failure is reported as delivered-but-uncertain, never as a failure', async () => {
  const { agent, sent } = fakeAgent()
  const journal = fakeJournal()
  const wakeup = createParentWakeup({
    ctx: fakeCtx({ live: new Map([['sess-parent', agent]]), flushThrows: new Error('disk is full') }),
    journal,
  })

  const outcome = await wakeup.settlement({
    runId: 'dwfrun-3', status: 'completed', parentSessionId: 'sess-parent', attemptId: 'a1',
  })
  assert.equal(outcome.delivered, true)
  assert.equal(outcome.reason, 'flush-failed')
  assert.equal(sent.length, 1)
  const delivered = journal.events.find((event) => event.type === WAKEUP_EVENT.delivered)
  assert.equal(delivered?.payload.flush, 'failed')
})

test('a throwing send is journaled as failed and never escapes', async () => {
  const { agent } = fakeAgent({ throws: new Error('inbox is closed') })
  const journal = fakeJournal()
  const wakeup = createParentWakeup({ ctx: fakeCtx({ live: new Map([['sess-parent', agent]]) }), journal })
  const outcome = await wakeup.question(questionRow())
  assert.equal(outcome.delivered, false)
  assert.match(outcome.reason, /delivery-failed/)
  assert.equal(journal.events.at(-1)?.type, WAKEUP_EVENT.failed)
})

test('a journal write failure does not break delivery', async () => {
  const { agent, sent } = fakeAgent()
  const wakeup = createParentWakeup({
    ctx: fakeCtx({ live: new Map([['sess-parent', agent]]) }),
    journal: fakeJournal({ appendEvent() { throw new Error('journal is closed') } }),
  })
  const outcome = await wakeup.question(questionRow())
  assert.equal(outcome.delivered, true)
  assert.equal(sent.length, 1)
})

test('a parent stop or host unload reason skips the notification', async () => {
  for (const reason of ['the owning session was stopped', 'the host unloaded the workflow plugin', { kind: 'parent' }]) {
    const { agent, sent } = fakeAgent()
    const journal = fakeJournal()
    const wakeup = createParentWakeup({ ctx: fakeCtx({ live: new Map([['sess-parent', agent]]) }), journal })
    const outcome = await wakeup.settlement({
      runId: 'dwfrun-4', status: 'cancelled', parentSessionId: 'sess-parent', reason,
    })
    assert.deepEqual(outcome, { delivered: false, reason: 'parent-stopped' })
    assert.equal(sent.length, 0)
  }
  assert.equal(isParentStopReason({ kind: 'user' }), false, 'a user cancellation still notifies the parent')
  assert.equal(isParentStopReason('the run was cancelled'), false)
})

test('close() stops every further notification', async () => {
  const { agent, sent } = fakeAgent()
  const wakeup = createParentWakeup({ ctx: fakeCtx({ live: new Map([['sess-parent', agent]]) }), journal: fakeJournal() })
  wakeup.close()
  const outcome = await wakeup.question(questionRow())
  assert.deepEqual(outcome, { delivered: false, reason: 'host-unloaded' })
  assert.equal(sent.length, 0)
})

test('a settlement whose send failed may be retried; only a delivered attempt is claimed', async () => {
  let fail = true
  const sent = []
  const agent = {
    id: 'sess-parent',
    status: 'idle',
    session: { id: 'sess-parent' },
    followup(message) {
      if (fail) throw new Error('inbox is closed')
      sent.push(message)
    },
  }
  const journal = fakeJournal()
  const wakeup = createParentWakeup({ ctx: fakeCtx({ live: new Map([['sess-parent', agent]]) }), journal })
  const input = {
    runId: 'dwfrun-retry', status: 'failed', parentSessionId: 'sess-parent', attemptId: 'attempt-1',
  }

  const refused = await wakeup.settlement(input)
  assert.equal(refused.delivered, false)
  assert.match(refused.reason, /delivery-failed/)

  fail = false
  const retried = await wakeup.settlement(input)
  assert.equal(retried.delivered, true)
  assert.equal(sent.length, 1)

  // The attempt is claimed from the successful send on: no third message.
  const duplicate = await wakeup.settlement(input)
  assert.deepEqual(duplicate, { delivered: false, reason: 'duplicate' })
  assert.equal(sent.length, 1)
})

test('preview never throws on a cyclic value', () => {
  const value = { name: 'loop' }
  value.self = value
  assert.equal(preview(value), '[object Object]')
  assert.equal(preview(undefined), '')
  assert.match(preview({ a: 1 }), /"a":1/)
})
