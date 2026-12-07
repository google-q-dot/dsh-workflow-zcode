/**
 * The 0.3 background contract, driven through the real registered tool:
 * a default run returns a receipt while the child keeps running, a caller abort
 * does not cancel it, session-activity protects it, session-stop ends it
 * without a settlement wakeup, and an archived parent is never woken.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.mjs'
import { openJournal } from '../src/engine/journal.mjs'

const SCRIPT = 'return 1'

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * A Host stub with the smallest surface the plugin reads. The child protocol
 * is one `complete` frame after `start`, delayed so a background receipt can be
 * observed before settlement.
 */
async function harness({
  mode = 'complete',
  delayMs = 25,
  archived = [],
  parentAgent: providedParent,
  answerQuestions = false,
  typeCheck = false,
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'zcode-background-'))
  const tools = new Map()
  const listeners = new Map()
  const routes = new Map()
  const sent = []
  const spawns = []
  let terminated = 0

  const parentSession = { id: 'sess-parent', header: {} }
  const parentAgent = providedParent ?? {
    id: 'sess-parent',
    status: 'idle',
    options: {},
    session: parentSession,
    followup(message) { sent.push(message) },
    steer(message) { sent.push(message) },
  }

  const agents = {
    get(id) { return id === parentAgent.id ? parentAgent : undefined },
    async create() { throw new Error('no subagent expected in this contract test') },
    async resume() { throw new Error('no subagent expected in this contract test') },
  }

  const makeChild = (spec) => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    let resolveDone
    let rejectDone
    const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
    let exited = false
    const finish = () => {
      if (exited) return
      exited = true
      resolveDone({ exitCode: 0, signal: null })
    }
    stdin.on('error', () => rejectDone(new Error('EPIPE')))
    stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line === '') continue
        const message = JSON.parse(line)
        if (message.kind !== 'start') continue
        if (mode === 'complete') {
          setTimeout(() => {
            stdout.write(`${JSON.stringify({ kind: 'complete', ok: true, value: 'done' })}\n`)
            finish()
          }, delayMs)
        } else if (mode === 'fail') {
          setTimeout(() => {
            stdout.write(`${JSON.stringify({ kind: 'complete', ok: false, error: { message: 'planned failure' } })}\n`)
            finish()
          }, delayMs)
        }
        // `idle`: never answers; tests cancel this child.
      }
    })
    return {
      stdin,
      stdout,
      done,
      terminate() {
        terminated += 1
        finish()
      },
    }
  }

  const connectionCtx = {
    get(name) { return name === 'connection' ? this.connection : ctx.get(name) },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
  }

  const registry = { archivedSessionIds: archived }
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
    on(event, handler) {
      const handlers = listeners.get(event) ?? new Set()
      handlers.add(handler)
      listeners.set(event, handlers)
      return () => handlers.delete(handler)
    },
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    inject(deps, callback) {
      if (Array.isArray(deps) && deps.includes('connection')) callback(connectionCtx)
      if (typeof deps === 'function') deps(connectionCtx)
      return () => {}
    },
    get(name) {
      if (name === 'agents') return agents
      if (name === 'sessions') return { get: (id) => (id === parentSession.id ? parentSession : undefined), flush: async () => true }
      if (name === 'workingDirectory') return { get: () => directory, ensure: async () => directory }
      if (name === 'subagents') return { sendMessage: async () => 'm' }
      if (name === 'sandbox') return { confine: async (argv) => ({ argv }) }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: directory }) }
      if (name === 'subprocess') return {
        spawn(spec) {
          const child = makeChild(spec)
          spawns.push(child)
          return child
        },
      }
      if (name === 'workspaceRegistry') return registry
      if (name === 'connection') return connectionCtx.connection
      if (name === 'questionCoordinator') return undefined
      return undefined
    },
    logger: { warn() {} },
  }

  apply(ctx, { journalFile: join(directory, 'runs.db'), confirmExecution: 'never', typeCheck })

  const fire = async (event, request) => {
    const handlers = [...(listeners.get(event) ?? [])]
    let index = 0
    const next = async () => {
      const handler = handlers[index]
      index += 1
      return handler === undefined ? [] : handler(request, next)
    }
    return next()
  }

  const journal = openJournal({ file: join(directory, 'runs.db') })
  return {
    apply,
    ctx,
    tools,
    routes,
    sent,
    spawns,
    registry,
    parentAgent,
    fire,
    journal,
    terminated: () => terminated,
    async cleanup() {
      // Stop an idle child this test deliberately left running; otherwise its
      // 60s first-message watchdog keeps the test process alive.
      try {
        await kit.fire('workspace/session-stop', { sessionId: 'sess-parent' })
      } catch {
        // a partially built harness may have no listener
      }
      for (const child of spawns) {
        try { child.terminate() } catch { /* already gone */ }
        try { child.stdin.destroy() } catch { /* already gone */ }
        try { child.stdout.destroy() } catch { /* already gone */ }
      }
      await delay(20)
      try { journal.close() } catch { /* already closed */ }
      await rm(directory, { recursive: true, force: true })
    },
  }
}

test('default run returns background receipt and survives the caller abort', async () => {
  const kit = await harness({ delayMs: 30 })
  try {
    const controller = new AbortController()
    const receipt = await kit.tools.get('run_zcode_workflow').execute(
      { name: 'bg', script: SCRIPT },
      { agent: kit.parentAgent, signal: controller.signal },
    )
    assert.equal(receipt.background, true)
    assert.equal(receipt.status, 'running')
    assert.match(receipt.runId, /^dwfrun-/)
    assert.match(kit.tools.get('run_zcode_workflow').output.render([], receipt)[0].text, /background/i)

    // The tool step ended; its cancellation must not own the accepted run.
    controller.abort('the parent turn stopped')
    await delay(80)
    assert.equal(kit.journal.getRun(receipt.runId).status, 'completed')
    assert.equal(kit.terminated(), 0, 'the background child was not terminated by the caller abort')
    assert.equal(kit.sent.length, 1, 'settlement wakes the parent exactly once')
    assert.equal(kit.sent[0].source.kind, 'zcode-workflow')
    assert.equal(kit.sent[0].source.form, 'notice')
    assert.match(kit.sent[0].content[0].text, /completed/)
  } finally {
    await kit.cleanup()
  }
})

test('wait:true blocks, and aborting the caller cancels the attempt', async () => {
  const kit = await harness({ mode: 'idle' })
  try {
    const controller = new AbortController()
    const pending = kit.tools.get('run_zcode_workflow').execute(
      { name: 'sync', script: SCRIPT, wait: true },
      { agent: kit.parentAgent, signal: controller.signal },
    )
    await delay(20)
    controller.abort('user stopped the turn')
    const result = await pending
    assert.equal(result.status, 'cancelled')
    assert.equal(kit.terminated(), 1)
    assert.equal(kit.sent.length, 0, 'a foreground wait has no settlement notice')
  } finally {
    await kit.cleanup()
  }
})

test('session-activity reports only a live background attempt', async () => {
  const kit = await harness({ mode: 'idle' })
  try {
    const receipt = await kit.tools.get('run_zcode_workflow').execute(
      { name: 'activity', script: SCRIPT },
      { agent: kit.parentAgent },
    )
    const active = await kit.fire('workspace/session-activity', { sessionId: 'sess-parent' })
    assert.equal(active[0].kind, 'zcode-workflow')
    assert.deepEqual(active[0].items.map((item) => item.id), [receipt.runId])

    await kit.fire('workspace/session-stop', { sessionId: 'sess-parent' })
    await delay(40)
    assert.equal(kit.journal.getRun(receipt.runId).status, 'cancelled')
    const after = await kit.fire('workspace/session-activity', { sessionId: 'sess-parent' })
    assert.deepEqual(after, [])
    assert.equal(kit.sent.length, 0, 'stopping the owning session must not bounce a wakeup')
  } finally {
    await kit.cleanup()
  }
})

test('an archived parent is never woken and the skip is journaled', async () => {
  const kit = await harness({ archived: ['sess-parent'], delayMs: 20 })
  try {
    const receipt = await kit.tools.get('run_zcode_workflow').execute(
      { name: 'archived', script: SCRIPT },
      { agent: kit.parentAgent },
    )
    await delay(80)
    assert.equal(kit.journal.getRun(receipt.runId).status, 'completed')
    assert.equal(kit.sent.length, 0)
    const events = kit.journal.listEvents(receipt.runId)
    assert.ok(events.some((event) => event.type === 'parent-wakeup-skipped'), 'the refusal is recorded')
  } finally {
    await kit.cleanup()
  }
})

test('a failed child still settles a background attempt and wakes once', async () => {
  const kit = await harness({ mode: 'fail', delayMs: 20 })
  try {
    const receipt = await kit.tools.get('run_zcode_workflow').execute(
      { name: 'fail-bg', script: SCRIPT },
      { agent: kit.parentAgent },
    )
    await delay(80)
    assert.equal(kit.journal.getRun(receipt.runId).status, 'failed')
    assert.equal(kit.sent.length, 1)
    assert.match(kit.sent[0].content[0].text, /failed/)
    assert.match(kit.sent[0].content[0].text, /planned failure/)
  } finally {
    await kit.cleanup()
  }
})

test('explicit cancellation wakes the parent with the cancelled outcome once', async () => {
  const kit = await harness({ mode: 'idle' })
  try {
    const receipt = await kit.tools.get('run_zcode_workflow').execute(
      { name: 'cancel-bg', script: SCRIPT },
      { agent: kit.parentAgent },
    )
    const cancelled = await kit.tools.get('cancel_zcode_workflow').execute(
      { run_id: receipt.runId },
      { agent: kit.parentAgent },
    )
    assert.equal(cancelled.cancelled, true)
    await delay(60)
    assert.equal(kit.journal.getRun(receipt.runId).status, 'cancelled')
    assert.equal(kit.sent.length, 1)
    assert.match(kit.sent[0].content[0].text, /cancelled/)
    assert.equal(kit.spawns.length, 1)
  } finally {
    await kit.cleanup()
  }
})

test('an already-aborted caller starts no run at all', async () => {
  const kit = await harness()
  try {
    const controller = new AbortController()
    controller.abort('stopped before the tool ran')
    const result = await kit.tools.get('run_zcode_workflow').execute(
      { name: 'aborted-first', script: SCRIPT },
      { agent: kit.parentAgent, signal: controller.signal },
    )
    assert.equal(result.executed, false)
    assert.equal(result.error.code, 'cancelled')
    assert.equal(kit.journal.listRuns({ parentSessionId: 'sess-parent' }).length, 0)
    assert.equal(kit.spawns.length, 0)
  } finally {
    await kit.cleanup()
  }
})

test('resume defaults to background and reports the resumed attempt', async () => {
  const kit = await harness({ mode: 'fail', delayMs: 10, typeCheck: true })
  try {
    const first = await kit.tools.get('run_zcode_workflow').execute(
      { name: 'resume-bg', script: SCRIPT },
      { agent: kit.parentAgent },
    )
    await delay(60)
    assert.equal(kit.journal.getRun(first.runId).status, 'failed')

    const resumed = await kit.tools.get('resume_zcode_workflow').execute(
      { run_id: first.runId },
      { agent: kit.parentAgent },
    )
    assert.equal(resumed.resumed, true)
    assert.equal(resumed.background, true)
    assert.equal(resumed.status, 'running')
    await delay(60)
    assert.equal(kit.journal.getRun(first.runId).status, 'failed')
    assert.equal(kit.sent.length >= 2, true, 'a resumed attempt notifies again')
  } finally {
    await kit.cleanup()
  }
})

test('the /reply route rejects a foreign session and a missing question', async () => {
  const kit = await harness({ mode: 'idle' })
  try {
    const receipt = await kit.tools.get('run_zcode_workflow').execute(
      { name: 'reply-route', script: SCRIPT },
      { agent: kit.parentAgent },
    )
    const route = kit.routes.get('/api/dsh-workflow-zcode/reply')
    assert.ok(route !== undefined, 'the reply route is registered')
    const call = async (body) => {
      const response = await route.fetch(new Request('http://local/reply', {
        method: 'POST',
        body: JSON.stringify(body),
      }))
      return JSON.parse(await response.text())
    }
    const foreign = await call({ runId: receipt.runId, requestId: 'qst-none', sessionId: 'other', answer: 'x' })
    assert.equal(foreign.ok, false)
    assert.equal(foreign.error.code, 'forbidden')
    const missing = await call({ runId: receipt.runId, requestId: 'qst-none', sessionId: 'sess-parent', answer: 'x' })
    assert.equal(missing.ok, false)
  } finally {
    await kit.cleanup()
  }
})
