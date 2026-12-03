import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { encode, decode } from '../src/engine/protocol.mjs'

// Exercise the real child entry, not a replacement: a pending script promise
// does not keep Node alive, but the entry's keepAlive interval does. Closing
// stdin with no inflight host calls must therefore clear that interval.
test('child closes naturally when the parent ends stdin while script is idle', { timeout: 4000 }, async () => {
  const entry = fileURLToPath(new URL('../src/engine/child-entry.mjs', import.meta.url))
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout })
  let timer
  let ended = false
  try {
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => { ended = true; resolve({ code, signal }) })
    })
    const started = new Promise((resolve, reject) => {
      lines.on('line', (line) => {
        const message = decode(line)
        if (message?.kind === 'event' && message?.type === 'log' && message.message === 'ready') resolve()
      })
      child.once('error', reject)
      child.once('exit', () => reject(new Error('child exited before reporting ready')))
    })
    child.stdin.write(encode({ kind: 'start', code: "__zcodeLog('ready'); await new Promise(() => {})", args: {} }))
    await started
    child.stdin.end()
    const result = await Promise.race([
      exit,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('child did not exit after stdin ended')), 700) }),
    ])
    assert.deepEqual(result, { code: 0, signal: null })
  } finally {
    clearTimeout(timer)
    lines.close()
    if (!ended) child.kill()
  }
})

test('child reports an encode failure instead of crashing on it', { timeout: 4000 }, async () => {
  const entry = fileURLToPath(new URL('../src/engine/child-entry.mjs', import.meta.url))
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout })
  const messages = []
  let ended = false
  try {
    const exited = new Promise((resolve, reject) => {
      lines.on('line', (line) => {
        const message = decode(line)
        if (message !== undefined) messages.push(message)
      })
      child.once('error', reject)
      child.once('exit', (code, signal) => { ended = true; resolve({ code, signal }) })
    })
    child.stdin.write(encode({
      kind: 'start',
      args: {},
      code: 'const value = {}; value.self = value; return value',
    }))
    const result = await exited
    assert.deepEqual(result, { code: 1, signal: null })
    const complete = messages.find((message) => message.kind === 'complete')
    assert.equal(complete?.ok, false)
    assert.match(complete?.error?.message ?? '', /circular|Circular/i)
  } finally {
    lines.close()
    if (!ended) child.kill()
  }
})
