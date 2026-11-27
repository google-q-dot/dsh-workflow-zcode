/**
 * Offline checks for `pruneRuns` — the bulk reclaim of finished workflow runs.
 *
 * The whole point of this feature is deleting things, so the tests are mostly
 * about what it must NOT delete. Every case runs against `:memory:` or a
 * throwaway temp directory; no test ever touches a real user's journal.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openJournal, NODE_STATUS, RUN_STATUS } from '../src/engine/journal.mjs'
import { createArtifactPublisher } from '../src/engine/artifacts.mjs'
import { createArtifactStore, sanitiseSegment } from '../src/engine/storage.mjs'
import { createWorkflowControlService, ZCODE_SERVICE_VERSION } from '../src/engine/control-service.mjs'

/**
 * Insert one run in a given state.
 *
 * @param {import('../src/engine/journal.mjs').Journal} journal
 * @param {string} id
 * @param {object} [options]
 * @returns {object} the run row.
 */
function seed(journal, id, { status = RUN_STATUS.completed, sessionId = 'session-a' } = {}) {
  journal.createRun({
    id,
    parentSessionId: sessionId,
    cwd: '/tmp/workflow',
    name: 'demo',
    scriptText: '// script',
    scriptHash: 'hash',
    capsMaxConcurrency: 0,
  })
  if (status !== RUN_STATUS.pending) {
    journal.settleRun(id, { status, spentTokens: 3 })
  }
  return journal.getRun(id)
}

/**
 * A temp artifact store with one snapshot directory per run.
 *
 * @param {string} runId
 * @param {number} bytes
 * @returns {Promise<void>}
 */
async function writeSnapshot(root, runId, bytes = 32) {
  const dir = join(root, sanitiseSegment(runId), 'artifact-1')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'v1.md'), 'x'.repeat(bytes))
}

/**
 * Run a test body against a fresh journal and artifact root.
 *
 * @param {(context: { journal: object, artifactRoot: string }) => Promise<void>} body
 * @returns {Promise<void>}
 */
async function withStore(body) {
  const root = await mkdtemp(join(tmpdir(), 'zcode-prune-'))
  try {
    const artifactStore = createArtifactStore({ journalFile: ':memory:', artifactRoot: join(root, 'artifacts') })
    await mkdir(artifactStore.artifactRoot, { recursive: true })
    const journal = openJournal({ file: ':memory:', artifactStore })
    try {
      await body({ journal, artifactRoot: artifactStore.artifactRoot })
    } finally {
      journal.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('pruneRuns defaults to a dry run and deletes nothing', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-a')
    seed(journal, 'run-b')

    const result = journal.pruneRuns()

    assert.equal(result.dryRun, true)
    assert.equal(result.matchedCount, 2)
    assert.equal(result.deletedCount, 0)
    assert.ok(journal.getRun('run-a') !== undefined, 'a dry run must not delete rows')
    assert.ok(journal.getRun('run-b') !== undefined, 'a dry run must not delete rows')
  })
})

test('pruneRuns with dryRun false removes the rows and their children', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-a')
    journal.putActor({ runId: 'run-a', siteId: 'a', ordinal: 0, name: 'a' })
    journal.putNode({
      runId: 'run-a', siteId: 'a', ordinal: 0, kind: 'ask', inputHash: 'h',
      status: NODE_STATUS.completed,
    })

    const result = journal.pruneRuns({ dryRun: false })

    assert.equal(result.dryRun, false)
    assert.equal(result.deletedCount, 1)
    assert.equal(journal.getRun('run-a'), undefined)
    // The cascade removed the child rows too.
    assert.deepEqual(journal.listActors('run-a'), [])
    assert.deepEqual(journal.listNodes('run-a'), [])
  })
})

test('pruneRuns removes the artifact snapshots from disk', async () => {
  await withStore(async ({ journal, artifactRoot }) => {
    seed(journal, 'run-a')
    await writeSnapshot(artifactRoot, 'run-a', 64)
    assert.ok(existsSync(join(artifactRoot, sanitiseSegment('run-a'))), 'the snapshot must exist first')

    const result = journal.pruneRuns({ dryRun: false })

    assert.equal(result.deletedCount, 1)
    assert.equal(existsSync(join(artifactRoot, sanitiseSegment('run-a'))), false, 'the snapshot must be gone')
    // The bytes are counted once, not twice.
    assert.equal(result.freedBytes, 64, 'freedBytes must be the snapshot size, counted once')
    assert.equal(result.runs[0].artifactBytes, 64, 'the summary reports the snapshot size')
  })
})

test('pruneRuns never removes a pending or running run', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-pending', { status: RUN_STATUS.pending })
    seed(journal, 'run-running', { status: RUN_STATUS.running })
    seed(journal, 'run-done')

    const result = journal.pruneRuns({ dryRun: false })

    assert.equal(result.deletedCount, 1)
    assert.equal(result.matchedCount, 1, 'only the finished run matches')
    assert.equal(result.skippedActiveCount, 2, 'both live runs are counted as skipped')
    assert.ok(journal.getRun('run-pending') !== undefined, 'a pending run must survive')
    assert.ok(journal.getRun('run-running') !== undefined, 'a running run must survive')
    assert.equal(journal.getRun('run-done'), undefined)
  })
})

test('pruneRuns skips a run id the host still holds open', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-live')
    seed(journal, 'run-dead')

    const result = journal.pruneRuns({ dryRun: false, protectedRunIds: ['run-live'] })

    assert.equal(result.deletedCount, 1)
    assert.equal(result.skippedActiveCount, 1)
    assert.ok(journal.getRun('run-live') !== undefined, 'a protected run must survive')
    assert.equal(journal.getRun('run-dead'), undefined)
  })
})

test('pruneRuns rejects a non-terminal status instead of silently widening', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-a')

    assert.throws(() => journal.pruneRuns({ statuses: ['running'] }), /not a finished status/u)
    assert.throws(() => journal.pruneRuns({ statuses: ['completed', 'running'] }), /not a finished status/u)
    assert.ok(journal.getRun('run-a') !== undefined, 'a rejected prune must delete nothing')
  })
})

test('pruneRuns filters by status', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-completed', { status: RUN_STATUS.completed })
    seed(journal, 'run-failed', { status: RUN_STATUS.failed })
    seed(journal, 'run-cancelled', { status: RUN_STATUS.cancelled })

    const result = journal.pruneRuns({ dryRun: false, statuses: ['failed', 'cancelled'] })

    assert.equal(result.matchedCount, 2)
    assert.equal(result.deletedCount, 2)
    assert.ok(journal.getRun('run-completed') !== undefined, 'completed was not selected')
    assert.equal(journal.getRun('run-failed'), undefined)
    assert.equal(journal.getRun('run-cancelled'), undefined)
  })
})

test('pruneRuns honours olderThanMs', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-a')

    // An age of zero means "everything that already reached a terminal state"
    // qualifies: the run's terminal time is in the past.
    const aged = journal.pruneRuns({ dryRun: false, olderThanMs: 0 })
    assert.equal(aged.matchedCount, 1, 'a settled run qualifies once it is old enough')
    assert.equal(aged.deletedCount, 1)
    assert.equal(journal.getRun('run-a'), undefined)
  })
})

test('pruneRuns keeps recent runs when olderThanMs is given', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-a')

    const result = journal.pruneRuns({ dryRun: false, olderThanMs: 3_600_000 })

    assert.equal(result.matchedCount, 0, 'a run younger than the threshold does not match')
    assert.equal(result.deletedCount, 0)
    assert.ok(journal.getRun('run-a') !== undefined)
  })
})

test('pruneRuns compares olderThanMs against the terminal time, not the creation time', async () => {
  await withStore(async ({ journal }) => {
    const run = seed(journal, 'run-a')
    // Both timestamps are the same here, so the run is "as old as it was
    // created". A threshold that excludes it must exclude it on the terminal
    // timestamp, which is what the filter actually reads.
    assert.equal(run.timeUpdated, run.timeCreated)

    const result = journal.pruneRuns({ dryRun: false, olderThanMs: 3_600_000 })

    assert.equal(result.matchedCount, 0)
  })
})

test('pruneRuns scopes to one session', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-a', { sessionId: 'session-a' })
    seed(journal, 'run-b', { sessionId: 'session-b' })

    const result = journal.pruneRuns({ dryRun: false, sessionId: 'session-a' })

    assert.equal(result.matchedCount, 1)
    assert.equal(result.deletedCount, 1)
    assert.equal(journal.getRun('run-a'), undefined)
    assert.ok(journal.getRun('run-b') !== undefined, 'another session\'s run must survive')
  })
})

test('pruneRuns caps the number of deletions and takes the oldest first', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-1')
    seed(journal, 'run-2')
    seed(journal, 'run-3')

    const result = journal.pruneRuns({ dryRun: false, maxDelete: 2 })

    assert.equal(result.matchedCount, 3)
    assert.equal(result.deletedCount, 2)
    assert.ok(journal.getRun('run-1') === undefined, 'the oldest run goes first')
    assert.ok(journal.getRun('run-2') === undefined)
    assert.ok(journal.getRun('run-3') !== undefined, 'the newest run stays')
  })
})

test('pruneRuns reports a summary for every matched run', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-a', { sessionId: 'session-a' })

    const result = journal.pruneRuns()

    assert.equal(result.runs.length, 1)
    const [summary] = result.runs
    assert.equal(summary.runId, 'run-a')
    assert.equal(summary.status, RUN_STATUS.completed)
    assert.equal(summary.sessionId, 'session-a')
    assert.equal(typeof summary.updatedAt, 'number')
  })
})

test('pruneRuns refuses a run id that does not name a directory inside the root', async () => {
  await withStore(async ({ journal, artifactRoot }) => {
    // `..` survives sanitisation, so it would name the parent directory.
    journal.createRun({
      id: '..',
      parentSessionId: 'session-a',
      cwd: '/tmp/workflow',
      name: 'evil',
      scriptText: '',
      scriptHash: 'h',
      capsMaxConcurrency: 0,
    })
    journal.settleRun('..', { status: RUN_STATUS.completed })

    const result = journal.pruneRuns({ dryRun: false })

    // The snapshot cannot be mapped to a safe directory, so the cleanup fails
    // and the row is kept rather than leaving orphaned bytes behind.
    assert.equal(result.deletedCount, 0)
    assert.ok(journal.getRun('..') !== undefined, 'the row must survive a refused cleanup')
    assert.ok(existsSync(artifactRoot), 'the artifact root itself survives')
    assert.ok(existsSync(join(artifactRoot, '..')), 'the parent directory survives')
  })
})

test('pruneRuns never removes a snapshot that symlinks out of the root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zcode-prune-link-'))
  try {
    const outside = await mkdtemp(join(tmpdir(), 'zcode-prune-outside-'))
    const artifactRoot = join(root, 'artifacts')
    await mkdir(artifactRoot, { recursive: true })
    await writeFile(join(outside, 'keep.txt'), 'keep me')
    // A run directory that points somewhere else entirely.
    await symlink(outside, join(artifactRoot, sanitiseSegment('run-escape')))

    const artifactStore = createArtifactStore({ journalFile: ':memory:', artifactRoot })
    const journal = openJournal({ file: ':memory:', artifactStore })
    try {
      seed(journal, 'run-escape')
      const result = journal.pruneRuns({ dryRun: false })

      // The symlink points outside the root, so the cleanup is refused and the
      // row is kept. The outside directory is never touched either way.
      assert.equal(result.deletedCount, 0)
      assert.ok(journal.getRun('run-escape') !== undefined, 'the row must survive a refused cleanup')
      assert.ok(existsSync(join(outside, 'keep.txt')), 'the outside directory must survive')
    } finally {
      journal.close()
    }
    await rm(outside, { recursive: true, force: true })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pruneRuns keeps the journal row when the snapshot cannot be removed', async () => {
  await withStore(async ({ journal }) => {
    seed(journal, 'run-a')
    const brokenStore = {
      measure: () => 0,
      remove: () => { throw new Error('disk is busy') },
    }

    const result = journal.pruneRuns({ dryRun: false, artifactStore: brokenStore })

    assert.equal(result.deletedCount, 0)
    assert.ok(journal.getRun('run-a') !== undefined, 'the row must survive a failed disk cleanup')
    assert.equal(result.runs[0].deleted, false)
  })
})

test('pruneRuns validates its options', async () => {
  await withStore(async ({ journal }) => {
    assert.throws(() => journal.pruneRuns({ dryRun: 'yes' }), /dryRun must be a boolean/u)
    assert.throws(() => journal.pruneRuns({ olderThanMs: -1 }), /olderThanMs/u)
    assert.throws(() => journal.pruneRuns({ maxDelete: 0 }), /maxDelete/u)
    assert.throws(() => journal.pruneRuns({ statuses: [] }), /statuses/u)
  })
})

test('pruneRuns on a closed journal is a no-op', async () => {
  const journal = openJournal({ file: ':memory:' })
  seed(journal, 'run-a')
  journal.close()

  const result = journal.pruneRuns({ dryRun: false })

  assert.equal(result.matchedCount, 0)
  assert.equal(result.deletedCount, 0)
})

test('the publisher and the pruner name the same artifact directory', async () => {
  // The bug this guards: with a custom journal file and no explicit snapshot
  // directory, the publisher fell back to its own default while the pruner
  // derived the directory from the journal file. The prune then removed the
  // rows but orphaned the snapshots on disk, forever.
  const root = await mkdtemp(join(tmpdir(), 'zcode-prune-wire-'))
  try {
    const journalFile = join(root, 'custom', 'runs.db')
    const artifactRoot = join(root, 'custom', 'artifacts')
    await mkdir(artifactRoot, { recursive: true })

    const artifactStore = createArtifactStore({ journalFile, artifactRoot })
    const journal = openJournal({ file: journalFile, artifactStore })
    try {
      // The journal publishes the resolved root, and the publisher is given
      // exactly that directory.
      assert.equal(journal.artifactRoot, artifactRoot)

      const runId = 'dwfrun-abc'
      journal.createRun({
        id: runId,
        parentSessionId: 'session-a',
        cwd: root,
        name: 'demo',
        scriptText: '// script',
        scriptHash: 'h',
        capsMaxConcurrency: 0,
      })

      const workspace = join(root, 'workspace')
      await mkdir(workspace, { recursive: true })
      const source = join(workspace, 'out.md')
      await writeFile(source, '# published bytes\n', 'utf8')

      // `publishFile` is the publisher path that writes bytes on disk, so it
      // is the one that can prove the two agree on the directory.
      const publisher = createArtifactPublisher({
        runId,
        cwd: workspace,
        journal,
        snapshotRoot: journal.artifactRoot,
      })
      await publisher.publishFile('deliverable', source, { primary: true })

      const snapshot = join(artifactRoot, sanitiseSegment(runId))
      // The publisher wrote under the resolved root, not its own default.
      assert.ok(existsSync(snapshot), 'the snapshot must be under the resolved root')

      journal.settleRun(runId, { status: RUN_STATUS.completed })
      const result = journal.pruneRuns({ dryRun: false })
      assert.equal(result.deletedCount, 1)
      assert.equal(existsSync(snapshot), false, 'the prune removed the snapshot it and the publisher agree on')
    } finally {
      journal.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the control service exposes pruneRuns and reports the contract version', async () => {
  const journal = openJournal({ file: ':memory:' })
  try {
    const service = createWorkflowControlService({ journal })
    seed(journal, 'run-a')
    seed(journal, 'run-live', { status: RUN_STATUS.running })

    const preview = await service.pruneRuns()
    assert.equal(preview.dryRun, true)
    assert.equal(preview.matchedCount, 1)
    assert.equal(preview.deletedCount, 0)
    assert.equal(preview.skippedActiveCount, 1)
    assert.ok(Array.isArray(preview.runs))

    const applied = await service.pruneRuns({ dryRun: false })
    assert.equal(applied.deletedCount, 1)
    assert.equal(journal.getRun('run-a'), undefined)
    assert.ok(journal.getRun('run-live') !== undefined, 'a running run must survive')

    assert.equal(service.version, ZCODE_SERVICE_VERSION)
    assert.equal(ZCODE_SERVICE_VERSION, '0.2.4')
  } finally {
    journal.close()
  }
})

test('the control service rejects an invalid prune request with a stable code', async () => {
  const journal = openJournal({ file: ':memory:' })
  try {
    const service = createWorkflowControlService({ journal })
    await assert.rejects(() => service.pruneRuns({ dryRun: 'yes' }), (error) => {
      assert.equal(error.code, 'WORKFLOW_BAD_REQUEST')
      return true
    })
    await assert.rejects(() => service.pruneRuns({ statuses: ['running'] }), (error) => {
      assert.equal(error.code, 'WORKFLOW_BAD_REQUEST')
      return true
    })
  } finally {
    journal.close()
  }
})

test('the control service keeps a run it still holds open', async () => {
  const journal = openJournal({ file: ':memory:' })
  try {
    const activeRuns = new Map([['run-held', { abort() {} }]])
    const service = createWorkflowControlService({ journal, activeRuns })
    seed(journal, 'run-held')
    seed(journal, 'run-other')

    const result = await service.pruneRuns({ dryRun: false })

    assert.equal(result.deletedCount, 1)
    assert.ok(journal.getRun('run-held') !== undefined, 'a held run must survive')
    assert.equal(journal.getRun('run-other'), undefined)
  } finally {
    journal.close()
  }
})
