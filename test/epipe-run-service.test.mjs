/**
 * Exercise executeRun with the same injected-child seam as engine-run-service.
 * Each case runs in an isolated Node process: node:test itself treats an
 * unhandledRejection as a test failure, so the process-level listener below
 * records the exact rejection without contaminating other tests.
 */
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createActorPool } from '../src/engine/actor-pool.mjs'
import { createArtifactPublisher } from '../src/engine/artifacts.mjs'
import { openJournal, RUN_STATUS } from '../src/engine/journal.mjs'
import { executeRun } from '../src/engine/run-service.mjs'
import { createWorld } from '../src/engine/world.mjs'

const file = fileURLToPath(import.meta.url)
const tick = () => new Promise((resolve) => setImmediate(resolve))
const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })

/** Deferred waitForExit and protocol delivery match the existing fake child. */
function createFakeChild({ throwOnWait = false, rejectOnTerminate = false, completeOnCancel = false, exitBeforeStart = false } = {}) {
  let handler
  let resolveExit
  let rejectExit
  const exited = new Promise((resolve, reject) => {
    resolveExit = resolve
    rejectExit = reject
  })
  const messages = []
  let terminationCount = 0
  if (exitBeforeStart) resolveExit(2)
  return {
    messages,
    get terminationCount() { return terminationCount },
    send(message) {
      messages.push(message.kind)
      if (message.kind === 'cancel' && completeOnCancel) {
        handler?.({ kind: 'complete', ok: true, value: 'cancel raced with completion' })
      }
      if (rejectOnTerminate && message.kind === 'cancel') throw epipe()
    },
    onMessage(fn) { handler = fn },
    waitForExit() {
      if (throwOnWait) throw epipe()
      return exited
    },
    terminate() {
      terminationCount += 1
      if (rejectOnTerminate) {
        rejectExit(epipe())
        throw epipe()
      }
      resolveExit(1)
    },
    complete(message) { handler?.({ kind: 'complete', ...message }) },
    request(message) { handler?.({ kind: 'request', ...message }) },
    rejectExit() { rejectExit(epipe()) },
    exit(code) { resolveExit(code) },
  }
}

async function runScenario(scenario) {
  const unhandledRejections = []
  const observeUnhandled = (error) => {
    unhandledRejections.push({ message: error?.message ?? String(error), code: error?.code })
  }
  process.on('unhandledRejection', observeUnhandled)
  const journal = openJournal()
  const runId = 'epipe-run'
  const cwd = process.cwd()
  journal.createRun({
    id: runId, parentSessionId: 'epipe-parent', cwd, name: scenario,
    scriptText: '', scriptHash: 'hash', capsMaxConcurrency: 1,
  })
  const actors = createActorPool({ runId, cwd, runtime: { async dispose() {} } })
  const artifacts = createArtifactPublisher({ runId, cwd, journal })
  const world = createWorld({ cwd, exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }) })
  const controller = new AbortController()
  if (scenario === 'already-aborted' || scenario === 'already-exited-aborted') controller.abort()
  const child = createFakeChild({
    throwOnWait: scenario === 'sync-throw',
    rejectOnTerminate: scenario === 'abort' || scenario === 'already-aborted' || scenario === 'reentrant-abort',
    completeOnCancel: scenario === 'reentrant-abort',
    exitBeforeStart: scenario === 'already-exited-aborted',
  })

  const oldSetTimeout = globalThis.setTimeout
  if (scenario === 'watchdog') {
    // Trigger the actual watchdog deterministically, not after a 60-second wait.
    globalThis.setTimeout = (callback, delay, ...args) => oldSetTimeout(callback, delay === 60_000 ? 0 : delay, ...args)
  }
  try {
    const runPromise = executeRun({
      runId, journal, cwd, child, actors, artifacts, world,
      script: 'ignored', args: {}, signal: controller.signal,
    })
    // Attach a handler immediately, even for a synchronous waitForExit throw.
    const settled = runPromise.then(
      (outcome) => ({ outcome }),
      (error) => ({ thrown: { message: error?.message, code: error?.code } }),
    )

    if (scenario === 'before-complete') {
      child.rejectExit()
      await tick() // let exit rejection settle before a later completion message
      child.complete({ ok: true, value: 'too late' })
    } else if (scenario === 'after-complete') {
      child.complete({ ok: true, value: 'ok' })
      await settled
      child.rejectExit()
    } else if (scenario === 'after-failed-complete') {
      child.complete({ ok: false, error: { name: 'WorkflowError', message: 'script failed', code: 'script_error' } })
      await settled
      child.rejectExit()
    } else if (scenario === 'abort') {
      controller.abort()
      child.complete({ ok: true, value: 'too late' })
    } else if (scenario === 'reentrant-abort') {
      // terminate() re-enters the message handler synchronously with a complete.
      controller.abort()
    } else if (scenario === 'failed-request') {
      // An ask whose actor runtime throws is answered through reply() and must
      // not become an unhandled rejection of `void handleRequest(message)`.
      child.request({ id: 'r1', type: 'ask', siteId: 'ask#1', actorSiteId: 'actor#1', instructions: 'x' })
      const deadline = Date.now() + 500
      while (!child.messages.includes('response') && Date.now() < deadline) await tick()
      assert.ok(child.messages.includes('response'), 'the failed ask must be answered, not left pending')
      child.complete({ ok: true, value: 'done' })
    } else if (scenario === 'normal-exit') {
      child.exit(3)
    }

    const result = await settled
    // unhandledRejection is emitted at a process turn boundary, not at reject().
    await tick()
    await tick()
    const row = journal.getRun(runId)
    process.stdout.write(JSON.stringify({
      ...result,
      unhandledRejections,
      journalStatus: row?.status,
      journalFailure: row?.failure,
      messages: child.messages,
      terminationCount: child.terminationCount,
    }))
  } finally {
    globalThis.setTimeout = oldSetTimeout
    journal.close()
    process.removeListener('unhandledRejection', observeUnhandled)
  }
}

if (process.argv[2] === '--child-scenario') {
  await runScenario(process.argv[3])
} else {
  const scenarios = [
    ['before-complete', RUN_STATUS.failed, false, 'child_exited'],
    ['after-complete', RUN_STATUS.completed, true],
    ['after-failed-complete', RUN_STATUS.failed, true, 'script_error'],
    ['abort', RUN_STATUS.cancelled, false, 'cancelled'],
    ['already-aborted', RUN_STATUS.cancelled, false, 'cancelled'],
    ['already-exited-aborted', RUN_STATUS.cancelled, false, 'cancelled'],
    ['reentrant-abort', RUN_STATUS.cancelled, false, 'cancelled'],
    ['failed-request', RUN_STATUS.completed, true],
    ['sync-throw', RUN_STATUS.failed, false, 'child_exited'],
    ['normal-exit', RUN_STATUS.failed, false, 'child_exited'],
    ['watchdog', RUN_STATUS.failed, false, 'child_silent'],
  ]

  for (const [scenario, expectedStatus, reportedComplete, errorCode] of scenarios) {
    test(`executeRun handles ${scenario} exit without an unhandled rejection`, () => {
      const result = spawnSync(process.execPath, [file, '--child-scenario', scenario], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 3000,
      })
      assert.equal(result.error, undefined, `scenario process must exit: ${result.error?.message ?? ''}; stdout: ${result.stdout}; stderr: ${result.stderr}`)
      assert.equal(result.status, 0, `scenario failed: ${result.stderr}`)
      const observed = JSON.parse(result.stdout)
      assert.deepEqual(observed.unhandledRejections, [], 'no process-level unhandledRejection')
      assert.equal(observed.thrown, undefined, 'executeRun must settle instead of throwing')
      assert.equal(observed.outcome.status, expectedStatus)
      assert.equal(observed.outcome.childReportedComplete, reportedComplete)
      assert.equal(observed.journalStatus, expectedStatus)
      if (errorCode !== undefined) {
        assert.equal(observed.outcome.error.code, errorCode)
        assert.equal(observed.journalFailure.code, errorCode)
      }
      if (scenario === 'before-complete' || scenario === 'sync-throw') {
        assert.match(observed.outcome.error.message, /write EPIPE/)
      }
      if (scenario === 'after-complete') assert.equal(observed.outcome.value, 'ok')
      if (scenario === 'failed-request') assert.equal(observed.outcome.value, 'done')
      if (scenario === 'abort' || scenario === 'already-aborted' || scenario === 'already-exited-aborted' || scenario === 'reentrant-abort') {
        assert.equal(observed.terminationCount, 1)
        assert.equal(observed.messages.filter((kind) => kind === 'cancel').length, 1)
      }
      if (scenario === 'already-aborted' || scenario === 'already-exited-aborted' || scenario === 'sync-throw') {
        assert.ok(!observed.messages.includes('start'), 'an already-ended run must not start the child')
      }
    })
  }
}
