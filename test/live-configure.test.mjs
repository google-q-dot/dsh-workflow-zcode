/**
 * Mid-run configuration: the panel's Apply must change the run that is
 * already executing, not stop it, replay it, or mint a new id.
 *
 * The live handle is the seam between the journal and the engine: the journal
 * records the new plan/event, and the handle applies the semaphore window and
 * model policy to work in flight. These cases pin both halves and the exact
 * result shape the route/panel consumes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { openJournal, RUN_STATUS } from '../src/engine/journal.mjs'
import { configureRunFromUi, updateRunSettingsOnly } from '../index.mjs'

const SESSION_MODEL = { mode: 'session', label: '会话模型' }
const FIXED_MODEL = { mode: 'fixed', provider: 'cpa', model: 'old-model', label: 'cpa/old-model' }

function seedRunning(journal, { maxConcurrency = 2, subagentModel = SESSION_MODEL } = {}) {
  journal.createRun({
    id: 'run-live',
    parentSessionId: 'sess-live',
    cwd: '/w',
    name: 'live',
    scriptText: 'return 1',
    scriptHash: 'h',
    plan: { source: 'return 1', maxConcurrency, subagentModel },
    capsMaxConcurrency: maxConcurrency,
  })
  journal.markRunning('run-live')
}

function liveFixture() {
  const journal = openJournal()
  seedRunning(journal)
  const calls = { concurrency: [], options: [], policy: [] }
  const handle = {
    controller: new AbortController(),
    setMaxConcurrency(value) { calls.concurrency.push(value); return value },
    async setAgentOptions(value) { calls.options.push(value); return { live: true, applied: ['sess-a'] } },
    async setSubagentModel(value) { calls.policy.push(value); return { live: true } },
  }
  const tracking = { activeRuns: new Map([['run-live', handle]]) }
  const parent = { id: 'sess-live', options: { maxTokens: 4096, subagentDepth: 0 } }
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: (id) => (id === 'sess-live' ? parent : undefined) }
      return undefined
    },
  }
  return { journal, handle, tracking, ctx, calls }
}

test('running configure applies concurrency and a pinned model without a new run', async () => {
  const { journal, tracking, ctx, calls } = liveFixture()
  try {
    const before = journal.getRun('run-live')
    const result = await configureRunFromUi({
      ctx,
      settings: {},
      journal,
      tracking,
      runId: 'run-live',
      overrides: { maxConcurrency: 7, subagentModel: 'magpie/kimi' },
    })

    assert.equal(result.runId, 'run-live', 'the same run keeps running')
    assert.equal(result.live, true)
    assert.equal(result.changed, true)
    assert.equal(result.maxConcurrency, 7)
    assert.equal(result.subagentModel, 'magpie/kimi')
    assert.deepEqual(result.changes.map((change) => change.field).sort(), ['maxConcurrency', 'subagentModel'])

    assert.deepEqual(calls.concurrency, [7])
    assert.equal(calls.options.length, 1)
    assert.equal(calls.options[0].provider, 'magpie')
    assert.equal(calls.options[0].model, 'kimi')
    assert.equal(calls.options[0].maxTokens, 4096, 'the parent limits are preserved')

    const after = journal.getRun('run-live')
    assert.equal(after.status, RUN_STATUS.running, 'configure never stops or settles the run')
    assert.equal(after.resumeCount, before.resumeCount)
    assert.equal(after.plan.maxConcurrency, 7)
    assert.equal(after.plan.subagentModel.label, 'magpie/kimi')
    assert.equal(after.capsMaxConcurrency, 7)

    const events = journal.listEventsOfType('run-live', 'run-configured')
    assert.equal(events.length, 1)
    assert.equal(events[0].payload.origin, 'ui')
    assert.deepEqual(events[0].payload.changes.map((change) => change.field).sort(), ['maxConcurrency', 'subagentModel'])
    assert.equal(journal.listRuns({ parentSessionId: 'sess-live', limit: 20 }).length, 1)
  } finally {
    journal.close()
  }
})

test('switching back to follow-the-session is a live policy, not a frozen snapshot', async () => {
  const { journal, tracking, ctx, calls } = liveFixture()
  try {
    // Start pinned so the change to `session` is a real field change.
    journal.updatePlan('run-live', { ...journal.getRun('run-live').plan, subagentModel: FIXED_MODEL })

    const result = await configureRunFromUi({
      ctx,
      settings: {},
      journal,
      tracking,
      runId: 'run-live',
      overrides: { subagentModel: 'session' },
    })

    assert.equal(result.live, true)
    assert.equal(result.subagentModel, '会话模型')
    assert.deepEqual(calls.policy, ['session'], 'the runtime re-reads the parent model on every later turn')
    assert.deepEqual(calls.options, [], 'a follow policy must not pin the current parent route')
    assert.equal(journal.getRun('run-live').plan.subagentModel.mode, 'session')
  } finally {
    journal.close()
  }
})

test('a live model switch on an old Host persists the plan but reports live:false', async () => {
  const { journal, tracking, ctx, handle } = liveFixture()
  try {
    handle.setAgentOptions = async () => ({ live: false, reason: 'no agent.model.select' })
    const result = await configureRunFromUi({
      ctx,
      settings: {},
      journal,
      tracking,
      runId: 'run-live',
      overrides: { subagentModel: 'cpa/new-model' },
    })
    assert.equal(result.changed, true)
    assert.equal(result.live, false, 'the caller must not be told the live agents switched')
    assert.equal(result.liveReport.live, false)
    assert.match(result.liveReport.reason, /agent\.model/)
    assert.equal(journal.getRun('run-live').plan.subagentModel.label, 'cpa/new-model')
    assert.equal(journal.getRun('run-live').status, RUN_STATUS.running)
  } finally {
    journal.close()
  }
})

test('a no-op configure reports no change and touches nothing', async () => {
  const { journal, tracking, ctx, calls } = liveFixture()
  try {
    const result = await configureRunFromUi({
      ctx,
      settings: {},
      journal,
      tracking,
      runId: 'run-live',
      overrides: { maxConcurrency: 2, subagentModel: 'session' },
    })
    assert.equal(result.runId, 'run-live')
    assert.equal(result.changed, false)
    assert.equal(result.live, false)
    assert.deepEqual(result.changes, [])
    assert.deepEqual(calls.concurrency, [])
    assert.deepEqual(calls.options, [])
    assert.equal(journal.listEventsOfType('run-live', 'run-configured').length, 0)
  } finally {
    journal.close()
  }
})

test('the service configure path also hot-updates a running run (origin mcp)', async () => {
  const { journal, tracking, ctx, calls } = liveFixture()
  try {
    const value = await updateRunSettingsOnly({
      ctx,
      journal,
      tracking,
      runId: 'run-live',
      overrides: { maxConcurrency: 9, subagentModel: 'cpa/service-model' },
    })
    assert.equal(value.changed, true)
    assert.equal(value.live, true)
    assert.equal(value.maxConcurrency, 9)
    assert.equal(value.subagentModel, 'cpa/service-model')
    assert.deepEqual(calls.concurrency, [9])
    assert.equal(calls.options[0].model, 'service-model')
    const event = journal.listEventsOfType('run-live', 'run-configured')[0]
    assert.equal(event.payload.origin, 'mcp')
    assert.equal(journal.getRun('run-live').status, RUN_STATUS.running)
  } finally {
    journal.close()
  }
})

test('the service configure path still refuses a completed run and leaves it untouched', async () => {
  const { journal, tracking, ctx } = liveFixture()
  try {
    journal.settleRun('run-live', { status: RUN_STATUS.completed })
    const before = journal.getRun('run-live')
    await assert.rejects(
      () => updateRunSettingsOnly({ ctx, journal, tracking, runId: 'run-live', overrides: { maxConcurrency: 5 } }),
      (error) => error.code === 'WORKFLOW_BAD_STATE',
    )
    const after = journal.getRun('run-live')
    assert.deepEqual(after.plan, before.plan)
    assert.equal(journal.listEventsOfType('run-live', 'run-configured').length, 0)
  } finally {
    journal.close()
  }
})

test('a handle that returns nothing is accepted (older caller compatibility)', async () => {
  const { journal, tracking, ctx, handle } = liveFixture()
  try {
    let seen
    handle.setAgentOptions = async (value) => { seen = value; /* no report */ }
    const result = await configureRunFromUi({
      ctx,
      settings: {},
      journal,
      tracking,
      runId: 'run-live',
      overrides: { subagentModel: 'cpa/quiet-handle' },
    })
    assert.equal(seen.model, 'quiet-handle')
    assert.equal(result.live, true)
    assert.equal(result.liveReport, undefined)
    assert.equal(journal.getRun('run-live').plan.subagentModel.label, 'cpa/quiet-handle')
  } finally {
    journal.close()
  }
})
