import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { compile, loadTypeScript } from '../src/compiler.mjs'
import { createActorPool } from '../src/engine/actor-pool.mjs'

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

test('pool close waits for FIFO, blocks new asks, disposes once and preserves other concurrency', async () => {
  const gate = deferred(), entered = deferred(), events = []
  const runtime = {
    async createActor({ sessionId }) { return { sessionId } },
    async sendTurn(h, turn) {
      events.push(`start:${h.sessionId}:${turn.text}`)
      if (turn.text.endsWith('first')) { entered.resolve(); await gate.promise }
      events.push(`end:${h.sessionId}:${turn.text}`)
    },
    async readReply() { return 'ok' },
    async dispose(h) { events.push(`dispose:${h.sessionId}`) },
  }
  const pool = createActorPool({ runId: 'r', cwd: '/', runtime })
  const a = { siteId: 'a', ordinal: 1 }, b = { siteId: 'b', ordinal: 1 }
  const first = pool.ask({ ...a, instructions: 'first' })
  await entered.promise
  const second = pool.ask({ ...a, instructions: 'second' })
  const close = pool.close(a)
  assert.strictEqual(pool.close(a), close)
  await assert.rejects(pool.ask({ ...a, instructions: 'late' }), { code: 'actor_closed' })
  await pool.ask({ ...b, instructions: 'other' })
  assert.equal(events.some(x => x.startsWith('dispose:')), false)
  gate.resolve()
  await Promise.all([first, second, close])
  const aEvents = events.filter(x => x.includes('-a_1'))
  assert.deepEqual(aEvents.map(x => x.split(':')[0]), ['start', 'end', 'start', 'end', 'dispose'])
  assert.equal(pool.list().length, 2)
  await pool.dispose()
  assert.equal(events.filter(x => x.startsWith('dispose:') && x.includes('-a_1')).length, 1)
})

test('dispose drains delayed actor creation and disposes its eventual handle', async () => {
  const gate = deferred(), entered = deferred(), handles = []
  const runtime = {
    async createActor() { entered.resolve(); await gate.promise; return { id: 'late' } },
    async sendTurn() { throw new Error('turn should not start after disposal') },
    async dispose(handle) { handles.push(handle.id) },
  }
  const pool = createActorPool({ runId: 'r', cwd: '/', runtime })
  const ask = pool.ask({ siteId: 'a', ordinal: 1, instructions: 'work' })
  await entered.promise
  const disposing = pool.dispose()
  assert.strictEqual(pool.dispose(), disposing)
  await disposing
  // The handle did not exist when dispose took its snapshot; the pending
  // creation must still release it rather than leak a live child.
  assert.deepEqual(handles, [])
  gate.resolve()
  await assert.rejects(ask, /disposed/)
  assert.deepEqual(handles, ['late'])
})

test('close of replayed actor with no owned handle does not attach', async () => {
  let calls = 0
  const runtime = { async resumeActor() { calls++; throw Error('unexpected') }, async dispose() { calls++ } }
  const pool = createActorPool({ runId: 'r', cwd: '/', runtime, resumeSessions: new Map([['a@1', 'old']]) })
  await pool.close({ siteId: 'a', ordinal: 1 })
  await assert.rejects(pool.ask({ siteId: 'a', ordinal: 1, instructions: 'x' }), { code: 'actor_closed' })
  assert.equal(calls, 0)
  await pool.dispose()
})

test('real child distinguishes actor instances created at one loop site', async () => {
  const facade = await readFile(new URL('../facade.d.ts', import.meta.url), 'utf8')
  const { ts } = loadTypeScript()
  const result = compile({ facade, ts, body: `const list: Agent[] = []; for (let i = 0; i < 2; i++) list.push(agent('actor-' + i)); await list[0].close(); return await list[1].ask('work')` })
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics))
  const child = spawn(process.execPath, [new URL('../src/engine/child-entry.mjs', import.meta.url).pathname], { stdio: ['pipe', 'pipe', 'pipe'] })
  const messages = []
  const completed = new Promise((resolve, reject) => {
    child.on('error', reject)
    createInterface({ input: child.stdout }).on('line', line => {
      const msg = JSON.parse(line); messages.push(msg)
      if (msg.kind === 'request') child.stdin.write(JSON.stringify({ kind: 'response', id: msg.id, ok: true, value: msg.type === 'ask' ? 'ok' : null }) + '\n')
      if (msg.kind === 'complete') resolve(msg)
    })
    child.on('exit', code => { if (code !== 0) reject(new Error(`child exited ${code}`)) })
  })
  child.stdin.write(JSON.stringify({ kind: 'start', code: result.code, args: {}, askSchemas: {} }) + '\n')
  assert.equal((await completed).value, 'ok')
  assert.deepEqual(messages.filter(m => m.kind === 'event' && m.type === 'actor').map(m => m.siteId), ['actor#1', 'actor#2'])
  assert.deepEqual(messages.filter(m => m.kind === 'request').map(m => [m.type, m.actorSiteId]), [['actor-close', 'actor#1'], ['ask', 'actor#2']])
})

test('real compiler and sandbox issue one close request and reject a late ask', async () => {
  const facade = await readFile(new URL('../facade.d.ts', import.meta.url), 'utf8')
  const { ts } = loadTypeScript()
  const result = compile({ facade, ts, body: `const a = agent('a'); const p = a.close(); const q = a.close(); let error = ''; try { await a.ask('late') } catch (e) { error = String(e) }; await Promise.all([p, q]); return error` })
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics))
  const child = spawn(process.execPath, [new URL('../src/engine/child-entry.mjs', import.meta.url).pathname], { stdio: ['pipe', 'pipe', 'pipe'] })
  const messages = []
  const completed = new Promise((resolve, reject) => {
    child.on('error', reject)
    createInterface({ input: child.stdout }).on('line', line => {
      const msg = JSON.parse(line); messages.push(msg)
      if (msg.kind === 'request') child.stdin.write(JSON.stringify({ kind: 'response', id: msg.id, ok: true, value: null }) + '\n')
      if (msg.kind === 'complete') resolve(msg)
    })
    child.on('exit', code => { if (code !== 0) reject(new Error(`child exited ${code}`)) })
  })
  child.stdin.write(JSON.stringify({ kind: 'start', code: result.code, args: {}, askSchemas: {} }) + '\n')
  const final = await completed
  assert.equal(final.ok, true)
  assert.match(final.value, /actor is closed/)
  assert.deepEqual(messages.filter(m => m.kind === 'request').map(m => [m.type, m.actorSiteId]), [['actor-close', 'actor#1']])
})
