import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.mjs'

// Drive the actual registered workflow tool through run-service and the
// createChildProcess Host adapter. A mock Host supplies raw protocol streams
// and the same independent `done` promise as the Windows subprocess provider.
async function harness({ mode = 'complete', cwd = process.cwd() } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'zcode-epipe-exec-'))
  // The adapter's grace timer is unref'd by contract; keep the test process
  // alive while a pending shutdown is the only outstanding work.
  const keepAlive = setTimeout(() => {}, 5000)
  const tools = new Map()
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  let rejectDone
  let resolveDone
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
  let terminateCount = 0
  let endCount = 0
  let markSpawned
  const spawned = new Promise((resolve) => { markSpawned = resolve })
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  stdin.on('end', () => {
    endCount += 1
    if (mode === 'complete' || mode === 'script-failure') {
      queueMicrotask(() => resolveDone({ exitCode: mode === 'complete' ? 0 : 1, signal: null }))
    }
  })
  stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (!line) continue
      const message = JSON.parse(line)
      if (message.kind !== 'start') continue
      if (mode === 'complete' || mode === 'complete-stuck' || mode === 'script-failure') {
        queueMicrotask(() => stdout.write(`${JSON.stringify(mode === 'complete' || mode === 'complete-stuck'
          ? { kind: 'complete', ok: true, value: 'done' }
          : { kind: 'complete', ok: false, error: { name: 'Error', message: 'script failed' } })}\n`))
      }
    }
  })
  const handle = {
    stdin,
    stdout,
    done,
    terminate() {
      terminateCount += 1
      // Simulate WindowsJobOwner's callback rejecting `done` after an IPC
      // terminate races with the runner going away.
      queueMicrotask(() => rejectDone(epipe))
    },
  }
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool) } },
    on() { return () => {} },
    effect() {},
    inject() {},
    subprocess: { spawn() {
      markSpawned()
      return handle
    } },
    workingDirectory: { get: () => cwd },
    get(name) { return this[name] },
  }
  apply(ctx, { journalFile: join(directory, 'runs.db'), confirmExecution: 'never', typeCheck: false })
  return {
    // wait:true keeps the tool call synchronous: these checks assert the settled
    // envelope and the child's teardown, which 0.3 would otherwise background.
    execute: (signal) => tools.get('run_zcode_workflow').execute(
      { name: 'epipe', script: 'return 1', wait: true },
      { agent: { id: 'sess-epipe' }, signal },
    ),
    spawned,
    counts: () => ({ terminateCount, endCount }),
    destroy: async () => {
      clearTimeout(keepAlive)
      stdin.destroy()
      stdout.destroy()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

test('registered tool lets a completed child exit without signalling Windows runner', async () => {
  const kit = await harness()
  try {
    const result = await kit.execute()
    assert.equal(result.status, 'completed')
    assert.equal(result.value, 'done')
    assert.equal(kit.counts().endCount, 1)
    assert.equal(kit.counts().terminateCount, 0)
  } finally {
    await kit.destroy()
  }
})

test('a complete result stays completed even when force-close EPIPEs the exit observer', async () => {
  const kit = await harness({ mode: 'complete-stuck' })
  try {
    const result = await kit.execute()
    assert.equal(result.status, 'completed')
    assert.equal(result.value, 'done')
    assert.equal(kit.counts().endCount, 1)
    assert.equal(kit.counts().terminateCount, 1, 'the stuck child is stopped after the 500ms grace')
  } finally {
    await kit.destroy()
  }
})

test('registered tool also closes naturally after a child reports script failure', async () => {
  const kit = await harness({ mode: 'script-failure' })
  try {
    const result = await kit.execute()
    assert.equal(result.status, 'failed')
    assert.equal(result.error.message, 'script failed')
    assert.equal(kit.counts().endCount, 1)
    assert.equal(kit.counts().terminateCount, 0)
  } finally {
    await kit.destroy()
  }
})

test('a post-spawn setup exception still terminates the owned child', async () => {
  const kit = await harness({ mode: 'idle', cwd: 'not-an-absolute-directory' })
  try {
    await assert.rejects(kit.execute(), /world: cwd must be an absolute directory/)
    assert.equal(kit.counts().terminateCount, 1)
    assert.equal(kit.counts().endCount, 0)
  } finally {
    await kit.destroy()
  }
})

test('tool cancellation with an EPIPE exit rejection is a normal cancelled result', async () => {
  const kit = await harness({ mode: 'idle' })
  try {
    const controller = new AbortController()
    const pending = kit.execute(controller.signal)
    await kit.spawned
    controller.abort('user stopped it')
    const result = await pending
    assert.equal(result.status, 'cancelled')
    assert.equal(result.error.code, 'cancelled')
    assert.equal(kit.counts().terminateCount, 1)
  } finally {
    await kit.destroy()
  }
})
