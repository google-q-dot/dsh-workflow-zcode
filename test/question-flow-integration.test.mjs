/**
 * 0.3 subagent-question flow: journal → coordinator waiter → `/reply` route or
 * the public `zcodeWorkflow.replyQuestion` service → resumed subagent.
 *
 * The assertions are deliberately split by seam:
 *
 * - the HTTP route and the public service are exercised over the REAL
 *   `registerRunRoutes` / `createWorkflowControlService` code paths;
 * - the end-to-end case drives a real `apply()` run: the fake child asks an
 *   actor, the fake actor's `ask_parent_session` tool is the real one, and the
 *   answer travels back through the journal CAS;
 * - concurrency, abort, close and crash-recovery are pinned separately, because
 *   each one is a distinct "the waiter must never dangle" path.
 *
 * The `ask_parent_session` tool parameters themselves are covered by
 * `test/engine-host-adapter.test.mjs` ("registered with the actor identity the
 * pool declared"); this file covers the coordinator/service/route contract.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, registerRunRoutes } from '../index.mjs'
import { openJournal } from '../src/engine/journal.mjs'
import { createTraceStore } from '../src/engine/trace-projection.mjs'
import { createWorkflowControlService } from '../src/engine/control-service.mjs'
import { createQuestionCoordinator } from '../src/engine/question-coordinator.mjs'

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, label, timeoutMs = 4_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const ASK = {
  runId: 'run-q1',
  parentSessionId: 'sess-parent',
  actorSiteId: 'actor#1',
  actorOrdinal: 0,
  actorName: 'analyst',
  childSessionId: 'sess-child',
}

/** A running run plus the real coordinator, control service and reply route. */
async function createRouteHarness() {
  const directory = await mkdtemp(join(tmpdir(), 'zcode-question-route-'))
  const journal = openJournal({ file: join(directory, 'runs.db') })
  journal.createRun({
    id: ASK.runId,
    parentSessionId: ASK.parentSessionId,
    cwd: directory,
    name: 'question-flow',
    scriptText: 'return 1',
    scriptHash: 'h',
    plan: {},
    args: {},
  })
  journal.markRunning(ASK.runId)

  const woken = []
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: {
      question: async (row) => {
        woken.push(row)
        return { delivered: true }
      },
    },
    wakeTimeoutMs: 0,
  })
  const control = createWorkflowControlService({
    journal,
    questionCoordinator: coordinator,
    sessionPolicy: { get: () => false, set: () => false },
  })

  const routes = new Map()
  const disposers = []
  const ctx = {
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
    inject(deps, callback) {
      if (Array.isArray(deps) && deps.includes('connection')) callback(ctx)
      return () => {}
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    get(name) { return ctx[name] },
  }
  registerRunRoutes(ctx, createTraceStore(journal), {
    journal,
    activeRuns: new Map(),
    questionCoordinator: coordinator,
    replyQuestion: (args) => control.replyQuestion(args),
    sessionPolicy: { get: () => false, set: () => false },
  })

  const route = routes.get('/api/dsh-workflow-zcode/reply')
  if (route === undefined) throw new Error('the /reply route was not registered')

  return {
    directory,
    journal,
    coordinator,
    control,
    woken,
    ask: (overrides = {}) => coordinator.ask({ ...ASK, question: '继续吗？', ...overrides }),
    async reply(body) {
      const response = await route.fetch({ json: async () => body })
      return response.json()
    },
    async dispose() {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* route teardown is best effort */ }
      }
      await coordinator.close()
      journal.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

test('/reply route: a pending question resumes its waiter exactly once and commits the answer', async () => {
  const kit = await createRouteHarness()
  try {
    const pending = kit.ask({ question: '第一阶段完成了吗？', options: ['完成', '继续'] })
    await waitFor(() => kit.woken.length === 1, 'the question to reach the parent')
    const requestId = kit.woken[0].requestId
    assert.equal(kit.journal.getQuestion(requestId).status, 'pending')

    const answered = await kit.reply({
      runId: ASK.runId,
      requestId,
      sessionId: ASK.parentSessionId,
      answer: '完成',
    })
    assert.equal(answered.ok, true, JSON.stringify(answered))
    assert.equal(answered.value.status, 'answered')
    assert.equal(answered.value.question.answer, '完成')
    assert.equal(answered.value.question.answeredBy, 'user')

    const outcome = await pending
    assert.equal(outcome.ok, true)
    assert.equal(outcome.requestId, requestId)
    assert.equal(outcome.answer, '完成')
    assert.equal(outcome.answeredBy, 'user')

    const row = kit.journal.getQuestion(requestId)
    assert.equal(row.status, 'answered')
    assert.equal(row.answer, '完成')
    assert.equal(row.answeredBy, 'user')
    assert.ok(kit.journal.listEvents(ASK.runId).some((event) => event.type === 'question-answered'))

    // A second answer is a stable refusal, never a second delivery.
    const duplicate = await kit.reply({
      runId: ASK.runId,
      requestId,
      sessionId: ASK.parentSessionId,
      answer: '再答一次',
    })
    assert.equal(duplicate.ok, false)
    assert.equal(duplicate.error.code, 'WORKFLOW_QUESTION_NOT_PENDING')
    assert.equal(kit.journal.getQuestion(requestId).answer, '完成')
  } finally {
    await kit.dispose()
  }
})

test('/reply route: cross-session and unknown-run answers are refused without touching the waiter', async () => {
  const kit = await createRouteHarness()
  try {
    const pending = kit.ask({ question: '跨会话？' })
    await waitFor(() => kit.woken.length === 1, 'the question to reach the parent')
    const requestId = kit.woken[0].requestId

    const foreign = await kit.reply({
      runId: ASK.runId,
      requestId,
      sessionId: 'sess-somebody-else',
      answer: '偷答',
    })
    assert.equal(foreign.ok, false)
    assert.equal(foreign.error.code, 'forbidden')
    assert.equal(kit.journal.getQuestion(requestId).status, 'pending', 'a refusal must not consume the question')

    const unknown = await kit.reply({
      runId: 'run-does-not-exist',
      requestId,
      sessionId: ASK.parentSessionId,
      answer: '答',
    })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error.code, 'unknown-run')

    const accepted = await kit.reply({
      runId: ASK.runId,
      requestId,
      sessionId: ASK.parentSessionId,
      answer: '本人回答',
    })
    assert.equal(accepted.ok, true)
    assert.equal((await pending).answer, '本人回答')
  } finally {
    await kit.dispose()
  }
})

test('/reply route: refuses a run that is no longer running', async () => {
  const kit = await createRouteHarness()
  try {
    // A second run that never entered `running`: the route's own status gate
    // must answer before the coordinator is consulted.
    kit.journal.createRun({
      id: 'run-done',
      parentSessionId: ASK.parentSessionId,
      cwd: kit.directory,
      name: 'settled',
      scriptText: 'return 1',
      scriptHash: 'h2',
      plan: {},
      args: {},
    })
    kit.journal.settleRun('run-done', { status: 'completed', result: { value: 1 } })

    const refused = await kit.reply({
      runId: 'run-done',
      requestId: 'qst-whatever',
      sessionId: ASK.parentSessionId,
      answer: '答',
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'not-running')
    assert.match(refused.error.message, /completed/u)
  } finally {
    await kit.dispose()
  }
})

test('concurrent waiters: answering the second never blocks or settles the first', async () => {
  const kit = await createRouteHarness()
  try {
    const first = kit.ask({ question: '第一个问题', childSessionId: 'sess-child-a' })
    const second = kit.ask({ question: '第二个问题', childSessionId: 'sess-child-b' })
    await waitFor(() => kit.woken.length === 2, 'both questions to reach the parent')

    const secondId = kit.woken[1].requestId
    const firstId = kit.woken[0].requestId
    assert.notEqual(firstId, secondId)
    assert.equal(kit.coordinator.size(), 2)

    const secondReply = await kit.reply({
      runId: ASK.runId,
      requestId: secondId,
      sessionId: ASK.parentSessionId,
      answer: '第二个答案',
    })
    assert.equal(secondReply.ok, true)
    assert.equal((await second).answer, '第二个答案')

    // The first waiter is still pending: two questions never share a promise.
    let firstSettled = false
    void first.then(() => { firstSettled = true })
    await tick(40)
    assert.equal(firstSettled, false)
    assert.equal(kit.journal.getQuestion(firstId).status, 'pending')
    assert.equal(kit.coordinator.size(), 1)

    const firstReply = await kit.reply({
      runId: ASK.runId,
      requestId: firstId,
      sessionId: ASK.parentSessionId,
      answer: '第一个答案',
    })
    assert.equal(firstReply.ok, true)
    assert.equal((await first).answer, '第一个答案')
    assert.equal(kit.coordinator.size(), 0)
  } finally {
    await kit.dispose()
  }
})

test('an aborted waiter settles locally, cancels its journal row, and does not dangle', async () => {
  const kit = await createRouteHarness()
  try {
    const controller = new AbortController()
    const pending = kit.ask({ question: '会被放弃的问题', signal: controller.signal })
    await waitFor(() => kit.woken.length === 1, 'the question to reach the parent')
    const requestId = kit.woken[0].requestId

    controller.abort('the tool call was cancelled')
    const outcome = await pending
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error.code, 'aborted')
    assert.equal(kit.journal.getQuestion(requestId).status, 'cancelled')
    assert.equal(kit.journal.getQuestion(requestId).reason, 'aborted')
    assert.equal(kit.coordinator.size(), 0)

    // The cancelled question cannot be answered afterwards.
    const late = await kit.reply({
      runId: ASK.runId,
      requestId,
      sessionId: ASK.parentSessionId,
      answer: '太晚了',
    })
    assert.equal(late.ok, false)
    assert.equal(late.error.code, 'WORKFLOW_QUESTION_NOT_PENDING')
  } finally {
    await kit.dispose()
  }
})

test('coordinator.close settles every waiter and cancels its row (no dangling promise)', async () => {
  const kit = await createRouteHarness()
  try {
    const pending = kit.ask({ question: '关闭时仍在等待' })
    await waitFor(() => kit.woken.length === 1, 'the question to reach the parent')
    const requestId = kit.woken[0].requestId

    await kit.coordinator.close()
    const outcome = await pending
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error.code, 'coordinator_closed')
    assert.equal(kit.coordinator.size(), 0)
    assert.equal(kit.journal.getQuestion(requestId).status, 'cancelled')
    assert.equal(kit.journal.getQuestion(requestId).reason, 'run_ended')

    // A closed coordinator refuses new questions instead of parking them.
    const late = await kit.coordinator.ask({ ...ASK, question: '关闭之后' })
    assert.equal(late.ok, false)
    assert.equal(late.error.code, 'coordinator_closed')
  } finally {
    await kit.dispose()
  }
})

test('reconcileInterruptedRuns converges a leftover pending question to cancelled', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'zcode-question-reconcile-'))
  const journal = openJournal({ file: join(directory, 'runs.db') })
  try {
    journal.createRun({
      id: 'run-crashed',
      parentSessionId: ASK.parentSessionId,
      cwd: directory,
      name: 'crashed',
      scriptText: 'return 1',
      scriptHash: 'h',
      plan: {},
      args: {},
    })
    journal.markRunning('run-crashed')
    journal.createQuestion({
      requestId: 'qst-leftover',
      runId: 'run-crashed',
      parentSessionId: ASK.parentSessionId,
      actorSiteId: 'actor#1',
      actorOrdinal: 0,
      childSessionId: 'sess-child',
      question: '崩溃前的问题',
    })
    assert.equal(journal.getQuestion('qst-leftover').status, 'pending')

    const report = journal.reconcileInterruptedRuns()
    assert.equal(report.runs, 1)
    assert.equal(journal.getRun('run-crashed').status, 'failed')
    assert.equal(journal.getQuestion('qst-leftover').status, 'cancelled')
    assert.equal(report.questions, 1, 'the cancellation is reported, not silent')

    // Idempotent: a second pass has nothing left to move.
    const again = journal.reconcileInterruptedRuns()
    assert.equal(again.runs, 0)
    assert.equal(again.questions, 0)
  } finally {
    journal.close()
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * The public service an external plugin (dsh-mcp-bridge) holds. This drives a
 * real `apply()` run through a fake child: the child asks an actor, the actor's
 * REAL `ask_parent_session` suspends on the REAL coordinator, and
 * `zcodeWorkflow.replyQuestion` resumes it.
 */
function createApplyHarness({ parentSessionId = 'sess-parent' } = {}) {
  const listeners = new Map()
  const tools = new Map()
  const services = new Map()
  const disposers = []
  const routes = new Map()
  const messages = []
  const spawns = []
  const turns = []
  const askResults = []
  let agentSeq = 0

  const emit = (event, ...args) => {
    for (const handler of listeners.get(event) ?? []) handler(...args)
  }

  function createChannel() {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const received = []
    const waiters = []
    let exited = false
    let terminateCount = 0
    let resolveDone
    const done = new Promise((resolve) => { resolveDone = resolve })
    const settleExit = (outcome) => {
      if (exited) return
      exited = true
      resolveDone(outcome)
    }
    stdin.on('end', () => settleExit({ exitCode: 0, signal: null }))
    stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim() === '') continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        received.push(message)
        for (const waiter of [...waiters]) waiter.check()
      }
    })
    stdout.on('error', () => {})
    return {
      stdin,
      stdout,
      done,
      get terminateCount() { return terminateCount },
      terminate() {
        terminateCount += 1
        settleExit({ exitCode: null, signal: 'SIGTERM' })
      },
      send(message) { stdout.write(`${JSON.stringify(message)}\n`) },
      messages(kind) { return received.filter((message) => message.kind === kind) },
      waitFor(kind, predicate = () => true) {
        return new Promise((resolve) => {
          const waiter = {
            check() {
              const found = received.find((message) => message.kind === kind && predicate(message))
              if (found === undefined) return
              const index = waiters.indexOf(waiter)
              if (index !== -1) waiters.splice(index, 1)
              resolve(found)
            },
          }
          waiters.push(waiter)
          waiter.check()
        })
      },
    }
  }

  const parentAgent = {
    id: parentSessionId,
    status: 'idle',
    model: { current: () => undefined },
    options: {},
    session: { requestHeader: () => undefined },
    followup(message) { messages.push(message) },
    steer(message) { messages.push(message) },
  }

  /** One fake subagent whose single turn runs the real ask_parent_session tool. */
  const createAgent = async (options) => {
    agentSeq += 1
    const childTools = []
    const agent = {
      id: options.sessionId,
      status: 'idle',
      model: { current: () => undefined, select() {} },
      session: { requestHeader: () => undefined },
      followup(message) { turns.push({ sessionId: options.sessionId, message }) },
      async whenIdle() {
        const tool = childTools.find((entry) => entry.name === 'ask_parent_session')
        if (tool !== undefined) {
          agent.askResult = await tool.execute(
            { question: '集成问题：继续吗？', context: '第一阶段已完成' },
            {},
          )
          askResults.push(agent.askResult)
        }
        // The real runtime reads the assistant text after the turn ends.
        emit('session/event', { id: options.sessionId }, {
          type: 'assistant/message',
          data: { message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
        })
      },
    }
    const agentCtx = {
      systemPrompt: { section: () => () => {} },
      tools: { register(definition) { childTools.push(definition); return () => {} } },
      get: (name) => (name === 'workingDirectory' ? { set: async () => {} } : undefined),
    }
    await options.setup?.(agentCtx, agent)
    agent.childTools = childTools
    return { agent, dispose: async () => { agent.status = 'disposed' } }
  }

  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter((entry) => entry !== handler))
      }
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    inject(deps, callback) {
      if (Array.isArray(deps) && deps.includes('connection')) callback(ctx)
      return () => {}
    },
    provide(name, value) {
      services.set(name, value)
      return () => services.delete(name)
    },
    agents: {
      get(sessionId) { return sessionId === parentSessionId ? parentAgent : undefined },
      create: createAgent,
      resume: createAgent,
    },
    subagents: { sendMessage: async () => { throw new Error('followup is the live path') } },
    sessions: { flush: async () => {} },
    workspaceRegistry: {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
    },
    subprocess: {
      spawn(options) {
        const channel = createChannel()
        spawns.push({ options, channel })
        return channel
      },
    },
    workingDirectory: { get: () => null, ensure: async () => harnessDirectory },
    connection: {
      fetch: { register(route) { routes.set(route.path, route); return () => {} } },
    },
    get(name) { return ctx[name] },
  }

  let harnessDirectory
  return {
    ctx,
    tools,
    services,
    messages,
    spawns,
    askResults,
    parentAgent,
    get directory() { return harnessDirectory },
    setDirectory(value) { harnessDirectory = value },
    emit,
    async dispose() {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* teardown */ }
      }
      for (const { channel } of spawns) {
        channel.stdin.destroy()
        channel.stdout.destroy()
      }
    },
    agents: () => agentSeq,
  }
}

test('zcodeWorkflow.replyQuestion answers a real apply() run end-to-end', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'zcode-question-apply-'))
  const kit = createApplyHarness()
  kit.setDirectory(directory)
  try {
    apply(kit.ctx, {
      journalFile: join(directory, 'runs.db'),
      snapshotDir: join(directory, 'artifacts'),
      confirmExecution: 'never',
      typeCheck: false,
      autoArchiveSubagents: false,
    })

    const service = kit.services.get('zcodeWorkflow')
    assert.ok(service !== undefined, 'apply must expose the zcodeWorkflow service')
    assert.equal(typeof service.replyQuestion, 'function')

    const tool = kit.tools.get('run_zcode_workflow')
    let executionError
    const execution = tool.execute(
      { name: 'question-e2e', script: 'return 1', wait: true },
      { agent: kit.parentAgent },
    ).catch((error) => {
      executionError = error
      return { error }
    })

    // The fake child names its actor and asks it: the run-service creates a real
    // actor through the fake Host, and that actor's real tool asks the parent.
    await waitFor(() => kit.spawns.length === 1, 'the child to spawn')
    const channel = kit.spawns[0].channel
    const start = await channel.waitFor('start')
    const runId = start.run.id
    channel.send({ kind: 'event', type: 'actor', siteId: 'actor#1', name: 'analyst' })
    channel.send({
      kind: 'request',
      id: 'r-ask',
      type: 'ask',
      siteId: 'ask#1',
      actorSiteId: 'actor#1',
      instructions: 'ask the parent whether to continue',
    })

    // The subagent's question reaches the parent session exactly once.
    await waitFor(() => kit.messages.length === 1, 'the question wakeup')
    const text = kit.messages[0].content[0].text
    assert.match(text, /A workflow subagent is waiting for an answer/u)
    assert.ok(text.includes(runId))
    assert.match(text, /question id: qst_[0-9a-f-]+/u)
    const requestId = text.match(/question id: (qst_\S+)/u)[1]

    const answered = await service.replyQuestion({
      runId,
      requestId,
      sessionId: kit.parentAgent.id,
      answer: '继续',
    })
    assert.equal(answered.status, 'answered')
    assert.equal(answered.question.answer, '继续')

    // The response goes back to the child, which then reports completion.
    const response = await channel.waitFor('response', (message) => message.id === 'r-ask')
    assert.equal(response.ok, true)
    assert.equal(response.value, 'done', 'the actor turn value is the tool result')
    channel.send({ kind: 'complete', ok: true, value: 'finished' })

    const result = await execution
    assert.equal(executionError, undefined, `the run must not fail: ${executionError?.message}`)
    assert.equal(result.status, 'completed')
    assert.equal(result.value, 'finished')

    const mirror = openJournal({ file: join(directory, 'runs.db') })
    try {
      const row = mirror.getQuestion(requestId)
      assert.equal(row.status, 'answered')
      assert.equal(row.answer, '继续')
      // The public service attributes an external caller's answer to the
      // model-facing default; only the UI/tool paths pass `answeredBy: 'user'`.
      assert.equal(row.answeredBy, 'parent-model')
      assert.ok(mirror.listEvents(runId).some((event) => event.type === 'question-answered'))
      assert.ok(mirror.listEvents(runId).some((event) => event.type === 'parent-wakeup-delivered'))
    } finally {
      mirror.close()
    }

    // The REAL ask_parent_session tool handed the parent's answer to the actor.
    assert.equal(kit.askResults.length, 1)
    assert.equal(kit.askResults[0].ok, true)
    assert.equal(kit.askResults[0].requestId, requestId)
    assert.equal(kit.askResults[0].answer, '继续')
    assert.equal(kit.askResults[0].answeredBy, 'parent-model')
  } finally {
    await kit.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

/** Walk a JSON Schema and reject the shapes a Host registry refuses. */
function assertPortableSchema(schema, path) {
  if (schema === null || typeof schema !== 'object') return
  if (Array.isArray(schema)) {
    schema.forEach((entry, index) => assertPortableSchema(entry, `${path}[${index}]`))
    return
  }
  const unions = ['anyOf', 'oneOf', 'allOf'].filter((key) => schema[key] !== undefined)
  if (unions.length > 0) {
    assert.equal(
      schema.additionalProperties,
      undefined,
      `${path}: a ${unions[0]} union cannot also pin additionalProperties`,
    )
    for (const key of unions) assert.ok(Array.isArray(schema[key]), `${path}.${key} must be an array`)
  }
  if (schema.properties !== undefined) {
    assert.equal(schema.type, 'object', `${path}: a schema with properties must be an object root`)
    assert.equal(Array.isArray(schema.properties), false, `${path}.properties must be a map`)
    const required = schema.required ?? []
    assert.ok(Array.isArray(required), `${path}.required must be an array`)
    for (const key of required) {
      assert.ok(Object.hasOwn(schema.properties, key), `${path}: required \`${key}\` is not declared`)
    }
    for (const [key, child] of Object.entries(schema.properties)) {
      assertPortableSchema(child, `${path}.${key}`)
    }
  }
  if (schema.items !== undefined) assertPortableSchema(schema.items, `${path}.items`)
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties === 'object') {
    assertPortableSchema(schema.additionalProperties, `${path}.additionalProperties`)
  }
}

test('all five top-level tools declare a portable object-rooted schema', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'zcode-question-schemas-'))
  const disposers = []
  const tools = new Map()
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
    on() { return () => {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    inject() {},
    provide() {},
    workingDirectory: { get: () => directory, ensure: async () => directory },
    get(name) { return ctx[name] },
  }
  try {
    apply(ctx, {
      journalFile: join(directory, 'runs.db'),
      snapshotDir: join(directory, 'artifacts'),
      confirmExecution: 'never',
      typeCheck: false,
    })

    assert.deepEqual([...tools.keys()].sort(), [
      'cancel_zcode_workflow',
      'list_zcode_workflows',
      'reply_zcode_workflow',
      'resume_zcode_workflow',
      'run_zcode_workflow',
    ])

    for (const [name, definition] of tools) {
      assert.equal(typeof definition.description, 'string')
      assert.ok(definition.description.length > 0, `${name} needs a description`)
      const parameters = definition.parameters
      assert.equal(parameters.type, 'object', `${name}: the root must be an object`)
      assert.equal(typeof parameters.properties, 'object')
      assert.equal(Array.isArray(parameters.properties), false)
      assertPortableSchema(parameters, `${name}.parameters`)
      // The output schema the Host validates returned values against.
      assert.equal(definition.output?.schema?.type, 'object')
      assert.equal(typeof definition.output.render, 'function')
    }

    assert.deepEqual(tools.get('reply_zcode_workflow').parameters.required, ['run_id', 'request_id', 'answer'])
    assert.deepEqual(tools.get('resume_zcode_workflow').parameters.required, ['run_id'])
    assert.deepEqual(tools.get('cancel_zcode_workflow').parameters.required, ['run_id'])
    assert.equal(tools.get('run_zcode_workflow').parameters.required, undefined)
    assert.equal(tools.get('list_zcode_workflows').parameters.required, undefined)
  } finally {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* teardown */ }
    }
    await rm(directory, { recursive: true, force: true })
  }
})
