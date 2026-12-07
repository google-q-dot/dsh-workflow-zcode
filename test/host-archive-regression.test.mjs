/**
 * Regression: settling a workflow must archive its own actor Sessions, not
 * merely release their live AgentHandles. No real Host, model, files, or network
 * are used: the real run service, actor pool and Host adapter are exercised.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createAgentRuntime } from '../src/engine/host-adapter.mjs'
import { createActorPool } from '../src/engine/actor-pool.mjs'
import { openJournal, RUN_STATUS } from '../src/engine/journal.mjs'
import { executeRun } from '../src/engine/run-service.mjs'

/**
 * Minimal Host doubles: `handle.dispose()` and `workspaceRegistry.archiveSession`
 * are deliberately separate operations with different failure modes.
 */
function hostFixture({
  parentHeader = { id: 'sess-parent' },
  parentOptions = {},
  createDispose = async () => {},
  archiveSession,
  resumeDispose = createDispose,
  autoArchiveSubagents,
  registryAvailable = true,
} = {}) {
  const listeners = new Map()
  const sessions = new Map()
  const archives = []
  const unarchives = []
  const calls = []
  const parentId = parentHeader.id
  const registry = {
    async archiveSession(id) {
      const session = sessions.get(id)
      calls.push({ kind: 'archive', id })
      assert.ok(session, `cannot archive unknown session ${id}`)
      assert.notEqual(session.agent.status, 'running', 'only an idle child may be archived')
      assert.equal(session.disposed, true, 'the live handle must be released before archival')
      if (archiveSession !== undefined) await archiveSession(id, sessions)
      archives.push(id)
      session.archived = true
    },
    async unarchiveSession(id) {
      calls.push({ kind: 'unarchive', id })
      if (unarchives.rejectUnarchive?.(id) === true) throw new Error(`unarchive failed for ${id}`)
      const session = sessions.get(id)
      if (session === undefined) throw new Error(`cannot unarchive unknown session ${id}`)
      if (session.archived) unarchives.push(id)
      session.archived = false
    },
  }
  unarchives.rejectUnarchive = () => false
  const ctx = {
    workspaceRegistry: registryAvailable ? registry : undefined,
    get(name) { return name === 'workspaceRegistry' && registryAvailable ? registry : undefined },
    on(event, handler) { listeners.set(event, handler); return () => listeners.delete(event) },
  }
  const makeAgent = (id, session) => {
    const agent = {
      id,
      status: 'idle',
      options: {},
      followup() { session.turns += 1 },
      async whenIdle() {
        agent.status = 'running'
        listeners.get('session/event')?.({ id }, {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'ok' }] } },
        })
        agent.status = 'idle'
      },
    }
    session.agent = agent
    return agent
  }
  const agents = {
    async create(options) {
      const id = options.sessionId
      calls.push({ kind: 'create', id, meta: options.meta, agentOptions: options.agentOptions })
      const session = { archived: false, disposed: false, turns: 0 }
      const agent = makeAgent(id, session)
      session.agent = agent
      sessions.set(id, session)
      await options.setup?.({
        tools: { register() {} },
        systemPrompt: { section() {} },
        get() { return undefined },
      }, agent)
      return { agent, name: undefined, async dispose() { session.disposed = true; await createDispose(id) } }
    },
    async resume(options) {
      const id = options.resumeSessionId
      calls.push({ kind: 'resume', id, meta: options.meta, agentOptions: options.agentOptions })
      const session = sessions.get(id) ?? { archived: false, disposed: false, turns: 0 }
      if (session.archived === true) throw new Error(`cannot resume archived session ${id}`)
      const agent = makeAgent(id, session)
      session.agent = agent
      sessions.set(id, session)
      await options.setup?.({
        tools: { register() {} },
        systemPrompt: { section() {} },
        get() { return undefined },
      }, agent)
      return { agent, name: undefined, async dispose() { session.disposed = true; await resumeDispose(id) } }
    },
  }
  const runtime = createAgentRuntime({
    ctx,
    agents,
    subagents: {},
    parentAgent: {
      id: parentId,
      options: parentOptions,
      session: { header: parentHeader, requestHeader: () => undefined },
    },
    cwd: '/workspace',
    ...(autoArchiveSubagents === undefined ? {} : { autoArchiveSubagents }),
  })
  return { runtime, sessions, archives, unarchives, calls, parentHeader, agents, ctx }
}

/** Run one ask through the adapter directly, bypassing the pool where useful. */
async function askOnce(runtime, sessionId = 'sess-actor-direct', persona) {
  const handle = await runtime.createActor({ sessionId, name: '甲', persona })
  await runtime.sendTurn(handle, { text: '# Task\nwork' })
  return handle
}

/** Protocol peer sends two asks to one persistent actor, then a second actor. */
function workflowChild() {
  let receive
  let index = 0
  const actorSites = ['actor#1', 'actor#1', 'actor#2']
  const advance = () => {
    if (index === actorSites.length) {
      receive({ kind: 'complete', ok: true, value: 'done' })
      return
    }
    const ordinal = index++
    receive({
      kind: 'request', type: 'ask', id: `request-${ordinal}`,
      siteId: `ask#${ordinal + 1}`, actorSiteId: actorSites[ordinal], instructions: 'work',
    })
  }
  return {
    onMessage(handler) { receive = handler },
    waitForExit() { return new Promise(() => {}) },
    send(message) {
      if (message.kind === 'start') return advance()
      if (message.kind === 'response') {
        if (message.ok !== true) {
          receive({ kind: 'complete', ok: false, error: message.error })
          return
        }
        assert.equal(message.value, 'ok')
        advance()
      }
    },
    terminate() {},
  }
}

test('create stamps the native delegation depth from the parent session header', async () => {
  // The persisted session header is the monotone floor for recursion depth: a
  // runtime option may deepen it but never lower it (native delegationDepthOf).
  const host = hostFixture({
    parentHeader: { id: 'sess-parent', delegationDepth: 3 },
    parentOptions: { subagentDepth: 1 },
  })
  try {
    await host.runtime.createActor({ sessionId: 'sess-depth', name: '甲' })
    const create = host.calls.find((call) => call.kind === 'create')
    // The depth floor lives on the SESSION header, not on the per-turn request
    // header: requestHeader() carries the model config and no delegation depth.
    assert.equal(create.meta.delegationDepth, 4,
      'meta.delegationDepth must be max(session.header.delegationDepth, options.subagentDepth) + 1')
    // Native delegationDepthOf then reads max(header, runtime options), so the
    // persisted header is what keeps a resumed/monotone depth honest.
    assert.ok(create.agentOptions === undefined || create.agentOptions.subagentDepth === undefined
      || create.agentOptions.subagentDepth <= 4)
  } finally {
    host.runtime.close()
  }
})

test('autoArchiveSubagents:false releases the handle without archiving', async () => {
  const host = hostFixture({ autoArchiveSubagents: false })
  try {
    const handle = await host.runtime.createActor({ sessionId: 'sess-no-archive', name: '甲' })
    await host.runtime.dispose(handle)
    const session = host.sessions.get('sess-no-archive')
    assert.equal(session.disposed, true, 'the AgentHandle is still released')
    assert.equal(session.archived, false, 'the archive switch forbids workspace archival')
    assert.deepEqual(host.archives, [])
  } finally {
    host.runtime.close()
  }
})

test('dispose failure leaves the session unarchived and never throws', async () => {
  const host = hostFixture({ createDispose: async () => { throw new Error('agent busy') } })
  try {
    const handle = await host.runtime.createActor({ sessionId: 'sess-dispose-fail', name: '甲' })
    await host.runtime.dispose(handle)
    assert.deepEqual(host.archives, [], 'an unreleased Agent must never be archived')
  } finally {
    host.runtime.close()
  }
})

test('archive rejects Unknown and Active without breaking the run', async () => {
  const unknown = hostFixture({
    archiveSession: async (id) => { throw new Error(`cannot archive unknown session '${id}'`) },
  })
  const active = hostFixture({
    archiveSession: async (id) => { throw new Error(`cannot archive session '${id}': the session is active (turn)`) },
  })
  try {
    for (const host of [unknown, active]) {
      const handle = await host.runtime.createActor({ sessionId: 'sess-refused', name: '甲' })
      await host.runtime.dispose(handle)
      assert.deepEqual(host.archives, [])
      assert.equal(host.sessions.get('sess-refused').disposed, true)
    }
  } finally {
    unknown.runtime.close()
    active.runtime.close()
  }
})

test('dispose awaits the AgentHandle release before archiving', async () => {
  const order = []
  let release
  const host = hostFixture({
    createDispose: async () => new Promise((resolve) => { release = resolve }),
    archiveSession: async () => { order.push('archive') },
  })
  try {
    const handle = await host.runtime.createActor({ sessionId: 'sess-ordered', name: '甲' })
    const disposal = host.runtime.dispose(handle)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(order, [], 'archival must wait for the handle teardown')
    release()
    await disposal
    assert.deepEqual(order, ['archive'])
  } finally {
    host.runtime.close()
  }
})

test('a missing workspaceRegistry never fails a run', async () => {
  const host = hostFixture({ registryAvailable: false })
  try {
    const handle = await host.runtime.createActor({ sessionId: 'sess-no-registry', name: '甲' })
    await host.runtime.dispose(handle)
    assert.equal(host.sessions.get('sess-no-registry').disposed, true)
    assert.deepEqual(host.archives, [])
  } finally {
    host.runtime.close()
  }
})

test('resume unarchives the recorded session before agents.resume', async () => {
  const host = hostFixture()
  try {
    host.sessions.set('sess-recorded', {
      archived: true, disposed: false, turns: 0,
      agent: { id: 'sess-recorded', status: 'idle' },
    })
    const handle = await host.runtime.resumeActor({ sessionId: 'sess-recorded', cwd: '/workspace', name: '甲' })
    assert.deepEqual(
      host.calls.filter((call) => call.kind === 'unarchive' || call.kind === 'resume').map((call) => call.kind),
      ['unarchive', 'resume'],
      'an archived Session must be unarchived before the Host may resume it',
    )
    assert.equal(host.sessions.get('sess-recorded').archived, false)
    await host.runtime.dispose(handle)
    // The resumed actor is released exactly like a fresh one, so its session
    // returns to the archive instead of being left visible after the run.
    assert.deepEqual(host.archives, ['sess-recorded'])
    assert.equal(host.sessions.get('sess-recorded').archived, true)
  } finally {
    host.runtime.close()
  }
})

test('a failed unarchive never starts a resume', async () => {
  const host = hostFixture()
  host.unarchives.rejectUnarchive = (id) => id === 'sess-archived'
  try {
    host.sessions.set('sess-archived', {
      archived: true, disposed: false, turns: 0,
      agent: { id: 'sess-archived', status: 'idle' },
    })
    await assert.rejects(
      () => host.runtime.resumeActor({ sessionId: 'sess-archived', cwd: '/workspace', name: '甲' }),
      /unarchive failed/,
    )
    assert.equal(host.calls.some((call) => call.kind === 'resume'), false)
  } finally {
    host.runtime.close()
  }
})

test('rehydration must not replace a session whose unarchive failed', async () => {
  const host = hostFixture()
  host.unarchives.rejectUnarchive = (id) => id === 'sess-archived'
  try {
    host.sessions.set('sess-archived', {
      archived: true, disposed: false, turns: 0,
      agent: { id: 'sess-archived', status: 'idle' },
    })
    const pool = createActorPool({
      runId: 'run-unarchive',
      cwd: '/workspace',
      runtime: host.runtime,
      resumeSessions: new Map([['actor#1@1', 'sess-archived']]),
      allowRehydrate: true,
    })
    await assert.rejects(
      () => pool.ask({ siteId: 'actor#1', ordinal: 1, name: '甲', instructions: 'work' }),
      /unarchive failed/,
    )
    assert.equal(
      host.calls.some((call) => call.kind === 'create'),
      false,
      'an unarchive failure is not proof the session is gone: rehydrating would lose its history',
    )
  } finally {
    host.runtime.close()
  }
})

test('completed workflow archives each actor session after its final ask', async () => {
  const host = hostFixture()
  const journal = openJournal()
  const runId = 'run-archive-regression'
  journal.createRun({
    id: runId, parentSessionId: 'sess-parent', cwd: '/workspace', name: 'archive',
    scriptText: 'fixture', scriptHash: 'fixture', capsMaxConcurrency: 1,
  })
  const actors = createActorPool({ runId, cwd: '/workspace', runtime: host.runtime })
  try {
    const result = await executeRun({
      journal, runId, script: '', args: {}, cwd: '/workspace', child: workflowChild(),
      actors, world: {}, artifacts: { snapshot: () => ({ artifacts: [], reports: [] }) },
    })
    assert.equal(result.status, RUN_STATUS.completed)
    assert.equal(result.value, 'done')
    assert.equal(result.agentsStarted, 2)
    const ids = [...host.sessions.keys()]
    assert.equal(ids.length, 2)
    assert.deepEqual([...host.sessions.values()].map((session) => session.turns), [2, 1],
      'repeated asks keep their actor session through the run')
    assert.ok([...host.sessions.values()].every((session) => session.disposed),
      'the live handles are released before executeRun resolves')
    assert.deepEqual(journal.listActors(runId).map((row) => row.sessionId).sort(), ids.slice().sort(),
      'the journal retains actor session IDs for inspection/resume')
    assert.deepEqual(host.archives.slice().sort(), ids.slice().sort(),
      'each completed workflow actor session must be archived exactly once')
    assert.ok([...host.sessions.values()].every((session) => session.archived),
      'disposing an AgentHandle alone must not stand in for archiving its Session')
  } finally {
    host.runtime.close()
    journal.close()
  }
})
