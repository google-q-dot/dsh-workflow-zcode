import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'

import { createChildProcess } from '../src/engine/host-adapter.mjs'

const ADAPTER_URL = new URL('../src/engine/host-adapter.mjs', import.meta.url).href

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

class FakeInput extends EventEmitter {
  constructor() {
    super()
    this.writable = true
    this.endCount = 0
    this.writeCount = 0
  }

  write() { this.writeCount += 1; return true }
  end() { this.endCount += 1; this.writableEnded = true }
}

function fixture(overrides = {}) {
  const completion = deferred()
  const stdin = new FakeInput()
  let terminations = 0
  const handle = {
    stdin,
    stdout: new EventEmitter(),
    done: completion.promise,
    terminate() { terminations += 1 },
    ...overrides,
  }
  const child = createChildProcess({ subprocess: { spawn: () => handle }, cwd: '/work/project' })
  return { child, completion, handle, stdin, terminations: () => terminations }
}

// The adapter's timeout is deliberately unref'd, so a pending test alone is
// not guaranteed to keep Node alive. Keep it alive until the assertion settles.
async function withKeepAlive(operation) {
  const guard = setTimeout(() => {}, 2000)
  try { return await operation() } finally { clearTimeout(guard) }
}

const turn = () => new Promise((resolve) => setImmediate(resolve))

// Lifecycle probes run in an isolated Node process: node:test keeps its own
// process alive, which would hide whether a pending timer is ref'd.
function runIsolated(source, { strictRejections = true } = {}) {
  const flags = strictRejections ? ['--unhandled-rejections=strict'] : []
  const result = spawnSync(process.execPath, [...flags, '--input-type=module', '-e', source], {
    encoding: 'utf8',
    timeout: 3000,
  })
  assert.equal(result.error, undefined, `isolated process did not exit: ${result.error?.message ?? ''}`)
  assert.equal(result.status, 0, `isolated process failed: ${result.stderr}`)
  return result
}

test('terminate is idempotent both before and after exit', async () => {
  const live = fixture()
  live.child.terminate()
  live.child.terminate()
  assert.equal(live.terminations(), 1)
  live.completion.resolve({ exitCode: 0 })
  await live.child.waitForExit()
  live.child.terminate()
  assert.equal(live.terminations(), 1)

  const exited = fixture()
  exited.completion.resolve({ exitCode: 0 })
  await exited.child.waitForExit()
  exited.child.terminate()
  assert.equal(exited.terminations(), 0, 'a completed child must not be signalled')
})

test('terminate stays idempotent after a synchronous provider failure', () => {
  let calls = 0
  const { child } = fixture({ terminate() { calls += 1; throw new Error('already gone') } })
  assert.doesNotThrow(() => { child.terminate(); child.terminate() })
  assert.equal(calls, 1)
})

test('close ends writable stdin and waits for exit, without signalling', async () => {
  const { child, stdin, completion, terminations } = fixture()
  let settled = false
  const closing = child.close({ graceMs: 500 }).then(() => { settled = true })
  assert.equal(stdin.endCount, 1)
  await turn()
  assert.equal(settled, false, 'closing must wait for child exit')
  assert.equal(terminations(), 0)
  completion.resolve({ exitCode: 0 })
  await closing
  assert.equal(terminations(), 0)
  assert.equal(child.send({ kind: 'response' }), false)
})

test('close uses an unrefd 500ms timer and clears it after exit', async () => {
  const { child, completion } = fixture()
  const realSetTimeout = globalThis.setTimeout
  let timer
  let delay
  let closing
  try {
    globalThis.setTimeout = (callback, ms, ...args) => {
      delay = ms
      timer = realSetTimeout(callback, ms, ...args)
      return timer
    }
    closing = child.close()
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
  assert.equal(delay, 500)
  assert.equal(timer.hasRef(), false)
  completion.resolve({ exitCode: 0 })
  await closing
  assert.equal(timer._destroyed, true, 'successful exit must clear the timeout')
})

test('concurrent close calls end stdin once and terminate once after timeout', async () => {
  await withKeepAlive(async () => {
    const { child, stdin, terminations } = fixture()
    const first = child.close({ graceMs: 15 })
    const second = child.close({ graceMs: 15 })
    await Promise.all([first, second])
    assert.equal(stdin.endCount, 1)
    assert.equal(terminations(), 1)
    child.terminate()
    assert.equal(terminations(), 1)
  })
})

test('close skips stdin that is absent, destroyed, ended, finished, or unwritable', async () => {
  for (const state of [
    { stdin: undefined },
    { destroyed: true },
    { writableEnded: true },
    { writableFinished: true },
    { writable: false },
  ]) {
    const input = new FakeInput()
    Object.assign(input, state)
    const completion = deferred()
    const chosen = Object.hasOwn(state, 'stdin') ? undefined : input
    const { child } = fixture({ stdin: chosen, done: completion.promise })
    const closing = child.close({ graceMs: 500 })
    completion.resolve({ exitCode: 0 })
    await closing
    assert.equal(input.endCount, 0, `must not end ${JSON.stringify(state)}`)
  }
})

test('close tolerates synchronous end failure and asynchronous EPIPE', async () => {
  await withKeepAlive(async () => {
    const input = new FakeInput()
    input.end = () => {
      queueMicrotask(() => input.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' })))
      throw new Error('end failed')
    }
    const { child, terminations } = fixture({ stdin: input })
    await child.close({ graceMs: 15 })
    assert.equal(terminations(), 1)
    assert.equal(child.send({ kind: 'response' }), false)
  })
})

test('done rejection is not proof of exit and does not terminate before grace', async () => {
  await withKeepAlive(async () => {
    const { child, completion, terminations } = fixture()
    const closing = child.close({ graceMs: 40 })
    completion.reject(new Error('provider failed, process state unknown'))
    await turn()
    assert.equal(terminations(), 0, 'do not terminate immediately on provider failure')
    assert.equal(child.send({ kind: 'response' }), false, 'failed provider cannot safely accept further writes')
    await closing
    assert.equal(terminations(), 1, 'unknown process must be signalled after grace')
  })
})

test('done rejection plus independently verified exit does not terminate', async () => {
  const quiescent = deferred()
  const { child, completion, terminations } = fixture({ waitForExit: () => quiescent.promise })
  const closing = child.close({ graceMs: 500 })
  completion.reject(new Error('provider observation failed'))
  await turn()
  quiescent.resolve(true)
  await closing
  assert.equal(terminations(), 0)
})

test('an unconfirmed exit keeps waiting out the grace before terminating', async () => {
  await withKeepAlive(async () => {
    const { child, completion, terminations } = fixture({ waitForExit: async () => false })
    const closing = child.close({ graceMs: 30 })
    completion.reject(new Error('provider failed'))
    await turn()
    assert.equal(terminations(), 0, 'a false observation is not an exit')
    await closing
    assert.equal(terminations(), 1)
  })
})

test('a throwing waitForExit cannot confirm an exit or escape close', async () => {
  await withKeepAlive(async () => {
    const { child, completion, terminations } = fixture({
      waitForExit() { throw new Error('no exit channel') },
    })
    const closing = child.close({ graceMs: 30 })
    completion.reject(new Error('provider failed'))
    await closing
    assert.equal(terminations(), 1)
  })
})

test('a post-spawn wiring failure terminates the owned child before rethrowing', () => {
  let terminations = 0
  const broken = new EventEmitter()
  broken.on = () => { throw new Error('wiring failed') }
  assert.throws(
    () => createChildProcess({
      cwd: '/work/project',
      subprocess: {
        spawn: () => ({
          stdin: broken,
          stdout: new EventEmitter(),
          done: new Promise(() => {}),
          terminate() { terminations += 1 },
        }),
      },
    }),
    /wiring failed/,
  )
  assert.equal(terminations, 1)
})

test('waitForExit surfaces a provider failure instead of inventing an exit', async () => {
  const { child, completion } = fixture()
  const pending = assert.rejects(child.waitForExit(), /provider failed/)
  completion.reject(new Error('provider failed'))
  await pending
})

test('a rejected done nobody observes never becomes an unhandled rejection', () => {
  runIsolated(`
    import { EventEmitter } from 'node:events';
    import { createChildProcess } from ${JSON.stringify(ADAPTER_URL)};
    let rejectDone;
    const done = new Promise((_resolve, reject) => { rejectDone = reject });
    createChildProcess({ cwd: '/work', subprocess: { spawn: () => ({
      stdin: new EventEmitter(), stdout: new EventEmitter(), done, terminate() {},
    }) } });
    rejectDone(new Error('provider failed'));
    await new Promise((resolve) => setImmediate(resolve));
  `)
})

test('no unhandled rejection from done, collected stdout, EPIPE, or terminate thenables', () => {
  const program = `
    import { EventEmitter } from 'node:events';
    import { createChildProcess } from ${JSON.stringify(ADAPTER_URL)};
    const input = new EventEmitter();
    input.writable = true;
    input.write = () => true;
    input.end = () => queueMicrotask(() => input.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' })));
    let rejectDone;
    let killed = 0;
    const done = new Promise((_, reject) => { rejectDone = reject });
    const child = createChildProcess({ cwd: '/work', subprocess: { spawn: () => ({
      stdin: input,
      collected: { stdout: { readFrom: (offset) => ({ text: '', nextOffset: offset }) } },
      done,
      terminate() { killed++; return { then(_resolve, reject) { reject(new Error('terminate rejected')) } }; },
    }) } });
    const guard = setTimeout(() => {}, 2000);
    const closing = child.close({ graceMs: 10 });
    rejectDone(new Error('done rejected'));
    await closing;
    child.terminate();
    await new Promise((resolve) => setImmediate(resolve));
    clearTimeout(guard);
    if (killed !== 1) throw new Error('terminate should happen exactly once');
  `
  runIsolated(program)
})

test('a pending close grace timer does not keep the host process alive', () => {
  const result = runIsolated(`
    import { EventEmitter } from 'node:events';
    import { createChildProcess } from ${JSON.stringify(ADAPTER_URL)};
    const stdin = new EventEmitter();
    stdin.writable = true;
    stdin.end = () => {};
    const child = createChildProcess({ cwd: '/work', subprocess: { spawn: () => ({
      stdin, stdout: new EventEmitter(), done: new Promise(() => {}), terminate() {},
    }) } });
    void child.close({ graceMs: 5000 });
    process.stdout.write('armed');
  `, { strictRejections: false })
  assert.equal(result.stdout, 'armed')
})

test('a pending collected-output poll does not keep the host process alive', () => {
  runIsolated(`
    import { createChildProcess } from ${JSON.stringify(ADAPTER_URL)};
    createChildProcess({ cwd: '/work', subprocess: { spawn: () => ({
      collected: { stdout: { readFrom: (offset) => ({ text: '', nextOffset: offset }) } },
      done: new Promise(() => {}),
      terminate() {},
    }) } });
    process.stdout.write('armed');
  `, { strictRejections: false })
})

test('close on an already-observed exit returns without terminating', async () => {
  const { child, stdin, completion, terminations } = fixture()
  completion.resolve({ exitCode: 0 })
  await child.waitForExit()
  await child.close({ graceMs: 500 })
  assert.equal(terminations(), 0)
  assert.equal(stdin.endCount, 1, 'stdin is still closed so no further protocol writes can queue')
})
