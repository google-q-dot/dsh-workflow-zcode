import test from 'node:test'
import assert from 'node:assert/strict'
import { readWorkflowSessionHistory } from '../src/engine/session-history.mjs'

const journal = { getRun: (id) => id === 'run' ? { parentSessionId: 'parent' } : undefined, listActors: () => [{ sessionId: 'child' }] }
const event = (type, message) => ({ type, data: type === 'user/message' ? message : { message } })
const msg = (text) => ({ content: [{ type: 'text', text }] })
const query = (overrides = {}) => ({ readSurface: async () => ({ session: { id: 'child', parentSession: 'parent', origin: 'subagent' }, events: [event('user/message', msg('hello')), event('assistant/message', msg('answer')), event('tool/result', msg('result'))], ...overrides }) })
const read = (opts = {}) => readWorkflowSessionHistory({ journal, sessionQuery: query(), runId: 'run', childSessionId: 'child', ...opts })

test('reads only scoped surface, accepts legacy missing origin', async () => {
  const result = await read({ sessionQuery: query({ session: { id: 'child', parentSession: 'parent' } }) })
  assert.deepEqual(result.items.map((x) => x.role), ['user', 'assistant', 'tool'])
})
test('rejects unrelated identities before reading', async () => {
  let called = false
  await assert.rejects(read({ childSessionId: 'other', sessionQuery: { readSurface() { called = true } } }), { code: 'not-found' })
  assert.equal(called, false)
  await assert.rejects(read({ sessionQuery: query({ session: { id: 'child', parentSession: 'other', origin: 'subagent' } }) }), { code: 'identity-mismatch' })
  await assert.rejects(read({ sessionQuery: query({ session: { id: 'child', parentSession: 'parent', origin: 'other' } }) }), { code: 'identity-mismatch' })
})
test('a supplied caller session must own the run', async () => {
  await assert.rejects(read({ sessionId: 'other' }), { code: 'not-found' })
  const value = await read({ sessionId: 'parent' })
  assert.equal(value.items.length, 3)
})
test('limits messages and individual text, excludes reasoning and system', async () => {
  const events = Array.from({ length: 205 }, () => event('assistant/message', msg('x'.repeat(5000))))
  events.push(event('system/message', msg('secret')))
  const value = await read({ sessionQuery: query({ events }) })
  assert.ok(value.items.length <= 200); assert.equal(value.omitted, 205 - value.items.length)
  assert.equal(value.items[0].text.length, 2000); assert.equal(value.items[0].truncated, true)
})
test('caps the total text budget and keeps the newest turns', async () => {
  const events = Array.from({ length: 150 }, (_, index) => event('assistant/message', msg(`${index}:${'y'.repeat(3000)}`)))
  const value = await read({ sessionQuery: query({ events }) })
  assert.equal(value.truncated, true)
  assert.ok(value.omitted > 0)
  assert.match(value.items.at(-1).text, /^149:/)
})
test('does not expose caller-supplied ids as a read path', async () => {
  const surfaces = []
  const sessionQuery = { readSurface: async (id) => { surfaces.push(id); return { session: { id, parentSession: 'parent', origin: 'subagent' }, events: [] } } }
  const otherJournal = { getRun: () => ({ parentSessionId: 'parent' }), listActors: () => [{ sessionId: 'child' }] }
  await assert.rejects(readWorkflowSessionHistory({ journal: otherJournal, sessionQuery, runId: 'run', childSessionId: 'parent' }), { code: 'not-found' })
  assert.deepEqual(surfaces, [])
  await readWorkflowSessionHistory({ journal: otherJournal, sessionQuery, runId: 'run', childSessionId: 'child' })
  assert.deepEqual(surfaces, ['child'])
})
