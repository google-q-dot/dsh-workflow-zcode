/**
 * Read-only / controlled JSON service for workflow runs.
 *
 * The sidebar panel reaches the engine through seven private HTTP routes. That
 * is fine for the UI, but an external MCP client needs the same facts without a
 * browser: which runs exist, where each run is, which actor sessions it owns,
 * what it spent, and how to stop exactly one run. This module is the public
 * contract between `dsh-workflow-zcode` and any other plugin (notably
 * `dsh-mcp-bridge`).
 *
 * Two rules keep it safe:
 *
 * 1. **No engine internals.** Every method takes and returns plain JSON; the
 *    journal row, the controller map and the launcher stay in `index.mjs`.
 * 2. **Compact by default.** A long run's script, node instructions and trace
 *    are diagnostics; `getRun` omits them unless the caller explicitly asks.
 *
 * @module dsh-workflow-zcode/engine/control-service
 */

import { projectQuestion, projectRunQuestions } from './trace-projection.mjs'

/** Service name registered on the Cordis context. */
export const ZCODE_SERVICE_NAME = 'zcodeWorkflow'

/** Contract version advertised to `dsh-mcp-bridge`. */
export const ZCODE_SERVICE_VERSION = '0.2.4'

/** A failure the bridge can translate into a stable MCP error code. */
export class WorkflowServiceError extends Error {
  /**
   * @param {string} code - stable machine-readable code (`WORKFLOW_*`).
   * @param {string} message - human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'WorkflowServiceError'
    this.code = code
  }
}

const RUNNING = new Set(['pending', 'running'])
const MAX_LIMIT = 100

/** Who may be recorded as the author of an answer. */
const ANSWERED_BY = new Set(['user', 'parent-model'])

/**
 * Coordinator refusal → stable service error.
 *
 * The coordinator is the only authority on whether a question can still move;
 * each refusal it can report has exactly one meaning for an external caller, so
 * the mapping is explicit rather than an echo of the raw reason string.
 */
const REPLY_FAILURES = {
  not_found: ['WORKFLOW_QUESTION_NOT_FOUND', 'no question is waiting under that id'],
  no_waiter: ['WORKFLOW_QUESTION_NOT_PENDING', 'this question is no longer waiting for an answer'],
  wrong_run: ['WORKFLOW_QUESTION_NOT_FOUND', 'this question belongs to a different workflow run'],
  not_pending: ['WORKFLOW_QUESTION_NOT_PENDING', 'this question already settled'],
  parent_mismatch: ['WORKFLOW_FORBIDDEN', 'only the session that owns this workflow run may answer its questions'],
  invalid_answer: ['WORKFLOW_BAD_REQUEST', 'the answer was refused as invalid'],
  reply_mismatch: ['WORKFLOW_QUESTION_CONFLICT', 'the question could not be answered because its run is no longer running'],
  coordinator_not_ready: ['WORKFLOW_UNAVAILABLE', 'this workflow run is no longer answering questions'],
  coordinator_closed: ['WORKFLOW_UNAVAILABLE', 'this workflow run is no longer answering questions'],
  wakeup_delivery_failed: ['WORKFLOW_WAKEUP_FAILED', 'the parent session could not be woken for this question'],
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error) {
  if (error instanceof Error && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

function clampInt(value, fallback, min, max) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(number)))
}

function previewOf(value, limit = 240) {
  if (value === undefined || value === null) return undefined
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return text.length <= limit ? text : `${text.slice(0, limit)}… (${text.length - limit} more characters)`
  } catch {
    return String(value).slice(0, limit)
  }
}

function phaseOf(events, nodes) {
  const entered = events.filter((event) => event.type === 'phase-entered' && typeof event.payload?.title === 'string')
  if (entered.length > 0) return entered[entered.length - 1].payload.title
  const running = nodes.filter((node) => node.status === 'running' && typeof node.stats?.phase === 'string')
  return running.length > 0 ? running[running.length - 1].stats.phase : null
}

function nodeStatsOf(nodes) {
  return {
    total: nodes.length,
    completed: nodes.filter((node) => node.status === 'completed').length,
    running: nodes.filter((node) => node.status === 'running').length,
    failed: nodes.filter((node) => node.status === 'failed').length,
  }
}

function runSummary(run, phase, nodeStats) {
  return {
    runId: run.id,
    name: run.name ?? 'zcode-workflow',
    status: run.status,
    parentSessionId: run.parentSessionId ?? null,
    cwd: run.cwd ?? null,
    phase,
    nodeStats,
    spentTokens: run.spentTokens ?? 0,
    createdAt: run.timeCreated,
    updatedAt: run.timeUpdated,
    durationMs: RUNNING.has(run.status)
      ? Math.max(0, Date.now() - run.timeCreated)
      : Math.max(0, run.timeUpdated - run.timeCreated),
    resumeCount: run.resumeCount ?? 0,
    ...(typeof run.failure?.message === 'string' ? { error: String(run.failure.message).slice(0, 300) } : {}),
  }
}

/**
 * Build the service object.
 *
 * @param {object} deps - engine bindings.
 * @param {object} deps.journal - open run journal.
 * @param {Map<string, {abort: Function}>} [deps.activeRuns] - live run controllers.
 * @param {object} [deps.questionCoordinator] - the run's parent-question
 *   coordinator; its `reply` method is the only authority that may answer a
 *   question (it performs the durable compare-and-set).
 * @param {{resume?: Function}} [deps.launcher] - starts a resume (engine closure).
 * @param {Function} [deps.configure] - updates plan/caps only; must NOT start a run.
 * @param {{get: Function, set: Function}} [deps.sessionPolicy] - journal-backed policy.
 * @param {string} [deps.version] - advertised contract version.
 * @returns {object} the `zcodeWorkflow` service.
 */
export function createWorkflowControlService({
  journal,
  activeRuns = new Map(),
  questionCoordinator,
  launcher = {},
  configure,
  sessionPolicy,
  archiveSubagentSession,
  withActorSessionSafetyLock,
  version = ZCODE_SERVICE_VERSION,
} = {}) {
  if (journal === undefined || journal === null) throw new TypeError('createWorkflowControlService needs a journal')

  const runOrThrow = (runId) => {
    if (typeof runId !== 'string' || runId.trim() === '') throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'runId is required')
    const run = journal.getRun(runId.trim())
    if (run === undefined) throw new WorkflowServiceError('WORKFLOW_RUN_NOT_FOUND', `no run \`${runId}\` in this journal`)
    return run
  }

  const scoped = (run, sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'sessionId is required for this workflow operation')
    }
    if (run.parentSessionId !== null && run.parentSessionId !== undefined && run.parentSessionId !== sessionId) {
      throw new WorkflowServiceError('WORKFLOW_FORBIDDEN', `run \`${run.id}\` belongs to another session`)
    }
    return run
  }

  const rows = (run) => {
    const nodes = journal.listNodes(run.id)
    const events = journal.listEvents(run.id)
    return { nodes, events }
  }

  /**
   * Translate one coordinator refusal into a stable service error.
   *
   * The coordinator's own `reason` stays attached as `error.reason`, so a caller
   * debugging a race can tell "settled already" from "run gone" without parsing
   * the message text.
   */
  const replyFailure = (reason) => {
    const mapped = REPLY_FAILURES[reason]
    const error = mapped === undefined
      ? new WorkflowServiceError(
          'WORKFLOW_QUESTION_FAILED',
          `the question could not be answered (${typeof reason === 'string' && reason !== '' ? reason : 'unknown reason'})`,
        )
      : new WorkflowServiceError(mapped[0], mapped[1])
    error.reason = typeof reason === 'string' ? reason : null
    return error
  }

  const TERMINAL = new Set(['completed', 'failed', 'cancelled'])

  // The lease is per session and cross-process (a SQLite row): acquiring it
  // returns `{ acquired, value }`, and anything else is an unavailable lease.
  // A session may be reused by a run that has not yet published its actors, so
  // the only safe attribution is "every run that is not terminally settled owns
  // every actor session it recorded". A live run whose row cannot be read is
  // unknown, and unknown means nothing is archived for that batch.
  const liveOccupancy = async () => {
    const inventory = await journal.pruneRuns({ dryRun: true, protectedRunIds: [...activeRuns.keys()] })
    if (!Array.isArray(inventory?.runs) || !Array.isArray(inventory?.skippedRuns)) {
      throw new Error('incomplete run inventory')
    }
    const live = new Set(inventory.skippedRuns.map((row) => row.runId).filter((id) => typeof id === 'string'))
    for (const id of activeRuns.keys()) live.add(id)
    const occupied = new Set()
    let unresolved = false
    for (const id of live) {
      const run = journal.getRun(id)
      if (!run) { unresolved = true; continue }
      for (const actor of journal.listActors(id)) {
        if (typeof actor.sessionId === 'string' && actor.sessionId !== '') occupied.add(actor.sessionId)
      }
    }
    return { live, occupied, unresolved }
  }

  // A dry run never claims a lease, because a claim writes journal state and a
  // preview must not change anything. An actual archive claims the session
  // lease, re-checks occupancy under it, and only then archives. Archiving is
  // best effort: every failure becomes a per-session status, never a throw.
  const archiveSession = async (sessionId, { dryRun, occupied }) => {
    if (occupied.has(sessionId)) return { sessionId, status: 'in-use' }
    if (dryRun) return { sessionId, status: 'candidate' }
    if (typeof archiveSubagentSession !== 'function') return { sessionId, status: 'unavailable' }
    if (typeof withActorSessionSafetyLock !== 'function') return { sessionId, status: 'safety-lock-unavailable' }
    try {
      const locked = await withActorSessionSafetyLock(sessionId, async () => {
        const now = await liveOccupancy()
        if (now.unresolved) return { status: 'in-use-or-uncertain' }
        if (now.occupied.has(sessionId)) return { status: 'in-use' }
        // Never stop the activity: an archive must not look like a cancellation.
        const result = await archiveSubagentSession(sessionId, { stopActivity: false })
        return { status: 'attempted', result }
      })
      if (locked === null || typeof locked !== 'object' || locked.acquired !== true) {
        return { sessionId, status: 'lease-unavailable' }
      }
      const value = locked.value
      if (value === null || typeof value !== 'object') return { sessionId, status: 'unknown' }
      return { sessionId, ...value }
    } catch (error) {
      return { sessionId, status: 'skipped', error: messageOf(error) }
    }
  }

  const archiveRunSessions = async (run, dryRun, seen) => {
    const current = journal.getRun(run.id)
    if (!current || !TERMINAL.has(current.status) || activeRuns.has(run.id)) {
      return { runId: run.id, dryRun, sessions: [], skipped: 'active-or-unknown-run' }
    }
    const ids = [...new Set(journal.listActors(run.id).map((actor) => actor.sessionId).filter((id) => typeof id === 'string' && id !== ''))]
    if (ids.length === 0) return { runId: run.id, dryRun, sessions: [] }
    let occupancy
    try {
      occupancy = await liveOccupancy()
    } catch (error) {
      return {
        runId: run.id,
        dryRun,
        sessions: ids.map((sessionId) => ({ sessionId, status: 'safety-check-failed' })),
        error: messageOf(error),
      }
    }
    if (occupancy.unresolved) {
      return { runId: run.id, dryRun, sessions: ids.map((sessionId) => ({ sessionId, status: 'in-use-or-uncertain' })) }
    }
    const sessions = []
    for (const sessionId of ids) {
      // The same session can be shared across runs; archive it once per call.
      if (seen?.has(sessionId)) {
        sessions.push({ sessionId, status: 'duplicate' })
        continue
      }
      sessions.push(await archiveSession(sessionId, { dryRun, occupied: occupancy.occupied }))
      seen?.add(sessionId)
    }
    return { runId: run.id, dryRun, sessions }
  }

  const service = {
    name: ZCODE_SERVICE_NAME,
    version,
    available: true,

    /** Compact run list, optionally scoped to one owning session. */
    async listRuns({ sessionId, cwd, limit = 20, status } = {}) {
      const bounded = clampInt(limit, 20, 1, MAX_LIMIT)
      const runs = journal.listRuns({
        ...(typeof sessionId === 'string' && sessionId.trim() !== '' ? { parentSessionId: sessionId.trim() } : {}),
        ...(typeof cwd === 'string' && cwd.trim() !== '' ? { cwd: cwd.trim() } : {}),
        limit: bounded,
      })
      const filtered = typeof status === 'string' && status !== '' ? runs.filter((run) => run.status === status) : runs
      return {
        runs: filtered.slice(0, bounded).map((run) => {
          const { nodes, events } = rows(run)
          return runSummary(run, phaseOf(events, nodes), nodeStatsOf(nodes))
        }),
      }
    },

    /**
     * One run's progress. `includeScript` / `includeTrace` are the only ways to
     * get the large diagnostics; everything else is compact by construction.
     */
    async getRun({ runId, sessionId, includeScript = false, includeTrace = false, maxNodes = 50, maxEvents = 50 } = {}) {
      const run = scoped(runOrThrow(runId), sessionId)
      const { nodes, events } = rows(run)
      const actors = journal.listActors(run.id)
      const artifacts = journal.listArtifacts(run.id)
      const nodeLimit = clampInt(maxNodes, 50, 1, 500)
      const eventLimit = clampInt(maxEvents, 50, 1, 500)
      const projectedQuestions = projectRunQuestions(journal, run.id)
      const shownNodes = nodes.slice(-nodeLimit)
      const summary = runSummary(run, phaseOf(events, nodes), nodeStatsOf(nodes))
      const phases = []
      for (const event of events) {
        if (event.type !== 'phase-entered' || typeof event.payload?.title !== 'string') continue
        if (phases[phases.length - 1] !== event.payload.title) phases.push(event.payload.title)
      }
      return {
        ...summary,
        phases,
        // The answerable questions travel with the run, and the pending subset
        // is explicit so a reader never has to know the lifecycle vocabulary.
        questions: projectedQuestions.questions,
        pendingQuestions: projectedQuestions.pendingQuestions,
        nodes: shownNodes.map((node) => ({
          siteId: node.siteId,
          ordinal: node.ordinal,
          kind: node.kind,
          actorSiteId: node.actorSiteId,
          status: node.status,
          phase: typeof node.stats?.phase === 'string' ? node.stats.phase : null,
          startedAt: node.timeCreated,
          finishedAt: node.timeUpdated,
          durationMs: Math.max(0, node.timeUpdated - node.timeCreated),
          ...(node.result === undefined ? {} : { resultPreview: previewOf(node.result) }),
          ...(typeof node.error?.message === 'string' ? { error: node.error.message.slice(0, 300) } : {}),
        })),
        nodesTruncated: nodes.length > shownNodes.length,
        actors: actors.map((actor) => {
          const own = nodes.filter((node) => node.actorSiteId === actor.siteId)
          return {
            siteId: actor.siteId,
            ordinal: actor.ordinal,
            name: actor.name,
            sessionId: actor.sessionId,
            model: actor.resolvedModel,
            tokens: actor.tokens ?? 0,
            phase: own.find((node) => typeof node.stats?.phase === 'string')?.stats.phase ?? null,
            nodes: nodeStatsOf(own),
          }
        }),
        artifacts: artifacts.map((artifact) => ({
          id: artifact.artifactId,
          kind: artifact.kind,
          title: artifact.title,
          version: artifact.version,
          primary: artifact.primary,
          itemCount: artifact.itemCount,
          sourcePath: artifact.sourcePath,
        })),
        ...(includeScript === true && typeof run.scriptText === 'string' ? { script: run.scriptText } : {}),
        ...(includeTrace === true
          ? {
              trace: events.slice(-eventLimit).map((event) => ({
                sequence: event.sequence,
                type: event.type,
                at: event.time,
                payload: previewOf(event.payload, 500),
              })),
            }
          : {}),
      }
    },

    /** Compact progress for every active run of one session (for MCP waits). */
    async progress({ sessionId, limit = 5 } = {}) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'sessionId is required')
      }
      const bounded = clampInt(limit, 5, 1, 20)
      const runs = journal.listRuns({ parentSessionId: sessionId.trim(), limit: 64 })
        .filter((run) => RUNNING.has(run.status))
        .slice(0, bounded)
      return {
        runs: runs.map((run) => {
          const { nodes, events } = rows(run)
          return runSummary(run, phaseOf(events, nodes), nodeStatsOf(nodes))
        }),
      }
    },

    /** Abort one live run without touching its parent session. */
    async cancelRun({ runId, sessionId } = {}) {
      const run = scoped(runOrThrow(runId), sessionId)
      const handle = activeRuns.get(run.id)
      const controller = handle?.controller ?? handle
      if (typeof controller?.abort !== 'function') {
        throw new WorkflowServiceError('WORKFLOW_NOT_RUNNING', `run \`${run.id}\` is ${run.status}; only a running or pending run can be stopped`)
      }
      controller.abort('cancelled through the workflow service')
      return { runId: run.id, status: 'cancelling', cancelled: true }
    },

    /**
     * Answer one pending parent question of a live run.
     *
     * This method is deliberately NOT the decision maker: every check below is
     * a clear-early rejection for an obviously impossible call, and the final
     * verdict — including the durable compare-and-set — belongs to the
     * coordinator's `reply`. A caller can therefore never turn a stale read
     * into an answer, and a coordinator refusal is surfaced as a stable
     * `WorkflowServiceError` instead of a fabricated success.
     *
     * @param {object} input
     * @param {string} input.runId
     * @param {string} input.requestId
     * @param {string} input.sessionId the run's parent session; only it may answer
     * @param {string} input.answer the reply text
     * @param {'user'|'parent-model'} [input.answeredBy='parent-model'] recorded
     *   answer source: a human through the panel, or the parent model itself
     * @returns {Promise<object>}
     */
    async replyQuestion({ runId, requestId, sessionId, answer, answeredBy = 'parent-model' } = {}) {
      const run = runOrThrow(runId)
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'sessionId is required to answer a workflow question')
      }
      const caller = sessionId.trim()
      // Strict ownership: unlike read operations, an answer must never be
      // accepted for a legacy run whose parent session is unknown.
      if (run.parentSessionId === null || run.parentSessionId === undefined || run.parentSessionId !== caller) {
        throw new WorkflowServiceError('WORKFLOW_FORBIDDEN', `run \`${run.id}\` belongs to another session`)
      }
      if (!RUNNING.has(run.status)) {
        throw new WorkflowServiceError(
          'WORKFLOW_NOT_RUNNING',
          `run \`${run.id}\` is ${run.status}; only a pending or running run can be answered`,
        )
      }
      if (typeof requestId !== 'string' || requestId.trim() === '') {
        throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'requestId is required')
      }
      const id = requestId.trim()
      if (typeof answer !== 'string' || answer.trim() === '') {
        throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'answer must be a non-empty string')
      }
      const text = answer.trim()
      if (!ANSWERED_BY.has(answeredBy)) {
        throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'answeredBy must be "user" or "parent-model"')
      }
      if (questionCoordinator === null || questionCoordinator === undefined
        || typeof questionCoordinator.reply !== 'function') {
        throw new WorkflowServiceError(
          'WORKFLOW_UNAVAILABLE',
          'answering workflow questions is not available in this composition',
        )
      }
      if (typeof journal.getQuestion !== 'function') {
        throw new WorkflowServiceError(
          'WORKFLOW_UNAVAILABLE',
          'the journal cannot look up workflow questions in this composition',
        )
      }
      // Clear-early rejection only. The row read here is not the decision:
      // another writer may settle the question between this read and the CAS,
      // and the coordinator is what resolves that race.
      const row = journal.getQuestion(id)
      if (row === null || row === undefined) {
        throw new WorkflowServiceError('WORKFLOW_QUESTION_NOT_FOUND', `no question \`${id}\` in this journal`)
      }
      if (typeof row.runId === 'string' && row.runId !== run.id) {
        throw new WorkflowServiceError('WORKFLOW_QUESTION_NOT_FOUND', `question \`${id}\` belongs to another run`)
      }
      if (row.status !== 'pending') {
        throw new WorkflowServiceError(
          'WORKFLOW_QUESTION_NOT_PENDING',
          `question \`${id}\` is ${row.status}; only a pending question can be answered`,
        )
      }
      if (typeof row.parentSessionId === 'string' && row.parentSessionId !== caller) {
        throw new WorkflowServiceError('WORKFLOW_FORBIDDEN', `question \`${id}\` belongs to another session`)
      }

      let verdict
      try {
        // `await` keeps this contract compatible with a coordinator that later
        // becomes async, while a synchronous reply is handled unchanged.
        verdict = await questionCoordinator.reply({
          runId: run.id,
          requestId: id,
          sessionId: caller,
          answer: text,
          answeredBy,
        })
      } catch (error) {
        throw new WorkflowServiceError('WORKFLOW_QUESTION_FAILED', `the question coordinator failed: ${messageOf(error)}`)
      }
      if (verdict === null || typeof verdict !== 'object') {
        throw new WorkflowServiceError('WORKFLOW_QUESTION_FAILED', 'the question coordinator returned no verdict')
      }
      if (verdict.ok !== true) throw replyFailure(verdict.reason)

      // The coordinator reports acceptance, but its durable CAS is the fact
      // that decides whether THIS caller answered. Re-read the committed row:
      // an answer that lost the race (or a run that settled between the read
      // and the write) is a conflict, never a fabricated success.
      const stored = journal.getQuestion(id)
      if (stored === null || stored === undefined || stored.status !== 'answered') {
        throw new WorkflowServiceError(
          'WORKFLOW_QUESTION_CONFLICT',
          `the answer to question \`${id}\` was not committed; another writer settled it or its run stopped`,
        )
      }
      if (stored.answer !== text || stored.answeredBy !== answeredBy) {
        throw new WorkflowServiceError(
          'WORKFLOW_QUESTION_CONFLICT',
          `question \`${id}\` was answered by another writer`,
        )
      }
      const question = projectQuestion(stored)
      return {
        runId: run.id,
        requestId: id,
        sessionId: caller,
        status: 'answered',
        answered: true,
        answeredBy,
        question,
      }
    },

    /** Resume a failed/cancelled run; optional overrides are applied first. */
    async resumeRun({ runId, sessionId, allowRehydrate = false, maxConcurrency, subagentModel } = {}) {
      const run = scoped(runOrThrow(runId), sessionId)
      if (launcher?.resume === undefined) {
        throw new WorkflowServiceError('WORKFLOW_UNAVAILABLE', 'resume is not available in this composition')
      }
      const value = await launcher.resume(run.id, {
        allowRehydrate: allowRehydrate === true,
        ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
        ...(subagentModel === undefined ? {} : { subagentModel }),
      })
      return { ...value, runId: value?.runId ?? run.id }
    },

    /**
     * Update plan/caps in place. Never starts, stops, or replays a run.
     *
     * A pending/running run is configured hot: the journal changes and the
     * live execution applies the new window/model. A completed run stays
     * immutable; failed/cancelled runs may be reconfigured before `resumeRun`.
     */
    async configureRun({ runId, sessionId, maxConcurrency, subagentModel } = {}) {
      const run = scoped(runOrThrow(runId), sessionId)
      if (configure === undefined) {
        throw new WorkflowServiceError('WORKFLOW_UNAVAILABLE', 'configuration is not available in this composition')
      }
      if (run.status === 'completed') {
        throw new WorkflowServiceError('WORKFLOW_BAD_STATE', `run \`${run.id}\` completed; start a new workflow instead of rewriting it`)
      }
      const value = await configure(run.id, {
        ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
        ...(subagentModel === undefined ? {} : { subagentModel }),
      })
      return { runId: run.id, ...value, resumed: false }
    },

    /**
     * Preview or safely archive actor sessions of one settled run, or of every
     * settled run in one calling session when `runId` is omitted. Live runs are
     * always skipped; a dry run writes nothing.
     */
    async archiveSettledSubagents({ runId, sessionId, dryRun = true } = {}) {
      if (typeof dryRun !== 'boolean') throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'dryRun must be a boolean')
      if (typeof runId === 'string' && runId.trim() !== '') {
        const run = scoped(runOrThrow(runId), sessionId)
        return archiveRunSessions(run, dryRun)
      }
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        throw new WorkflowServiceError(
          'WORKFLOW_BAD_REQUEST',
          'sessionId is required when sweeping every settled run of a session',
        )
      }
      const inventory = await journal.pruneRuns({
        dryRun: true,
        sessionId: sessionId.trim(),
        protectedRunIds: [...activeRuns.keys()],
      })
      const seen = new Set()
      const runs = []
      let archivedCount = 0
      for (const item of inventory.runs ?? []) {
        const run = journal.getRun(item.runId)
        if (run === undefined || activeRuns.has(run.id) || !TERMINAL.has(run.status)) continue
        const result = await archiveRunSessions(run, dryRun, seen)
        if (result.skipped === undefined) archivedCount += 1
        runs.push(result)
      }
      return {
        dryRun,
        runId: null,
        sessionId: sessionId.trim(),
        matchedCount: runs.length,
        archivedCount: dryRun ? 0 : archivedCount,
        runs,
      }
    },

    /** Remove one settled run and its journal rows. */
    async deleteRun({ runId, sessionId } = {}) {
      const run = scoped(runOrThrow(runId), sessionId)
      if (activeRuns.has(run.id) || RUNNING.has(run.status)) {
        throw new WorkflowServiceError('WORKFLOW_RUNNING', `run \`${run.id}\` is still running`)
      }
      const archive = await archiveRunSessions(run, false)
      // Archiving awaits the host. A resume may have reopened the row meanwhile,
      // so the status is re-checked immediately before the delete.
      const latest = runOrThrow(run.id)
      if (activeRuns.has(run.id) || RUNNING.has(latest.status)) {
        throw new WorkflowServiceError('WORKFLOW_RUNNING', `run \`${run.id}\` is ${latest.status}`)
      }
      const conditional = typeof journal.deleteRunIfSettled === 'function'
      const deleted = conditional
        ? journal.deleteRunIfSettled(run.id)
        : journal.deleteRun(run.id)
      return {
        runId: run.id,
        deleted: Boolean(deleted),
        archive,
        // Without a conditional delete, the status re-check and the DELETE are
        // two statements: a resume starting between them is not prevented here.
        ...(conditional ? {} : { conditionalDelete: false, raceNote: 'status rechecked immediately before an unconditional journal.deleteRun' }),
      }
    },

    /**
     * Remove old finished runs in bulk.
     *
     * `deleteRun` removes one run at a time, which does not help a journal
     * that has accumulated hundreds of finished runs over months. This is the
     * bulk reclaim: it removes the journal rows, their children and their
     * artifact snapshots, but only for runs that are genuinely finished.
     *
     * The contract is deliberately conservative:
     *
     * - `dryRun` defaults to `true`. The default call reports what *would*
     *   be removed and deletes nothing.
     * - A run that is `pending` or `running`, or that the host still holds
     *   open, is never removed and is counted in `skippedActiveCount`.
     * - `statuses` naming a non-terminal status is rejected, never silently
     *   widened.
     * - `maxDelete` caps how many runs one call may remove.
     *
     * @param {object} [options]
     * @param {boolean} [options.dryRun=true]
     * @param {number} [options.olderThanMs]
     * @param {string[]} [options.statuses]
     * @param {number} [options.maxDelete]
     * @param {string} [options.sessionId]
     * @returns {Promise<object>}
     */
    async pruneRuns({ dryRun = true, olderThanMs, statuses, maxDelete, sessionId } = {}) {
      if (typeof dryRun !== 'boolean') {
        throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'dryRun must be a boolean')
      }
      if (journal.pruneRuns === undefined) {
        throw new WorkflowServiceError('WORKFLOW_UNAVAILABLE', 'pruning is not available in this composition')
      }
      const scope = {
        ...(olderThanMs === undefined ? {} : { olderThanMs }),
        ...(statuses === undefined ? {} : { statuses }),
        ...(typeof sessionId === 'string' && sessionId.trim() !== '' ? { sessionId: sessionId.trim() } : {}),
      }
      const shape = (result, archives) => ({
        dryRun: result.dryRun === true,
        ...(archives === undefined ? {} : { archives }),
        matchedCount: Number(result.matchedCount ?? 0),
        deletedCount: Number(result.deletedCount ?? 0),
        skippedActiveCount: Number(result.skippedActiveCount ?? 0),
        runs: Array.isArray(result.runs) ? result.runs : [],
        ...(Array.isArray(result.skippedRuns) ? { skippedRuns: result.skippedRuns } : {}),
        ...(typeof result.freedBytes === 'number' ? { freedBytes: result.freedBytes } : {}),
      })
      try {
        const preview = await journal.pruneRuns({
          dryRun: true,
          ...scope,
          ...(maxDelete === undefined ? {} : { maxDelete }),
          protectedRunIds: [...activeRuns.keys()],
        })
        if (dryRun === true) return shape(preview)

        // Inventory without the cap: every settled run the preview did not
        // select must stay, because this call did not archive its sessions.
        const inventory = await journal.pruneRuns({ dryRun: true, ...scope, protectedRunIds: [...activeRuns.keys()] })
        const keep = new Set(activeRuns.keys())
        const selected = new Set((preview.runs ?? []).map((item) => item.runId))
        for (const item of inventory.runs ?? []) if (!selected.has(item.runId)) keep.add(item.runId)

        const seen = new Set()
        const archives = []
        for (const item of preview.runs ?? []) {
          const run = journal.getRun(item.runId)
          if (run === undefined) { keep.add(item.runId); continue }
          archives.push(await archiveRunSessions(run, false, seen))
          const latest = journal.getRun(item.runId)
          // A run reopened while its sessions were archived must keep its row;
          // the next call decides again.
          if (!latest || activeRuns.has(item.runId) || !TERMINAL.has(latest.status)) keep.add(item.runId)
        }

        // A run settled while the archives ran was never archived here, so
        // protect everything this call did not select, including new rows.
        const late = await journal.pruneRuns({ dryRun: true, ...scope, protectedRunIds: [...keep] })
        for (const item of late.runs ?? []) if (!selected.has(item.runId)) keep.add(item.runId)

        const result = await journal.pruneRuns({
          dryRun: false,
          ...scope,
          ...(maxDelete === undefined ? {} : { maxDelete }),
          protectedRunIds: [...keep],
        })
        return shape(result, archives)
      } catch (error) {
        if (error instanceof WorkflowServiceError) throw error
        throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', messageOf(error))
      }
    },

    /** Whether a session auto-approves the next workflow execution. */
    async getSessionPolicy({ sessionId } = {}) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'sessionId is required')
      }
      const autoApprove = sessionPolicy?.get === undefined ? false : Boolean(await sessionPolicy.get(sessionId.trim()))
      return { sessionId: sessionId.trim(), autoApprove }
    },

    /** Set (or clear) the session's workflow auto-execution policy. */
    async setSessionPolicy({ sessionId, autoApprove } = {}) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'sessionId is required')
      }
      if (typeof autoApprove !== 'boolean') {
        throw new WorkflowServiceError('WORKFLOW_BAD_REQUEST', 'autoApprove must be a boolean')
      }
      if (sessionPolicy?.set === undefined) {
        throw new WorkflowServiceError('WORKFLOW_UNAVAILABLE', 'session policy is not available in this composition')
      }
      const value = Boolean(await sessionPolicy.set(sessionId.trim(), autoApprove))
      return { sessionId: sessionId.trim(), autoApprove: value }
    },
  }

  return service
}
