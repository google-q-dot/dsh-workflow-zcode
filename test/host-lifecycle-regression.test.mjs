import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAgentRuntime, resolveChildAgentOptions } from '../src/engine/host-adapter.mjs'

function fixture({ registry, autoArchiveSubagents, failDispose = false, parentAgent } = {}) {
  const events = []
  const ctx = { on: () => () => {}, ...(registry === null ? {} : { get: () => registry }) }
  const agents = {
    async create(options) { events.push(['create', options]); return { async dispose() { events.push(['dispose']); if (failDispose) throw Error('dispose') } } },
    async resume(options) { events.push(['resume', options]); return { async dispose() {} } },
  }
  const runtime = createAgentRuntime({ ctx, agents, subagents: {}, parentAgent: parentAgent ?? { id: 'parent' }, cwd: '/work', autoArchiveSubagents })
  return { events, runtime }
}

test('creation metadata uses native maximum delegation depth', async () => {
  const parentAgent = {
    id: 'parent',
    options: { subagentDepth: 5 },
    session: { header: { delegationDepth: 2 }, requestHeader: () => undefined },
  }
  const { runtime, events } = fixture({ parentAgent })
  await runtime.createActor({ sessionId: 'child' })
  assert.deepEqual(events[0][1].meta, { cwd: '/work', parentSession: 'parent', origin: 'subagent', delegationDepth: 6, isSeeded: false })
  const headerWins = resolveChildAgentOptions({
    options: { subagentDepth: 1 },
    session: { header: { delegationDepth: 3 }, requestHeader: () => undefined },
  })
  assert.equal(headerWins.subagentDepth, 4, 'a deeper persisted header outranks runtime options')
  const optionsWin = resolveChildAgentOptions({
    options: { subagentDepth: 5 },
    session: { header: { delegationDepth: 1 }, requestHeader: () => undefined },
  })
  assert.equal(optionsWin.subagentDepth, 6, 'runtime options may deepen the persisted header')
  assert.equal(resolveChildAgentOptions({ options: { subagentDepth: 2 } }).subagentDepth, 3, 'equal values count once')
  assert.throws(() => resolveChildAgentOptions({ options: { subagentDepth: -1 } }), TypeError)
  assert.throws(() => resolveChildAgentOptions({ session: { header: { delegationDepth: 1.5 } } }), TypeError)
  runtime.close()
})

test('disposal completes before archival; opt-out and dispose failure do not archive', async () => {
  for (const mode of ['normal', 'disabled', 'failed']) {
    const calls = []
    const registry = { async archiveSession(id) { calls.push(['archive', id]) } }
    const f = fixture({ registry, autoArchiveSubagents: mode !== 'disabled', failDispose: mode === 'failed' })
    const h = await f.runtime.createActor({ sessionId: mode })
    const dispose = h.dispose
    h.dispose = async () => { calls.push(['dispose-start']); await dispose(); calls.push(['dispose-end']) }
    await f.runtime.dispose(h)
    assert.deepEqual(calls, mode === 'normal' ? [['dispose-start'], ['dispose-end'], ['archive', mode]] : mode === 'disabled' ? [['dispose-start'], ['dispose-end']] : [['dispose-start']])
    f.runtime.close()
  }
})

test('archive registry absence, Unknown and Active are best effort', async () => {
  for (const registry of [null, undefined, { archiveSession() { throw Error('Unknown') } }, { async archiveSession() { throw Error('Active') } }]) {
    const f = fixture({ registry })
    const h = await f.runtime.createActor({ sessionId: 'child' })
    await assert.doesNotReject(f.runtime.dispose(h))
    f.runtime.close()
  }
})

test('unarchive precedes resume and its failures prevent resume', async () => {
  const calls = []
  const f = fixture({ registry: { async unarchiveSession(id) { calls.push(id) } } })
  await f.runtime.resumeActor({ sessionId: 'child', cwd: '/work' })
  assert.deepEqual(calls, ['child'])
  assert.equal(f.events[0][0], 'resume')
  f.runtime.close()
  const failed = fixture({ registry: { async unarchiveSession() { throw Error('storage failed') } } })
  await assert.rejects(failed.runtime.resumeActor({ sessionId: 'child', cwd: '/work' }), /storage failed/)
  assert.equal(failed.events.length, 0)
  failed.runtime.close()
  const absent = fixture({ registry: null })
  await absent.runtime.resumeActor({ sessionId: 'child', cwd: '/work' })
  assert.equal(absent.events[0][0], 'resume')
  absent.runtime.close()
})
