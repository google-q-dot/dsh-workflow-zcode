/**
 * Offline checks for the Host adapters.
 *
 * This is where the end-to-end run actually failed — a child created without a
 * model, and a failed turn downgraded into "no JSON" — so the behaviours are
 * pinned here with fakes instead of costing a model call each time.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'

import { openJournal } from '../src/engine/journal.mjs'
import { createQuestionCoordinator } from '../src/engine/question-coordinator.mjs'
import {
  createAgentRuntime,
  createChildProcess,
  createHostExec,
  resolveChildAgentOptions,
  usageOfAssistantEvent,
  usageTokensOf,
} from '../src/engine/host-adapter.mjs'

test('child options inherit the parent request, then its options', () => {
  // The committed request wins: it reflects a model switched mid-session.
  const switched = resolveChildAgentOptions({
    session: { requestHeader: () => ({ config: { provider: 'cpa', model: 'gpt-6.1-terra', reasoningEffort: 'high' } }) },
    options: { provider: 'stale', model: 'old-model', maxTokens: 4096, subagentDepth: 2 },
  })
  assert.equal(switched.provider, 'cpa')
  assert.equal(switched.model, 'gpt-6.1-terra')
  assert.equal(switched.reasoningEffort, 'high')
  assert.equal(switched.maxTokens, 4096, 'maxTokens is the parent option that still applies')
  assert.equal(switched.subagentDepth, 3, 'depth increments per generation')

  // No committed request: fall back to the parent's own options.
  const fallback = resolveChildAgentOptions({
    session: { requestHeader: () => undefined },
    options: { provider: 'p', model: 'm' },
  })
  assert.equal(fallback.provider, 'p')
  assert.equal(fallback.model, 'm')
  assert.equal(fallback.subagentDepth, 1)

  // Nothing anywhere: omit the fields rather than pass undefined through.
  const bare = resolveChildAgentOptions({})
  assert.equal('provider' in bare, false)
  assert.equal('model' in bare, false)
  assert.equal(bare.subagentDepth, 1)
})

/** A context that records listeners and lets a test fire them. */
function fakeCtx() {
  const listeners = new Map()
  return {
    listeners,
    on(event, handler) {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    emit(event, ...args) {
      listeners.get(event)?.(...args)
    },
  }
}

/** A parent agent whose current model the fixture can move. */
function parentWith(selection) {
  return {
    id: 'parent-session',
    model: { current: () => selection.current },
    options: {},
    session: { requestHeader: () => (selection.current === undefined ? undefined : { config: selection.current }) },
  }
}

/** Build a runtime over fakes; `onIdle` runs inside `whenIdle`. */
function fixture({
  onIdle,
  agentOptions,
  usageSink,
  parentAgent,
  withModelApi = true,
  hangWhenIdle = false,
  selectThrows = false,
  resumeSelection,
  questionCoordinator,
  runId,
  parentSessionId,
  signal,
} = {}) {
  const ctx = fakeCtx()
  const sections = []
  const tools = []
  const directories = []
  const turns = []
  const disposed = []
  const selections = []
  const events = []
  const createdOptions = []
  const releases = []
  const parent = parentAgent ?? { id: 'parent-session' }
  let child

  const spawnAgent = async (sessionId, options, selectionOverride) => {
      createdOptions.push(options.agentOptions)
      const pinned = selectionOverride ?? (options.agentOptions?.provider !== undefined && options.agentOptions?.model !== undefined
        ? {
          provider: options.agentOptions.provider,
          model: options.agentOptions.model,
          ...(options.agentOptions.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: options.agentOptions.reasoningEffort }),
        }
        : undefined)
      const selection = { current: pinned }
      const agent = {
        id: sessionId,
        status: 'idle',
        followup(message) {
          turns.push(message)
          events.push({ kind: 'followup', text: message.content?.[0]?.text })
        },
        whenIdle: async () => {
          agent.status = 'running'
          if (onIdle !== undefined) onIdle(ctx, options.sessionId, turns.length)
          if (hangWhenIdle) await new Promise((resolve) => releases.push(resolve))
          agent.status = 'idle'
        },
      }
      if (withModelApi) {
        agent.model = {
          current: () => selection.current,
          select: (next) => {
            if (selectThrows) throw new Error('select rejected')
            selections.push({ ...next })
            selection.current = { ...next }
            events.push({ kind: 'select', provider: next.provider, model: next.model })
          },
        }
      }
      agent.session = {
        requestHeader: () => (selection.current === undefined ? undefined : { config: selection.current }),
      }
      const agentCtx = {
        systemPrompt: { section: (section) => { sections.push(section); return () => {} } },
        tools: { register: (definition) => { tools.push(definition); return () => {} } },
        get: (name) => (name === 'workingDirectory'
          ? { set: async (agent2, path) => { directories.push(path) } }
          : undefined),
      }
      child = agent
      await options.setup?.(agentCtx, agent)
      return { agent, dispose: async () => { disposed.push(sessionId) } }
  }

  const agents = {
    create(options) {
      return spawnAgent(options.sessionId, options)
    },
    resume(options) {
      return spawnAgent(options.resumeSessionId, options, resumeSelection)
    },
  }

  const runtime = createAgentRuntime({
    ctx,
    agents,
    subagents: { sendMessage: async () => { throw new Error('sendMessage must not be used when followup exists') } },
    parentAgent: parent,
    cwd: '/work/project',
    agentOptions,
    usageSink,
    questionCoordinator,
    runId,
    parentSessionId,
    signal,
  })
  return {
    ctx, runtime, sections, tools, directories, turns, disposed,
    selections, events, createdOptions, releases,
    get child() { return child },
  }
}

test('a failed turn surfaces as the real error, not an empty reply', async () => {
  const kit = fixture({
    onIdle: (ctx, sessionId) => {
      ctx.emit('session/event', { id: sessionId }, {
        type: 'turn/end',
        data: { reason: { kind: 'error', error: { message: 'has no provider/model' } } },
      })
    },
  })
  const handle = await kit.runtime.createActor({ sessionId: 'sess-1', name: '甲', persona: undefined })

  await assert.rejects(
    () => kit.runtime.sendTurn(handle, { text: '# Task\n你好' }),
    /has no provider\/model/,
  )
  kit.runtime.close()
})

test('an aborted turn is reported as aborted', async () => {
  const kit = fixture({
    onIdle: (ctx, sessionId) => {
      ctx.emit('session/event', { id: sessionId }, {
        type: 'turn/end',
        data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
      })
    },
  })
  const handle = await kit.runtime.createActor({ sessionId: 'sess-2', name: '乙' })
  await assert.rejects(() => kit.runtime.sendTurn(handle, { text: 'x' }), /aborted/)
  kit.runtime.close()
})

test('a stale turn error does not leak into the next turn', async () => {
  let fail = true
  const kit = fixture({
    onIdle: (ctx, sessionId) => {
      if (!fail) return
      ctx.emit('session/event', { id: sessionId }, {
        type: 'turn/end',
        data: { reason: { kind: 'error', error: { message: 'first turn broke' } } },
      })
    },
  })
  const handle = await kit.runtime.createActor({ sessionId: 'sess-3', name: '丙' })
  await assert.rejects(() => kit.runtime.sendTurn(handle, { text: 'one' }), /first turn broke/)
  fail = false
  await kit.runtime.sendTurn(handle, { text: 'two' })
  kit.runtime.close()
})

test('the persona becomes a prompt section with text and no interpolation', async () => {
  const kit = fixture()
  await kit.runtime.createActor({
    sessionId: 'sess-4',
    name: '审阅员',
    persona: { system: '你独立复核。保留 {{raw}} 字样。' },
  })
  assert.equal(kit.sections.length, 1)
  const section = kit.sections[0]
  assert.equal(section.name, 'zcode-actor-persona')
  // `text` is what the assembler reads; `content` was silently ignored before.
  assert.match(section.text, /独立复核/)
  assert.equal(section.content, undefined)
  assert.equal(section.interpolate, false, 'a persona containing {{...}} must not be templated')
  // The child is bound to the workflow's workspace.
  assert.deepEqual(kit.directories, ['/work/project'])
  kit.runtime.close()
})

test('child-facing tools declare complete object-rooted parameter schemas', async () => {
  const kit = fixture()
  await kit.runtime.createActor({ sessionId: 'sess-schema', name: '模式' })
  const names = ['structured_output', 'submit_result', 'LocalToolSearch']
  const definitions = names.map((name) => {
    const definition = kit.tools.find((tool) => tool.name === name)
    assert.ok(definition !== undefined, `${name} must be registered for the child`)
    return definition
  })
  const allowed = new Set(['type', 'properties', 'required', 'items', 'enum', 'const', 'oneOf', 'additionalProperties', 'description', 'title', 'default', 'examples'])
  const walk = (node, path) => {
    if (node === null || typeof node !== 'object') return
    for (const [key, value] of Object.entries(node)) {
      assert.equal(allowed.has(key), true, `unsupported keyword ${key} at ${path}`)
      if (key === 'required') {
        assert.equal(Array.isArray(value), true, `required must be an array at ${path}`)
        for (const required of value) assert.equal(typeof required, 'string')
      } else if (key === 'properties') {
        for (const [name, sub] of Object.entries(value)) walk(sub, `${path}.properties.${name}`)
      } else if (key === 'items') {
        walk(value, `${path}.items`)
      } else if (key === 'oneOf') {
        value.forEach((sub, index) => walk(sub, `${path}.oneOf[${index}]`))
      } else if (typeof value === 'object') {
        walk(value, `${path}.${key}`)
      }
    }
  }
  for (const definition of definitions) {
    assert.equal(definition.parameters?.type, 'object', `${definition.name} needs an object root`)
    assert.equal(typeof definition.parameters?.properties, 'object')
    assert.equal(Array.isArray(definition.parameters?.properties), false)
    walk(definition.parameters, `${definition.name}.parameters`)
  }
  for (const name of ['structured_output', 'submit_result']) {
    const definition = definitions.find((tool) => tool.name === name)
    assert.deepEqual(definition.parameters.required, ['json'])
    assert.deepEqual(Object.keys(definition.parameters.properties), ['json'])
  }
  const search = definitions.find((tool) => tool.name === 'LocalToolSearch')
  assert.equal(search.parameters.required, undefined)
  kit.runtime.close()
})

test('the captured result is validated against the current schema', async () => {
  const kit = fixture()
  const handle = await kit.runtime.createActor({ sessionId: 'sess-5', name: '丁' })
  const definition = kit.tools.find((tool) => tool.name === 'structured_output')
  assert.ok(definition !== undefined)

  // No schema for this turn yet: the tool refuses.
  assert.match(definition.execute({ json: '{"score":1}' }).error.message, /does not expect/)

  await kit.runtime.sendTurn(handle, {
    text: '打分',
    schema: { type: 'object', properties: { score: { type: 'number' } }, required: ['score'] },
  })

  const bad = definition.execute({ json: '{"score":"高"}' })
  assert.match(bad.error.message, /does not match the schema/)
  assert.match(bad.error.message, /score/)

  const good = definition.execute({ json: '{"score":88}' })
  assert.deepEqual(good, { accepted: true })

  const reply = await kit.runtime.readReply({ sessionId: 'sess-5' })
  assert.deepEqual(reply, { structured: true, value: { score: 88 } })
  kit.runtime.close()
})

test('turns travel through followup, never through sendMessage', async () => {
  const kit = fixture()
  const handle = await kit.runtime.createActor({ sessionId: 'sess-6', name: '戊' })
  await kit.runtime.sendTurn(handle, { text: '# Task\n做点事' })
  assert.equal(kit.turns.length, 1)
  // The message is a real user message with an id, so the inbox accepts it.
  assert.equal(kit.turns[0].role, 'user')
  assert.equal(typeof kit.turns[0].id, 'string')
  assert.deepEqual(kit.turns[0].content, [{ type: 'text', text: '# Task\n做点事' }])
  kit.runtime.close()
})

test('usage: totalTokens wins, otherwise the four buckets are summed', () => {
  assert.equal(usageTokensOf({ usage: { totalTokens: 42, inputTokens: 1 } }), 42)
  assert.equal(usageTokensOf({ usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 } }), 17)
  assert.equal(usageTokensOf({ usage: { inputTokens: 3, outputTokens: 4, cacheReadTokens: 1, cacheWriteTokens: 2 } }), 10)
  assert.equal(usageTokensOf({ usage: {} }), 0)
  assert.equal(usageTokensOf({}), 0)
  assert.equal(usageOfAssistantEvent({ data: { message: {}, usage: { totalTokens: 42 } } }), 42)
  assert.equal(usageOfAssistantEvent({ data: { message: { usage: { totalTokens: 7 } } } }), 7)
  assert.equal(usageOfAssistantEvent({ data: {} }), 0)
})

test('usage: every assistant message reports its delta to the sink', async () => {
  const reported = []
  const kit = fixture({ usageSink: (event) => reported.push(event) })
  const handle = await kit.runtime.createActor({ sessionId: 'sess-usage', name: '甲' })
  kit.ctx.emit('session/event', { id: 'sess-usage' }, {
    type: 'assistant/message',
    data: { message: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 3 } } },
  })
  kit.ctx.emit('session/event', { id: 'sess-usage' }, {
    type: 'assistant/message',
    data: { message: { usage: { totalTokens: 7 } } },
  })
  assert.deepEqual(reported, [
    { sessionId: 'sess-usage', tokens: 123 },
    { sessionId: 'sess-usage', tokens: 7 },
  ])
  kit.runtime.close()
  assert.ok(handle !== undefined)
})

test('createChildProcess: absorbs async EPIPE stream errors without crashing host', async () => {
  let writes = 0
  const stdin = new Writable({
    write(_chunk, _encoding, callback) {
      writes += 1
      callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    },
  })
  const stdout = new PassThrough()
  const child = createChildProcess({
    subprocess: {
      spawn: () => ({ stdin, stdout, done: new Promise(() => {}), terminate() {} }),
    },
    cwd: '/work/project',
  })

  // First write triggers an async EPIPE on the stream; our error listener must
  // handle it rather than letting EventEmitter throw an uncaughtException.
  child.send({ kind: 'ping' })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(writes, 1)

  // Once the stream has errored, subsequent writes short-circuit cleanly.
  assert.equal(child.send({ kind: 'pong' }), false)
  assert.equal(writes, 1)

  stdout.emit('error', new Error('read reset'))
  stdout.destroy()
})

test('createChildProcess: skips writing after child exits or closes stdin', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let finishDone
  const done = new Promise((resolve) => {
    finishDone = resolve
  })
  const child = createChildProcess({
    subprocess: {
      spawn: () => ({ stdin, stdout, done, terminate() {} }),
    },
    cwd: '/work/project',
  })

  assert.equal(child.send({ kind: 'start' }), true)
  stdin.destroy()
  finishDone({ exitCode: 0 })
  await new Promise((resolve) => setTimeout(resolve, 5))

  assert.equal(child.send({ kind: 'response', id: 'r1', ok: false }), false)
})

/* -------------------------------------------------------------------------- */
/* Runtime hot update: switch the model of live subagent sessions.             */
/* -------------------------------------------------------------------------- */

const flush = async (rounds = 4) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(predicate, message) {
  for (let round = 0; round < 200; round += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  assert.fail(message ?? 'condition was never met')
}

test('hot model: a fixed switch reaches every live actor', async () => {
  const kit = fixture()
  const first = await kit.runtime.createActor({ sessionId: 'sess-a', name: '甲' })
  const second = await kit.runtime.createActor({ sessionId: 'sess-b', name: '乙' })

  const report = kit.runtime.setSubagentModel({ mode: 'fixed', provider: 'cpa', model: 'gpt-6.1-terra' })
  assert.equal(report.mode, 'fixed')
  assert.equal(report.changed, true)
  assert.deepEqual([...report.applied].sort(), ['sess-a', 'sess-b'])
  assert.deepEqual(kit.selections, [
    { provider: 'cpa', model: 'gpt-6.1-terra' },
    { provider: 'cpa', model: 'gpt-6.1-terra' },
  ])
  // The journal's actor row reads this, so it must report the live route, not
  // the one captured when the actor was created.
  assert.equal(kit.runtime.modelOf(first), 'cpa/gpt-6.1-terra')
  assert.equal(kit.runtime.modelOf(second), 'cpa/gpt-6.1-terra')
  assert.deepEqual(kit.runtime.listActors().map((actor) => actor.model), ['cpa/gpt-6.1-terra', 'cpa/gpt-6.1-terra'])

  // Applying the same choice again is a no-op, not a duplicate session event.
  const again = kit.runtime.setSubagentModel({ mode: 'fixed', provider: 'cpa', model: 'gpt-6.1-terra' })
  assert.equal(again.changed, false)
  assert.deepEqual(again.unchanged.sort(), ['sess-a', 'sess-b'])
  assert.equal(kit.selections.length, 2)
  kit.runtime.close()
})

test('hot model: switching back to session follows the parent, never the old pin', async () => {
  const parentSelection = { current: { provider: 'parent-p', model: 'parent-m' } }
  const kit = fixture({
    parentAgent: parentWith(parentSelection),
    agentOptions: { provider: 'old-p', model: 'old-m' },
  })
  const handle = await kit.runtime.createActor({ sessionId: 'sess-follow', name: '跟随' })
  assert.equal(kit.runtime.modelOf(handle), 'old-p/old-m')

  kit.runtime.setSubagentModel({ mode: 'fixed', provider: 'pin-p', model: 'pin-m' })
  assert.equal(kit.runtime.modelOf(handle), 'pin-p/pin-m')

  // The parent moved while the child was pinned: going back to "session" must
  // adopt the parent's CURRENT route rather than fall back to the creation-time
  // provider/model or keep the stale pin.
  parentSelection.current = { provider: 'parent-p2', model: 'parent-m2' }
  const report = kit.runtime.setSubagentModel({ mode: 'session' })
  assert.equal(report.mode, 'session')
  assert.deepEqual(report.applied, ['sess-follow'])
  assert.deepEqual(kit.selections.at(-1), { provider: 'parent-p2', model: 'parent-m2' })
  assert.equal(kit.runtime.modelOf(handle), 'parent-p2/parent-m2')

  // A later parent switch must reach the actor before its next turn.
  parentSelection.current = { provider: 'parent-p3', model: 'parent-m3' }
  await kit.runtime.sendTurn(handle, { text: '# Task\n继续' })
  assert.deepEqual(kit.selections.at(-1), { provider: 'parent-p3', model: 'parent-m3' })
  // Nothing on this path may reuse the old pin or the creation-time route.
  const routes = kit.selections.map((selection) => `${selection.provider}/${selection.model}`)
  assert.equal(routes.includes('pin-p/pin-m'), true, 'the explicit pin was applied while it was active')
  assert.equal(routes.slice(routes.indexOf('parent-p2/parent-m2')).every((route) => route.startsWith('parent-')), true)
  const kinds = kit.events.map((event) => event.kind)
  assert.ok(kinds.lastIndexOf('select') < kinds.lastIndexOf('followup'), 'the route is chosen before the turn starts')
  kit.runtime.close()
})

test('hot model: a busy turn is never re-routed mid-flight, only at the next turn', async () => {
  const kit = fixture({ hangWhenIdle: true })
  const handle = await kit.runtime.createActor({ sessionId: 'sess-busy', name: '忙' })

  const firstTurn = kit.runtime.sendTurn(handle, { text: '# Task\n第一轮' })
  await waitFor(() => kit.releases.length === 1, 'the first turn should be in flight')

  const report = kit.runtime.setSubagentModel({ mode: 'fixed', provider: 'hot-p', model: 'hot-m' })
  // A running step must not be re-routed: the selection would apply to the very
  // step that is already streaming.
  assert.deepEqual(report.deferred, ['sess-busy'])
  assert.deepEqual(report.applied, [])
  assert.equal(kit.selections.length, 0)

  kit.releases.shift()()
  await firstTurn
  // The deferred switch is applied as soon as the actor is idle again — still
  // without cancelling or steering the turn that just ended.
  assert.deepEqual(kit.selections, [{ provider: 'hot-p', model: 'hot-m' }])

  const secondTurn = kit.runtime.sendTurn(handle, { text: '# Task\n第二轮' })
  await waitFor(() => kit.releases.length === 1, 'the second turn should be in flight')
  kit.releases.shift()()
  await secondTurn
  assert.equal(kit.turns.length, 2)
  assert.equal(kit.selections.length, 1, 'the already-applied selection is not duplicated')
  kit.runtime.close()
})

test('hot model: an older Host without agent.model degrades instead of lying', async () => {
  const parentSelection = { current: { provider: 'pp', model: 'pm' } }
  const kit = fixture({ withModelApi: false, parentAgent: parentWith(parentSelection) })
  const existing = await kit.runtime.createActor({ sessionId: 'sess-old', name: '旧' })

  const report = kit.runtime.setSubagentModel({ mode: 'fixed', provider: 'new-p', model: 'new-m' })
  assert.equal(report.changed, false)
  assert.deepEqual(report.applied, [])
  assert.deepEqual(report.unsupported, ['sess-old'])
  assert.match(report.reason, /agent\.model/)

  // New actors CAN use the new route on that Host: creation options still work.
  const created = await kit.runtime.createActor({ sessionId: 'sess-new', name: '新' })
  assert.equal(kit.createdOptions.at(-1).provider, 'new-p')
  assert.equal(kit.createdOptions.at(-1).model, 'new-m')
  assert.equal(kit.runtime.modelOf(created), 'new-p/new-m')

  // Switching to session must not reuse the pin for actors created afterwards.
  kit.runtime.setSubagentModel({ mode: 'session' })
  const followed = await kit.runtime.createActor({ sessionId: 'sess-follow-old', name: '跟随' })
  assert.equal(kit.createdOptions.at(-1).provider, 'pp')
  assert.equal(kit.createdOptions.at(-1).model, 'pm')
  assert.equal(kit.runtime.modelOf(followed), 'pp/pm')
  // The existing actor is reported as unsupported rather than silently "switched".
  assert.equal(kit.runtime.modelOf(existing), undefined)
  kit.runtime.close()
})

test('hot model: creation options carry the active policy and drop a stale effort', async () => {
  const kit = fixture({
    agentOptions: { provider: 'base-p', model: 'base-m', reasoningEffort: 'high', maxTokens: 2048, subagentDepth: 1 },
  })
  await kit.runtime.createActor({ sessionId: 'sess-base', name: '基础' })
  assert.deepEqual(kit.createdOptions.at(-1), {
    provider: 'base-p', model: 'base-m', reasoningEffort: 'high', maxTokens: 2048, subagentDepth: 1,
  })

  kit.runtime.setSubagentModel({ mode: 'fixed', provider: 'pin-p', model: 'pin-m' })
  const pinned = await kit.runtime.createActor({ sessionId: 'sess-pin', name: '钉' })
  // Omitted effort follows the new adapter's default instead of inheriting the
  // previous route's effort, which may not even exist there.
  assert.deepEqual(kit.createdOptions.at(-1), {
    provider: 'pin-p', model: 'pin-m', maxTokens: 2048, subagentDepth: 1,
  })
  assert.equal(kit.runtime.modelOf(pinned), 'pin-p/pin-m')

  kit.runtime.setSubagentModel({ mode: 'fixed', provider: 'pin-p', model: 'pin-m', reasoningEffort: 'low' })
  const withEffort = await kit.runtime.createActor({ sessionId: 'sess-effort', name: '低' })
  assert.equal(kit.createdOptions.at(-1).reasoningEffort, 'low')
  assert.equal(kit.runtime.modelOf(withEffort), 'pin-p/pin-m')
  kit.runtime.close()
})

test('hot model: invalid policy and a rejecting adapter are reported, not fatal', async () => {
  const kit = fixture()
  const handle = await kit.runtime.createActor({ sessionId: 'sess-reject', name: '拒' })
  assert.throws(() => kit.runtime.setSubagentModel({ mode: 'fixed', provider: 'p' }), TypeError)
  assert.throws(() => kit.runtime.setSubagentModel({ mode: 'nonsense' }), TypeError)
  assert.throws(() => kit.runtime.setSubagentModel('not-a-route'), TypeError)

  const broken = fixture({ selectThrows: true })
  const brokenHandle = await broken.runtime.createActor({ sessionId: 'sess-broken', name: '坏' })
  const report = broken.runtime.setSubagentModel({ mode: 'fixed', provider: 'x-p', model: 'x-m' })
  assert.deepEqual(report.applied, [])
  assert.equal(report.failed.length, 1)
  assert.equal(report.failed[0].sessionId, 'sess-broken')
  assert.match(report.failed[0].message, /select rejected/)
  // The turn still runs on the previous route instead of failing the whole run.
  await broken.runtime.sendTurn(brokenHandle, { text: '# Task\n还能跑吗' })
  assert.equal(broken.turns.length, 1)
  broken.runtime.close()

  // String forms are accepted for the wiring layer that stores "session" or
  // "provider/model" the way the plan does.
  assert.equal(kit.runtime.setSubagentModel('session').mode, 'session')
  assert.equal(kit.runtime.setSubagentModel('p/m').mode, 'fixed')
  assert.equal(kit.runtime.modelOf(handle), 'p/m')
  kit.runtime.close()
})

test('hot model: resume re-asserts the policy over a recorded session selection', async () => {
  // A session that recorded a model/selection outranks creation options in the
  // Host. A resumed actor must therefore be re-pinned explicitly, otherwise the
  // run would keep using the route recorded by the earlier attempt.
  const kit = fixture({
    agentOptions: { provider: 'old-p', model: 'old-m' },
    resumeSelection: { provider: 'recorded-p', model: 'recorded-m' },
  })
  kit.runtime.setSubagentModel({ mode: 'fixed', provider: 'new-p', model: 'new-m' })
  const handle = await kit.runtime.resumeActor({ sessionId: 'sess-resume', name: '续' })

  assert.equal(kit.runtime.modelOf(handle), 'new-p/new-m')
  assert.deepEqual(kit.selections.at(-1), { provider: 'new-p', model: 'new-m' })
  // The effective creation options carry the same route, so the Host has no
  // reason to fall back to anything recorded.
  assert.equal(kit.createdOptions.at(-1).provider, 'new-p')
  assert.equal(kit.createdOptions.at(-1).model, 'new-m')

  await kit.runtime.sendTurn(handle, { text: '# Task\n续跑' })
  assert.equal(kit.selections.length, 1, 'the resumed route is not re-selected every turn')
  kit.runtime.close()
})

test('hot model: dispose drops the actor from the live listing', async () => {
  const kit = fixture()
  const handle = await kit.runtime.createActor({ sessionId: 'sess-gone', name: '离' })
  assert.deepEqual(kit.runtime.listActors().map((actor) => actor.sessionId), ['sess-gone'])
  await kit.runtime.dispose(handle)
  assert.deepEqual(kit.runtime.listActors(), [])
  assert.equal(kit.runtime.modelOf(handle), undefined)
  kit.runtime.close()
})

test('hot model: setAgentOptions matches the run layer contract', async () => {
  const kit = fixture({
    agentOptions: { provider: 'base-p', model: 'base-m', maxTokens: 1024, subagentDepth: 1 },
  })
  const first = await kit.runtime.createActor({ sessionId: 'sess-live', name: '活' })

  // The resolved options the run layer passes: the pinned route replaces the
  // inherited one, the controls survive, and the switch reports itself live.
  const report = await kit.runtime.setAgentOptions({
    provider: 'new-p', model: 'new-m', maxTokens: 4096, subagentDepth: 2,
  })
  assert.equal(report.live, true)
  assert.deepEqual(report.applied, ['sess-live'])
  assert.equal(kit.runtime.modelOf(first), 'new-p/new-m')
  assert.equal(kit.createdOptions.at(-1).maxTokens, 1024, 'existing actors keep their creation options')

  const second = await kit.runtime.createActor({ sessionId: 'sess-after', name: '后' })
  assert.equal(kit.createdOptions.at(-1).provider, 'new-p')
  assert.equal(kit.createdOptions.at(-1).maxTokens, 4096)
  assert.equal(kit.runtime.modelOf(second), 'new-p/new-m')
  kit.runtime.close()
})

test('hot model: setAgentOptions follows the parent when it is given no route', async () => {
  const parentSelection = { current: { provider: 'pp', model: 'pm' } }
  const kit = fixture({
    parentAgent: parentWith(parentSelection),
    agentOptions: { provider: 'old-p', model: 'old-m', maxTokens: 1024 },
  })
  const handle = await kit.runtime.createActor({ sessionId: 'sess-session', name: '跟' })
  assert.equal(kit.runtime.modelOf(handle), 'old-p/old-m')

  // A session-mode plan resolves to the parent's current options; an empty bag
  // must mean "follow", not "keep the stale route".
  parentSelection.current = { provider: 'pp2', model: 'pm2' }
  const report = kit.runtime.setAgentOptions({})
  assert.equal(report.mode, 'session')
  assert.equal(report.live, true)
  assert.deepEqual(kit.selections.at(-1), { provider: 'pp2', model: 'pm2' })
  assert.equal(kit.runtime.modelOf(handle), 'pp2/pm2')

  parentSelection.current = { provider: 'pp3', model: 'pm3' }
  const later = await kit.runtime.createActor({ sessionId: 'sess-session-2', name: '跟2' })
  assert.equal(kit.createdOptions.at(-1).provider, 'pp3')
  assert.equal(kit.createdOptions.at(-1).model, 'pm3')
  assert.equal(kit.runtime.modelOf(later), 'pp3/pm3')
  kit.runtime.close()
})

test('hot model: setAgentOptions reports live=false on an old Host with live actors', async () => {
  const kit = fixture({ withModelApi: false })
  const empty = kit.runtime.setAgentOptions({ provider: 'p', model: 'm' })
  // No live actor: the policy is in force for the next actor, so it is live.
  assert.equal(empty.live, true)

  await kit.runtime.createActor({ sessionId: 'sess-unsupported', name: '旧' })
  kit.runtime.setAgentOptions({ provider: 'base-p', model: 'base-m' })
  const report = kit.runtime.setAgentOptions({ provider: 'new-p', model: 'new-m' })
  assert.equal(report.live, false)
  assert.deepEqual(report.unsupported, ['sess-unsupported'])
  assert.match(report.reason, /agent\.model/)
  assert.throws(() => kit.runtime.setAgentOptions('provider/model'), TypeError)
  kit.runtime.close()
})

/* -------------------------------------------------------------------------- */
/* Parent questions: the child's ask_parent_session tool.                      */
/* -------------------------------------------------------------------------- */

function questionCoordinatorStub(overrides = {}) {
  const calls = []
  const cancelled = []
  return {
    calls,
    cancelled,
    async ask(input) {
      calls.push(input)
      return overrides.ask === undefined
        ? { ok: true, requestId: 'qst-stub', answer: '好', answeredBy: 'user' }
        : overrides.ask(input)
    },
    async cancelChild(runId, childSessionId, reason) {
      cancelled.push({ runId, childSessionId, reason })
      return { ok: true, cancelled: [] }
    },
  }
}

test('ask_parent_session: registered with the actor identity the pool declared', async () => {
  const coordinator = questionCoordinatorStub()
  const runSignal = new AbortController()
  const kit = fixture({
    questionCoordinator: coordinator,
    runId: 'run-q',
    parentSessionId: 'parent-session',
    signal: runSignal.signal,
  })
  await kit.runtime.createActor({ sessionId: 'sess-q', name: '提问者', siteId: 'ask', ordinal: 2 })
  const tool = kit.tools.find((entry) => entry.name === 'ask_parent_session')
  assert.ok(tool !== undefined, 'a coordinator must offer ask_parent_session')
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, ['question'])
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['context', 'options', 'question'])
  assert.equal(tool.parameters.properties.options.type, 'array')
  assert.equal(tool.parameters.properties.options.items.type, 'string')

  const execSignal = new AbortController()
  const result = await tool.execute(
    { question: ' 继续吗？ ', context: ' 第一步已完成 ', options: ['继续', '停止'] },
    { signal: execSignal.signal },
  )
  assert.deepEqual(result, { ok: true, requestId: 'qst-stub', answer: '好', answeredBy: 'user' })
  assert.equal(coordinator.calls.length, 1)
  const call = coordinator.calls[0]
  assert.equal(call.runId, 'run-q')
  assert.equal(call.parentSessionId, 'parent-session')
  assert.equal(call.actorSiteId, 'ask')
  assert.equal(call.actorOrdinal, 2)
  assert.equal(call.actorName, '提问者')
  assert.equal(call.childSessionId, 'sess-q')
  assert.equal(call.question, '继续吗？')
  assert.equal(call.context, '第一步已完成')
  assert.deepEqual(call.options, ['继续', '停止'])
  assert.equal(call.signal, execSignal.signal)
  assert.equal(call.runSignal, runSignal.signal)
  await kit.runtime.close()
})

test('ask_parent_session: an empty question is refused before the coordinator is called', async () => {
  const coordinator = questionCoordinatorStub()
  const kit = fixture({
    questionCoordinator: coordinator, runId: 'run-q', parentSessionId: 'parent-session',
  })
  await kit.runtime.createActor({ sessionId: 'sess-empty', name: '空', siteId: 'ask', ordinal: 0 })
  const tool = kit.tools.find((entry) => entry.name === 'ask_parent_session')
  for (const args of [{}, { question: '' }, { question: '   ' }]) {
    const result = await tool.execute(args, {})
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'invalid_question')
  }
  const badOptions = await tool.execute({ question: '问', options: ['ok', 3] }, {})
  assert.equal(badOptions.error.code, 'invalid_question')
  assert.equal(coordinator.calls.length, 0)
  await kit.runtime.close()
})

test('ask_parent_session: the executor reports a failed question as JSON, never throws', async () => {
  const coordinator = questionCoordinatorStub({
    ask: async () => ({
      ok: false,
      requestId: 'qst-failed',
      error: { code: 'wakeup_delivery_failed', message: 'parent-archived' },
    }),
  })
  const kit = fixture({
    questionCoordinator: coordinator, runId: 'run-q', parentSessionId: 'parent-session',
  })
  await kit.runtime.createActor({ sessionId: 'sess-f', name: '失败', siteId: 'ask', ordinal: 1 })
  const tool = kit.tools.find((entry) => entry.name === 'ask_parent_session')
  const result = await tool.execute({ question: '问一下' }, {})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'wakeup_delivery_failed')
  assert.match(result.error.message, /parent-archived/)
  await kit.runtime.close()
})

test('ask_parent_session: absent without a coordinator or run identity', async () => {
  const bare = fixture()
  await bare.runtime.createActor({ sessionId: 'sess-bare', name: '无', siteId: 'ask', ordinal: 0 })
  assert.equal(bare.tools.some((tool) => tool.name === 'ask_parent_session'), false)
  await bare.runtime.close()

  const coordinator = questionCoordinatorStub()
  const noRun = fixture({ questionCoordinator: coordinator })
  await noRun.runtime.createActor({ sessionId: 'sess-norun', name: '无运行', siteId: 'ask', ordinal: 0 })
  assert.equal(noRun.tools.some((tool) => tool.name === 'ask_parent_session'), false)
  await noRun.runtime.close()
})

test('ask_parent_session: dispose and close cancel that child waiter first', async () => {
  const coordinator = questionCoordinatorStub()
  const kit = fixture({
    questionCoordinator: coordinator, runId: 'run-q', parentSessionId: 'parent-session',
  })
  const first = await kit.runtime.createActor({ sessionId: 'sess-1', name: '一', siteId: 'ask', ordinal: 1 })
  await kit.runtime.createActor({ sessionId: 'sess-2', name: '二', siteId: 'ask', ordinal: 2 })

  await kit.runtime.dispose(first)
  assert.deepEqual(coordinator.cancelled, [
    { runId: 'run-q', childSessionId: 'sess-1', reason: 'child_closed' },
  ])
  assert.deepEqual(kit.disposed, ['sess-1'], 'the child is disposed after its question is cancelled')

  await kit.runtime.close()
  assert.deepEqual(coordinator.cancelled.at(-1), {
    runId: 'run-q', childSessionId: 'sess-2', reason: 'run_ended',
  })
})

test('ask_parent_session: a resumed actor keeps its declared identity', async () => {
  const coordinator = questionCoordinatorStub()
  const kit = fixture({
    questionCoordinator: coordinator, runId: 'run-q', parentSessionId: 'parent-session',
  })
  await kit.runtime.resumeActor({ sessionId: 'sess-resumed', name: '续', siteId: 'ask', ordinal: 7 })
  const tool = kit.tools.find((entry) => entry.name === 'ask_parent_session')
  assert.ok(tool !== undefined)
  const result = await tool.execute({ question: '续跑吗？' }, {})
  assert.equal(result.ok, true)
  assert.equal(coordinator.calls.at(-1).actorSiteId, 'ask')
  assert.equal(coordinator.calls.at(-1).actorOrdinal, 7)
  assert.equal(coordinator.calls.at(-1).childSessionId, 'sess-resumed')
  await kit.runtime.close()
})

test('ask_parent_session: a real coordinator round-trips through the journal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-adapter-question-'))
  const journal = openJournal({ file: join(dir, 'journal.db') })
  journal.createRun({
    id: 'run-int',
    parentSessionId: 'parent-session',
    cwd: '/work/project',
    name: 'integration',
    scriptText: 'return 1',
    scriptHash: 'h',
    plan: {},
    args: {},
  })
  journal.markRunning('run-int')
  let woke
  const coordinator = createQuestionCoordinator({
    journal,
    wakeup: { question: async (row) => { woke = row; return { delivered: true } } },
    wakeTimeoutMs: 0,
  })
  const kit = fixture({
    questionCoordinator: coordinator, runId: 'run-int', parentSessionId: 'parent-session',
  })
  try {
    await kit.runtime.createActor({ sessionId: 'sess-int', name: '集成', siteId: 'ask', ordinal: 0 })
    const tool = kit.tools.find((entry) => entry.name === 'ask_parent_session')
    const pending = tool.execute({ question: '集成问题', context: '集成背景' }, {})
    await waitFor(() => woke !== undefined, 'the parent should be woken')

    const accepted = coordinator.reply({
      runId: 'run-int',
      requestId: woke.requestId,
      sessionId: 'parent-session',
      answer: '集成答案',
      answeredBy: 'user',
    })
    assert.equal(accepted.ok, true)
    const result = await pending
    assert.equal(result.ok, true)
    assert.equal(result.requestId, woke.requestId)
    assert.equal(result.answer, '集成答案')
    assert.equal(journal.getQuestion(woke.requestId).status, 'answered')
    assert.equal(journal.getQuestion(woke.requestId).answer, '集成答案')
  } finally {
    await kit.runtime.close()
    await coordinator.close()
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

/* -------------------------------------------------------------------------- */
/* Host exec: the run signal must terminate the world child.                   */
/* -------------------------------------------------------------------------- */

function hostExecFixture({ onSpawn } = {}) {
  let spawnSignal
  const spawns = []
  const exec = createHostExec({
    sandbox: { confine: async (argv) => ({ argv }) },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    subprocess: {
      spawn(spec) {
        spawnSignal = spec.signal
        spawns.push({ argv: spec.argv, cwd: spec.cwd })
        const done = new Promise((resolve) => {
          spec.signal?.addEventListener('abort', () => resolve({ exitCode: null }), { once: true })
        })
        const handle = {
          done,
          collected: {
            stdout: { readFrom: () => ({ text: '', lossy: false }) },
            stderr: { readFrom: () => ({ text: '', lossy: false }) },
          },
        }
        onSpawn?.(handle, spec)
        return handle
      },
    },
    cwd: '/work/project',
  })
  return { exec, spawns, signal: () => spawnSignal }
}

test('createHostExec: a run abort terminates the world child and is not a timeout', async () => {
  const kit = hostExecFixture()
  const run = new AbortController()
  const exec = createHostExec({
    sandbox: { confine: async (argv) => ({ argv }) },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    subprocess: {
      spawn(spec) {
        kit.spawnSignal = spec.signal
        return {
          done: new Promise((resolve) => {
            spec.signal?.addEventListener('abort', () => resolve({ exitCode: null }), { once: true })
          }),
          collected: {
            stdout: { readFrom: () => ({ text: '', lossy: false }) },
            stderr: { readFrom: () => ({ text: '', lossy: false }) },
          },
        }
      },
    },
    cwd: '/work/project',
    signal: run.signal,
  })
  const pending = exec(['echo', 'hi'])
  await waitFor(() => kit.spawnSignal !== undefined, 'the child should be spawned')
  assert.equal(kit.spawnSignal.aborted, false)
  run.abort()
  const result = await pending
  assert.equal(kit.spawnSignal.aborted, true)
  assert.equal(kit.spawnSignal.reason, 'run_aborted')
  assert.equal(result.timedOut, undefined, 'a run abort is not a timeout')
})

test('createHostExec: a timeout still aborts the child and reports timedOut', async () => {
  const kit = hostExecFixture()
  const result = await kit.exec(['echo', 'hi'], { timeoutMs: 5 })
  assert.equal(kit.signal().aborted, true)
  assert.equal(kit.signal().reason, 'timeout')
  assert.equal(result.timedOut, true)
})
