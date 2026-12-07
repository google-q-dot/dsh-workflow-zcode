/**
 * 0.3 background-run lifecycle contract.
 *
 * Everything here drives the REAL registered `run_zcode_workflow` tool through
 * the real engine (`apply` → `executeCompiledRun` → `run-service` →
 * `createChildProcess`) over a fake subprocess whose stdin/stdout are
 * PassThrough streams. Only the Host seam is fake: the NDJSON protocol, the
 * journal, the scheduler, settlement and the parent-wakeup pipeline are the
 * production ones.
 *
 * The two behaviours that regressed most often are pinned first:
 *
 * 1. A default (`wait: false`) call returns a run id immediately and the run is
 *    NOT bound to the caller's tool-step signal: aborting that signal after the
 *    handoff must leave the child alive and settle the run normally.
 * 2. The parent is woken exactly once on settlement, through
 *    `source.kind === 'zcode-workflow'` / `form: 'notice'`, and never when the
 *    parent itself is going away (session-stop, archived).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.mjs'
import { openJournal } from '../src/engine/journal.mjs'

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, label, timeoutMs = 4_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** One fake child process: raw NDJSON pipes plus an observable exit. */
function createChannel() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const received = []
  const waiters = []
  let endCount = 0
  let terminateCount = 0
  let exited = false
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })

  const settleExit = (outcome) => {
    if (exited) return
    exited = true
    resolveDone(outcome)
  }

  stdin.on('end', () => {
    endCount += 1
    settleExit({ exitCode: 0, signal: null })
  })
  stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim() === '') continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      received.push(message)
      for (const waiter of [...waiters]) waiter.check()
    }
  })
  stdout.on('error', () => {})

  const channel = {
    stdin,
    stdout,
    done,
    received,
    get endCount() { return endCount },
    get terminateCount() { return terminateCount },
    terminate() {
      terminateCount += 1
      settleExit({ exitCode: null, signal: 'SIGTERM' })
    },
    send(message) {
      stdout.write(`${JSON.stringify(message)}\n`)
    },
    messages(kind) {
      return received.filter((message) => message.kind === kind)
    },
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
  return channel
}

async function createHarness({ parentSessionId = 'sess-parent', registry } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'zcode-background-'))
  const file = join(directory, 'runs.db')
  const listeners = new Map()
  const tools = new Map()
  const services = new Map()
  const routes = new Map()
  const disposers = []
  const messages = []
  const spawns = []
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)

  const parentAgent = {
    id: parentSessionId,
    status: 'idle',
    model: { current: () => undefined },
    options: {},
    session: { requestHeader: () => undefined },
    followup(message) { messages.push(message) },
    steer(message) { messages.push(message) },
  }

  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        listeners.set(event, current.filter((entry) => entry !== handler))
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
    provide(serviceName, value) {
      services.set(serviceName, value)
      return () => services.delete(serviceName)
    },
    agents: {
      get(sessionId) {
        return sessionId === parentSessionId ? parentAgent : undefined
      },
    },
    subagents: {
      sendMessage: async () => { throw new Error('subagents.sendMessage is not used by this fake child') },
    },
    sessions: { flush: async () => {} },
    subprocess: {
      spawn(options) {
        const channel = createChannel()
        spawns.push({ options, channel })
        return channel
      },
    },
    workingDirectory: {
      get: () => directory,
      ensure: async () => directory,
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
    ...(registry === undefined ? {} : { workspaceRegistry: registry }),
    get(name) {
      if (name === 'workspaceRegistry') return ctx.workspaceRegistry
      return ctx[name]
    },
  }

  apply(ctx, {
    journalFile: file,
    snapshotDir: join(directory, 'artifacts'),
    confirmExecution: 'never',
    typeCheck: false,
  })

  const kit = {
    directory,
    file,
    listeners,
    tools,
    routes,
    services,
    messages,
    spawns,
    parentSessionId,
    parentAgent,
    unhandled,
    runTool: tools.get('run_zcode_workflow'),
    child(index = spawns.length - 1) {
      const entry = spawns[index]
      if (entry === undefined) throw new Error(`no child spawned at index ${index}`)
      return entry.channel
    },
    async waitForSpawn(count = 1) {
      await waitFor(() => spawns.length >= count, `child #${count} to spawn`)
      return spawns[count - 1].channel
    },
    emit(event, ...args) {
      for (const handler of listeners.get(event) ?? []) return handler(...args)
      return undefined
    },
    /** A second connection to the same SQLite file: read what was committed. */
    mirror() {
      return openJournal({ file })
    },
    async dispose() {
      process.off('unhandledRejection', onUnhandled)
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* teardown is best effort */ }
      }
      for (const { channel } of spawns) {
        channel.stdin.destroy()
        channel.stdout.destroy()
      }
      await rm(directory, { recursive: true, force: true })
    },
  }
  return kit
}

test('background run: wait:false returns a run id, survives the caller abort, and wakes the parent once', async () => {
  const kit = await createHarness()
  try {
    const controller = new AbortController()
    const envelope = await kit.runTool.execute(
      { name: 'nightly-report', script: 'return 1' },
      { agent: kit.parentAgent, signal: controller.signal },
    )

    // A) the handoff envelope: immediate, explicit, and JSON-safe.
    assert.equal(envelope.background, true)
    assert.equal(envelope.status, 'running')
    assert.match(envelope.runId, /^dwfrun-/u)
    assert.equal(envelope.workflow, 'nightly-report')
    assert.ok(Array.isArray(envelope.phases))
    assert.ok(Array.isArray(envelope.actors))
    assert.match(envelope.message, /background/u)

    const child = await kit.waitForSpawn(1)
    const start = await child.waitFor('start')
    assert.equal(start.run.id, envelope.runId, 'the child runs the id the caller was given')

    // B) the tool step is over: aborting its signal must NOT cancel accepted work.
    controller.abort('the tool step settled')
    await tick(40)
    assert.equal(child.terminateCount, 0, 'a background run is not bound to the caller signal')
    assert.equal(child.messages('cancel').length, 0)

    // C) the detached child keeps working and publishes a deliverable.
    child.send({
      kind: 'request',
      id: 'req-artifact',
      type: 'publish-artifact',
      artifactId: 'summary',
      op: 'markdown',
      args: ['# Nightly report\n\nAll jobs passed.', { title: 'Nightly report', primary: true }],
    })
    const published = await child.waitFor('response', (message) => message.id === 'req-artifact')
    assert.equal(published.ok, true)

    child.send({ kind: 'complete', ok: true, value: { summary: 'green' } })

    // D) settlement: journal first, parent woken exactly once.
    await waitFor(() => kit.messages.length === 1, 'the settlement notice')
    const notice = kit.messages[0]
    assert.equal(notice.role, 'user')
    assert.equal(notice.source.kind, 'zcode-workflow')
    assert.equal(notice.source.form, 'notice')
    assert.ok(notice.source.summary.length <= 120, 'a notice summary must fit the Host bound')
    const text = notice.content[0].text
    assert.ok(text.includes(envelope.runId), 'the notice names the run')
    assert.match(text, /settled: completed/u)
    assert.match(text, /summary/u, 'the deliverable artifact is listed')
    assert.match(text, /Nightly report/u)

    await tick(60)
    assert.equal(kit.messages.length, 1, 'exactly one settlement notice per attempt')

    const mirror = kit.mirror()
    try {
      assert.equal(mirror.getRun(envelope.runId).status, 'completed')
      const artifacts = mirror.listArtifacts(envelope.runId)
      assert.equal(artifacts.length, 1)
      assert.equal(artifacts[0].artifactId, 'summary')
      assert.equal(artifacts[0].primary, true)
      const events = mirror.listEvents(envelope.runId)
      assert.ok(events.some((event) => event.type === 'parent-wakeup-delivered'))
      assert.equal(events.filter((event) => event.type === 'parent-wakeup-delivered').length, 1)
    } finally {
      mirror.close()
    }

    assert.deepEqual(kit.unhandled, [], 'a background run must not leak an unhandled rejection')
  } finally {
    await kit.dispose()
  }
})

test('foreground run: wait:true settles normally, then honours cancellation by stopping the child', async () => {
  const kit = await createHarness()
  try {
    // Completing in the caller's turn returns the real outcome.
    const completed = kit.runTool.execute(
      { name: 'inline', script: 'return 1', wait: true },
      { agent: kit.parentAgent },
    )
    const firstChild = await kit.waitForSpawn(1)
    await firstChild.waitFor('start')
    firstChild.send({ kind: 'complete', ok: true, value: 42 })
    const result = await completed
    assert.equal(result.status, 'completed')
    assert.equal(result.value, 42)
    assert.equal(firstChild.endCount, 1, 'a child that reported complete is closed, not killed')
    assert.equal(firstChild.terminateCount, 0)
    assert.equal(kit.messages.length, 0, 'a foreground run is not supervised')

    // Cancelling the caller's step cancels the run and stops the child.
    const controller = new AbortController()
    const pending = kit.runTool.execute(
      { name: 'inline', script: 'return 1', wait: true },
      { agent: kit.parentAgent, signal: controller.signal },
    )
    const secondChild = await kit.waitForSpawn(2)
    const start = await secondChild.waitFor('start')
    controller.abort('the user stopped the tool call')
    const cancelled = await pending
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.error.code, 'cancelled')
    assert.equal(secondChild.terminateCount, 1, 'the child is terminated')
    const cancel = secondChild.messages('cancel')
    assert.equal(cancel.length, 1, 'the child is told why it is stopping')

    const mirror = kit.mirror()
    try {
      assert.equal(mirror.getRun(start.run.id).status, 'cancelled')
    } finally {
      mirror.close()
    }
    assert.equal(kit.messages.length, 0, 'a foreground cancellation wakes nobody')
    await tick(30)
    assert.deepEqual(kit.unhandled, [])
  } finally {
    await kit.dispose()
  }
})

test('session activity: only a live background run is reported; the next() chain is preserved', async () => {
  const kit = await createHarness()
  try {
    const envelope = await kit.runTool.execute(
      { name: 'activity-probe', script: 'return 1' },
      { agent: kit.parentAgent },
    )
    const child = await kit.waitForSpawn(1)
    await child.waitFor('start')

    const activity = kit.listeners.get('workspace/session-activity')?.[0]
    assert.equal(typeof activity, 'function', 'the plugin must register an activity provider')

    const rest = [{ kind: 'turn', items: [{ id: 'turn-1' }] }]
    const entries = await activity({ sessionId: kit.parentSessionId }, async () => rest)
    assert.equal(entries[0].kind, 'zcode-workflow')
    assert.deepEqual(entries[0].items.map((item) => item.id), [envelope.runId])
    assert.equal(entries[1], rest[0], 'the downstream families are preserved, not replaced')

    // Another session has no background work: the chain is returned untouched.
    const untouched = await activity({ session: { id: 'sess-other' } }, async () => rest)
    assert.equal(untouched, rest)

    child.send({ kind: 'complete', ok: true, value: null })
    await waitFor(() => kit.messages.length === 1, 'the settlement notice')

    const after = await activity({ sessionId: kit.parentSessionId }, async () => rest)
    assert.equal(after, rest, 'a settled run is no longer activity')
  } finally {
    await kit.dispose()
  }
})

test('session stop: the run is cancelled and the closing parent gets no settlement followup', async () => {
  const kit = await createHarness()
  try {
    const envelope = await kit.runTool.execute(
      { name: 'stopped-mid-flight', script: 'return 1' },
      { agent: kit.parentAgent },
    )
    const child = await kit.waitForSpawn(1)
    const start = await child.waitFor('start')
    assert.equal(start.run.id, envelope.runId)

    kit.emit('workspace/session-stop', { sessionId: kit.parentSessionId })

    const mirror = kit.mirror()
    try {
      await waitFor(() => mirror.getRun(envelope.runId).status === 'cancelled', 'the cancelled journal row')
      const events = mirror.listEvents(envelope.runId)
      const skipped = events.filter((event) => event.type === 'parent-wakeup-skipped')
      assert.equal(skipped.length, 1, 'the suppression is recorded, not silent')
      assert.equal(skipped[0].payload.reason, 'parent-stopped')
    } finally {
      mirror.close()
    }

    await tick(60)
    assert.equal(kit.messages.length, 0, 'a stopped parent session must not be woken')
    assert.equal(child.terminateCount, 1)
    await tick(20)
    assert.deepEqual(kit.unhandled, [])
  } finally {
    await kit.dispose()
  }
})

test('archived parent: completion records parent-wakeup-skipped and never unarchives', async () => {
  let unarchiveCalls = 0
  const registry = {
    archivedSessionIds: ['sess-parent'],
    archiveSession: async () => {},
    unarchiveSession: async () => { unarchiveCalls += 1 },
  }
  const kit = await createHarness({ registry })
  try {
    const envelope = await kit.runTool.execute(
      { name: 'archived-parent', script: 'return 1' },
      { agent: kit.parentAgent },
    )
    const child = await kit.waitForSpawn(1)
    await child.waitFor('start')
    child.send({ kind: 'complete', ok: true, value: 'ok' })

    const mirror = kit.mirror()
    try {
      await waitFor(() => mirror.getRun(envelope.runId).status === 'completed', 'the completed journal row')
      const events = mirror.listEvents(envelope.runId)
      const skipped = events.filter((event) => event.type === 'parent-wakeup-skipped')
      assert.equal(skipped.length, 1)
      assert.equal(skipped[0].payload.reason, 'parent-archived')
    } finally {
      mirror.close()
    }

    await tick(60)
    assert.equal(kit.messages.length, 0, 'an archived session is never woken')
    assert.deepEqual(registry.archivedSessionIds, ['sess-parent'], 'the archive set is untouched')
    assert.equal(unarchiveCalls, 0, 'notification never resurrects a Session')
  } finally {
    await kit.dispose()
  }
})
