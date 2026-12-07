/**
 * Parent-session wakeup: the only place that turns a workflow event into a
 * message on the session that owns the run.
 *
 * Two very different notifications share this seam:
 *
 * - `question(row)` pings the parent while a subagent waits for an answer. The
 *   parent must be nudged exactly once, and a refusal is a real cancellation:
 *   the coordinator treats `delivered: false` as "nobody will ever answer".
 * - `settlement(input)` reports that a run reached a terminal state. It is
 *   exactly-once per attempt, never blocks a run, and never rejects: a failed
 *   notification is recorded, not thrown into the engine.
 *
 * The rules that keep this safe, in order of importance:
 *
 * 1. **Archived is dead.** A parent session in the Workspace registry's global
 *    archive set is never woken and never unarchived here. The check runs
 *    before activation, after it (cold activation can span seconds), and again
 *    immediately before the message is admitted, so an archive that lands in
 *    any of those windows still refuses the delivery.
 * 2. **No invented sessions.** A live Agent is used directly. A cold parent is
 *    resolved only through `sessionController.resolveAgent`, which refuses to
 *    create a Session and returns a stable failure. This module never calls
 *    `agents.resume`/`agents.create`, so a stale or archived id can never
 *    materialise a new conversation.
 * 3. **Graceful degradation.** Without a Workspace registry the live-Agent
 *    fallback is allowed (there is no archive set to consult), and without a
 *    Session controller only an already-live parent can be reached. A missing
 *    service is a refusal reason, not a crash.
 * 4. **The send is the boundary.** `followup`/`steer` returns synchronously
 *    after inbox admission, so once it returns the message IS delivered. The
 *    best-effort `sessions.flush` afterwards can fail; that is a durability
 *    warning (`reason: 'flush-failed'`), never an undelivery and never a reason
 *    to send twice.
 * 5. **Exactly one settlement per attempt.** The idempotency claim is taken
 *    synchronously before the first `await`, keyed by run and attempt
 *    (`attemptId`, else `resumeCount`, else a single unlabelled attempt), so a
 *    resumed run can notify again while the same attempt can not.
 * 6. **No exceptions escape.** Delivery is a notification: every failure is
 *    journaled as `parent-wakeup-failed` and reported as a value.
 *
 * @module dsh-workflow-zcode/engine/parent-wakeup
 */

import { randomUUID } from 'node:crypto'

/** Journal event types this seam writes. */
export const WAKEUP_EVENT = Object.freeze({
  delivered: 'parent-wakeup-delivered',
  skipped: 'parent-wakeup-skipped',
  failed: 'parent-wakeup-failed',
})

/** Delivery modes accepted by the coordinator factory. */
export const QUESTION_DELIVERY = Object.freeze({ followup: 'followup', steer: 'steer' })

/** Hard ceiling for one notification body. */
export const WAKEUP_TEXT_LIMIT = 2_000
/** Ceiling for one field before the body itself is bounded. */
const FIELD_LIMIT = 400
/** Ceiling for the model-visible `value` / `error` preview. */
const PREVIEW_LIMIT = 500
/** How many artifacts one notification lists. */
export const WAKEUP_ARTIFACT_LIMIT = 5
/** `ContextForm.notice.summary` bound enforced by the Host's prompt assembler. */
export const WAKEUP_SUMMARY_LIMIT = 120
/** The model-facing tool that answers a workflow question. */
export const DEFAULT_REPLY_TOOL = 'reply_zcode_workflow'

/** Cancellation texts that mean the parent itself is gone, not just the run. */
const STOP_REASONS = [
  'the owning session was stopped',
  'the host unloaded the workflow plugin',
  'the host unloaded',
  'parent-session-stopped',
  'host-unloaded',
]

/** Coerce anything into a single line of text. */
function oneLine(value) {
  if (value === undefined || value === null) return ''
  return String(value).replace(/\s+/gu, ' ').trim()
}

/** Clip one value, marking the cut so a reader never mistakes it for the whole. */
export function clip(value, limit) {
  const text = oneLine(value)
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1))}…`
}

/** Clip a field for the body. */
const field = (value) => clip(value, FIELD_LIMIT)

/** JSON preview that never throws on a cycle or a BigInt. */
export function preview(value) {
  if (value === undefined) return ''
  if (typeof value === 'string') return clip(value, PREVIEW_LIMIT)
  try {
    return clip(JSON.stringify(value), PREVIEW_LIMIT)
  } catch {
    try {
      return clip(String(value), PREVIEW_LIMIT)
    } catch {
      return ''
    }
  }
}

/** Whether a cancellation cause names the parent rather than the run. */
export function isParentStopReason(reason) {
  if (reason === undefined || reason === null) return false
  const text = oneLine(typeof reason === 'object'
    ? [reason.kind, reason.message, reason.reason, reason.code].filter(Boolean).join(' ')
    : reason).toLowerCase()
  if (text === '') return false
  return STOP_REASONS.some((entry) => text.includes(entry))
    // A bare `{ kind: 'parent' }` or `{ kind: 'disposed' }` cause means the
    // ancestor went away; the run's own `{ kind: 'user' }` does not.
    || (typeof reason === 'object' && (reason.kind === 'parent' || reason.kind === 'disposed'))
}

/** A field list rendered as `label: value`, skipping empty ones. */
function linesOf(entries) {
  const lines = []
  for (const [label, raw, limit] of entries) {
    const text = limit === undefined ? field(raw) : clip(raw, limit)
    if (text !== '') lines.push(`${label}: ${text}`)
  }
  return lines
}

/** Bound the whole body once, after the caller's own field bounds. */
function bounded(lines) {
  return clip(lines.join('\n'), WAKEUP_TEXT_LIMIT)
}

/** The `ContextForm.notice` summary: one line, at most 120 characters. */
function noticeSummary(text) {
  const line = oneLine(text)
  if (line === '') return 'zcode-workflow notification'
  return line.length <= WAKEUP_SUMMARY_LIMIT
    ? line
    : `${line.slice(0, WAKEUP_SUMMARY_LIMIT - 1)}…`
}

/** A user message the Host can admit: the source kind is a producer tag, not a role. */
function userMessage(text, summary) {
  // The Host validates only that `source.kind` is a non-empty string
  // (`dsh-session` message replay), and `ContextForm` is a TypeScript-only
  // vocabulary: this plain-JS plugin neither registers a runtime schema nor
  // needs one. `form: 'notice'` requires `summary` ≤ 120, which
  // `noticeSummary` guarantees; an unknown producer kind falls through to the
  // generic rendering in the Web UI.
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'zcode-workflow', form: 'notice', summary: noticeSummary(summary) },
    // The Host's message identity is `id`; `time` is the conventional wall-clock
    // stamp its own child turns add, and harmless for consumers that ignore it.
    time: Date.now(),
  }
}

/** Read a service without assuming the ctx shape of one Host version. */
function service(ctx, name) {
  try {
    const direct = ctx?.[name]
    if (direct !== undefined && direct !== null) return direct
    return ctx?.get?.(name)
  } catch {
    return undefined
  }
}

/** Whether the session is in the workspace registry's global archive set. */
function archived(ctx, sessionId) {
  try {
    const registry = service(ctx, 'workspaceRegistry')
    const ids = registry?.archivedSessionIds
    if (ids === undefined || ids === null) return false
    return typeof ids.includes === 'function' && ids.includes(sessionId) === true
  } catch {
    // An unreadable registry must not be read as "archived"; the delivery path
    // still re-checks and the Host's own archive gate refuses the model step.
    return false
  }
}

/** Render the question text, including the exact protocol the parent must use. */
export function questionText(row, replyTool = DEFAULT_REPLY_TOOL) {
  const actor = row?.actorName !== undefined && row.actorName !== null && String(row.actorName) !== ''
    ? `${field(row.actorName)} (${field(row.actorSiteId)}@${row.actorOrdinal})`
    : `${field(row?.actorSiteId)}@${row?.actorOrdinal ?? '?'}`
  const lines = [
    '[zcode-workflow] A workflow subagent is waiting for an answer.',
    ...linesOf([
      ['run', row?.runId],
      ['workflow', row?.workflowId],
      ['question id', row?.requestId],
      ['parent session', row?.parentSessionId],
      ['asked by', actor],
      ['child session', row?.childSessionId],
    ]),
    '',
    'Question:',
    clip(row?.question, PREVIEW_LIMIT),
  ]
  const context = clip(row?.context, PREVIEW_LIMIT)
  if (context !== '') lines.push('', 'Context:', context)
  if (Array.isArray(row?.options) && row.options.length > 0) {
    lines.push('', 'Options:', ...row.options.slice(0, 8).map((option, index) => `${index + 1}. ${field(option)}`))
  }
  lines.push(
    '',
    `If the answer is already clear from this session's context, call ${replyTool}({ run_id, request_id, answer }) directly.`,
    `If it requires a human decision or missing preference, ask the user first and then call ${replyTool}({ run_id, request_id, answer }).`,
    'Do not invent a different argument name. The user may also answer this question directly in the workflow sidebar panel.',
  )
  return bounded(lines)
}

/** Render the settlement text with every field the caller supplied. */
export function settlementText(input) {
  const lines = [
    `[zcode-workflow] Workflow run ${field(input?.runId)} settled: ${field(input?.status)}.`,
    ...linesOf([
      ['workflow', input?.workflowId],
      ['run', input?.runId],
      ['status', input?.status],
      ['duration', durationText(input?.durationMs)],
      ['attempt', input?.attemptId],
      ['resume count', input?.resumeCount],
      ['parent session', input?.parentSessionId],
    ]),
  ]
  const reason = preview(input?.reason)
  if (reason !== '') lines.push(`reason: ${reason}`)
  const error = errorText(input?.error)
  if (error !== '') lines.push(`error: ${error}`)
  const value = preview(input?.value)
  if (value !== '') lines.push(`result: ${value}`)
  const artifacts = Array.isArray(input?.artifacts) ? input.artifacts : []
  if (artifacts.length > 0) {
    const shown = artifacts.slice(0, WAKEUP_ARTIFACT_LIMIT).map(artifactLabel)
    const more = artifacts.length - shown.length
    lines.push(`artifacts (${artifacts.length}): ${shown.join('; ')}${more > 0 ? `; … ${more} more not listed` : ''}`)
  }
  return bounded(lines)
}

/** `1.2s` / `3m 4s`; a missing duration is omitted, never invented. */
function durationText(durationMs) {
  const ms = Number(durationMs)
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1_000) return `${Math.round(ms)}ms`
  const seconds = ms / 1_000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m ${Math.round(seconds - minutes * 60)}s`
}

/** One artifact as `id (kind) title — sourcePath [primary]`. */
function artifactLabel(artifact) {
  if (artifact === null || typeof artifact !== 'object') return field(artifact)
  const id = field(artifact.artifactId ?? artifact.id ?? '?')
  const kind = field(artifact.kind ?? '')
  const title = field(artifact.title ?? artifact.description ?? '')
  const sourcePath = field(artifact.sourcePath ?? '')
  const primary = artifact.primary === true ? ' [primary]' : ''
  return `${id}${kind === '' ? '' : ` (${kind})`}${title === '' ? '' : ` — ${title}`}`
    + `${sourcePath === '' ? '' : ` — ${sourcePath}`}${primary}`
}

/** `code: message` for an error object, the plain message for an Error. */
function errorText(error) {
  if (error === undefined || error === null) return ''
  if (typeof error === 'string') return clip(error, PREVIEW_LIMIT)
  const message = clip(error.message ?? error.reason ?? '', PREVIEW_LIMIT)
  const code = clip(error.code ?? error.name ?? '', 60)
  if (message === '') return code === '' ? preview(error) : code
  return code === '' || message.startsWith(code) ? message : `${code}: ${message}`
}

/**
 * Build the parent wakeup seam.
 *
 * @param {object} options
 * @param {object} options.ctx the Host plugin context (`agents`, `sessions`,
 *   `workspaceRegistry`, `sessionController`, `logger` are read defensively)
 * @param {object} options.journal run journal (`appendEvent`, optional `getQuestion`)
 * @param {'followup'|'steer'} [options.questionDelivery='followup'] preferred
 *   inbox for a question; `steer` is used only when the parent is running
 * @param {string} [options.replyTool='reply_zcode_workflow'] answering tool named in the text
 * @param {(error: unknown) => void} [options.onError] observer for notification failures
 * @returns {{ question: Function, settlement: Function, close: Function, dispose: Function }}
 */
export function createParentWakeup({
  ctx,
  journal,
  questionDelivery = 'followup',
  replyTool = DEFAULT_REPLY_TOOL,
  onError,
} = {}) {
  if (journal === undefined || journal === null || typeof journal !== 'object') {
    throw new TypeError('createParentWakeup needs a journal')
  }
  const preferSteer = questionDelivery === QUESTION_DELIVERY.steer
  /** Settled attempt keys; claimed synchronously so a race cannot double-send. */
  const claimedAttempts = new Set()
  let closed = false

  const note = (message) => {
    try {
      ctx?.logger?.warn?.(message)
    } catch {
      // logging is never allowed to matter
    }
    try {
      onError?.(message)
    } catch {
      // an observer must not break delivery
    }
  }

  /** Record one wakeup event without letting a journal failure escape. */
  const record = (runId, type, payload) => {
    if (typeof runId !== 'string' || runId === '') return
    try {
      journal.appendEvent?.(runId, type, payload)
    } catch (error) {
      note(`parent-wakeup: could not journal ${type} for run ${runId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const skipped = (runId, kind, reason, extra = {}) => {
    const result = { delivered: false, reason }
    record(runId, WAKEUP_EVENT.skipped, { kind, reason, ...extra })
    return result
  }

  /**
   * Resolve a live parent without ever creating one.
   *
   * @returns {Promise<{agent?: object, error?: string}>}
   */
  const resolveParent = async (sessionId) => {
    const agents = service(ctx, 'agents')
    const live = agents?.get?.(sessionId)
    if (live !== undefined && live !== null) return { agent: live }
    const controller = service(ctx, 'sessionController')
    if (controller === undefined || controller === null || typeof controller.resolveAgent !== 'function') {
      return { error: 'parent-session-cold' }
    }
    try {
      const outcome = await controller.resolveAgent(sessionId)
      if (outcome !== null && typeof outcome === 'object') {
        if (outcome.agent !== undefined && outcome.agent !== null) return { agent: outcome.agent }
        const code = outcome.error?.code ?? 'session-resolution-failed'
        return { error: typeof code === 'string' && code !== '' ? code : 'session-resolution-failed' }
      }
      return { error: 'session-resolution-failed' }
    } catch (error) {
      return { error: error instanceof Error && typeof error.message === 'string' ? error.message : String(error) }
    }
  }

  /** Whether the question is still pending according to the durable row. */
  const questionPending = (requestId) => {
    if (typeof requestId !== 'string' || requestId === '' || typeof journal.getQuestion !== 'function') return true
    let row
    try {
      row = journal.getQuestion(requestId)
    } catch (error) {
      // An unreadable row is not proof that the question was answered: keep the
      // wakeup, which is the only thing that can still reach the parent.
      note(`parent-wakeup: could not re-read question ${requestId}: ${error instanceof Error ? error.message : String(error)}`)
      return true
    }
    if (row === undefined || row === null) return true
    return row.status === undefined || row.status === null || row.status === 'pending'
  }

  /** Admit one message and flush best effort; never throws. */
  const deliver = async (agent, sessionId, text, summary, mode, runId, kind, extra) => {
    let message
    try {
      message = userMessage(text, summary)
      if (mode === 'steer') agent.steer(message)
      else agent.followup(message)
    } catch (error) {
      const reason = error instanceof Error && typeof error.message === 'string' ? error.message : String(error)
      record(runId, WAKEUP_EVENT.failed, { kind, reason, mode, parentSessionId: sessionId, ...extra })
      return { delivered: false, reason: `delivery-failed: ${reason}` }
    }
    let flush = 'ok'
    try {
      const sessions = service(ctx, 'sessions')
      if (sessions !== undefined && sessions !== null && typeof sessions.flush === 'function') {
        await sessions.flush(agent.session)
      } else {
        flush = 'unavailable'
      }
    } catch (error) {
      // The inbox already accepted the message; a durability barrier failure is
      // a warning, not an undelivery and never a reason to repeat the send.
      flush = 'failed'
      note(`parent-wakeup: message for session ${sessionId} was admitted but not flushed: ${error instanceof Error ? error.message : String(error)}`)
    }
    record(runId, WAKEUP_EVENT.delivered, { kind, mode, parentSessionId: sessionId, messageId: message?.id, flush, ...extra })
    return flush === 'ok' ? { delivered: true } : { delivered: true, reason: `flush-${flush}` }
  }

  /**
   * Wake the parent for one pending question.
   *
   * @param {object} row the durable question row from `journal.createQuestion`
   * @returns {Promise<{delivered: boolean, reason?: string}>} a refusal is final
   */
  async function question(row) {
    try {
      if (closed) return { delivered: false, reason: 'host-unloaded' }
      const runId = typeof row?.runId === 'string' ? row.runId : ''
      const parentSessionId = typeof row?.parentSessionId === 'string' ? row.parentSessionId : ''
      if (runId === '' || parentSessionId === '') {
        return { delivered: false, reason: 'invalid-question-row' }
      }
      const extra = {
        requestId: typeof row?.requestId === 'string' ? row.requestId : undefined,
        childSessionId: typeof row?.childSessionId === 'string' ? row.childSessionId : undefined,
      }
      if (archived(ctx, parentSessionId)) {
        return skipped(runId, 'question', 'parent-archived', extra)
      }
      if (isParentStopReason(row?.cancelReason)) {
        return skipped(runId, 'question', 'parent-stopped', extra)
      }

      const resolved = await resolveParent(parentSessionId)
      // The cold path can take seconds: the world may have changed meanwhile.
      if (closed) return { delivered: false, reason: 'host-unloaded' }
      if (archived(ctx, parentSessionId)) return skipped(runId, 'question', 'parent-archived', extra)
      if (!questionPending(row?.requestId)) return skipped(runId, 'question', 'question-settled', extra)
      if (resolved.agent === undefined) return skipped(runId, 'question', resolved.error ?? 'parent-unavailable', extra)

      const agent = resolved.agent
      // Re-check immediately before admission: activation and the pending-row
      // read both awaited, and an archive can land in between.
      if (archived(ctx, parentSessionId)) return skipped(runId, 'question', 'parent-archived', extra)
      if (closed) return { delivered: false, reason: 'host-unloaded' }
      if (!questionPending(row?.requestId)) return skipped(runId, 'question', 'question-settled', extra)

      const mode = preferSteer && agent.status === 'running' ? 'steer' : 'followup'
      const text = questionText(row, replyTool)
      const summary = `workflow ${runId} asks: ${clip(row?.question, 80)}`
      return await deliver(agent, parentSessionId, text, summary, mode, runId, 'question', extra)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      note(`parent-wakeup: question wakeup failed: ${reason}`)
      return { delivered: false, reason: `wakeup-failed: ${reason}` }
    }
  }

  /**
   * Report one settled attempt to the parent session.
   *
   * Never rejects. The first call for a given `runId` + attempt claims the
   * notification; later calls (a duplicate settlement, a resumed host replaying
   * the same attempt) are skipped. A resumed attempt must carry a new
   * `attemptId`, or a `resumeCount` that differs.
   *
   * @param {object} input run outcome; see the module typings
   * @returns {Promise<{delivered: boolean, reason?: string}>}
   */
  async function settlement(input) {
    let claimedKey
    /** A skipped or refused attempt did not deliver: free it for a later call. */
    const releaseClaim = () => {
      if (claimedKey !== undefined) claimedAttempts.delete(claimedKey)
    }
    /** An outcome that did not deliver never consumes the attempt. */
    const finish = (outcome) => {
      if (outcome.delivered !== true) releaseClaim()
      return outcome
    }
    try {
      const runId = typeof input?.runId === 'string' ? input.runId : ''
      if (runId === '') return { delivered: false, reason: 'invalid-run' }
      const parentSessionId = typeof input?.parentSessionId === 'string' ? input.parentSessionId : ''
      if (parentSessionId === '') return skipped(runId, 'settlement', 'missing-parent-session', {})
      const attemptKey = settlementAttemptKey(input)
      const extra = {
        attemptId: typeof input?.attemptId === 'string' ? input.attemptId : undefined,
        resumeCount: Number.isFinite(Number(input?.resumeCount)) ? Number(input.resumeCount) : undefined,
        status: typeof input?.status === 'string' ? input.status : undefined,
      }

      // Claim BEFORE the first await: two concurrent settlements of one attempt
      // must not both deliver, and a delivered attempt is never sent twice.
      if (claimedAttempts.has(attemptKey)) return skipped(runId, 'settlement', 'duplicate', extra)
      if (closed) return { delivered: false, reason: 'host-unloaded' }
      if (isParentStopReason(input?.reason)) return skipped(runId, 'settlement', 'parent-stopped', extra)
      if (archived(ctx, parentSessionId)) return skipped(runId, 'settlement', 'parent-archived', extra)
      claimedAttempts.add(attemptKey)
      claimedKey = attemptKey

      const resolved = await resolveParent(parentSessionId)
      if (closed) return finish({ delivered: false, reason: 'host-unloaded' })
      if (archived(ctx, parentSessionId)) return finish(skipped(runId, 'settlement', 'parent-archived', extra))
      if (resolved.agent === undefined) {
        return finish(skipped(runId, 'settlement', resolved.error ?? 'parent-unavailable', extra))
      }

      // Always a follow-up: a settlement is new work after the run, never an
      // interjection into whatever the parent happens to be doing.
      const text = settlementText(input)
      const summary = `workflow ${runId} ${clip(input?.status, 40)}`
      const outcome = await deliver(resolved.agent, parentSessionId, text, summary, 'followup', runId, 'settlement', extra)
      // A delivered (even unflushed) message keeps the claim, which is the
      // exactly-once guarantee; a refused send releases it for one retry.
      return finish(outcome)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      note(`parent-wakeup: settlement notification failed: ${reason}`)
      releaseClaim()
      return { delivered: false, reason: `notification-failed: ${reason}` }
    }
  }

  /** Stop delivering (the Host unloaded this plugin). */
  function close() {
    closed = true
  }

  return { question, settlement, close, dispose: close }
}

/**
 * The idempotency key of one settlement attempt.
 *
 * The attempt identity is required for exactly-once delivery across resumes:
 * the same run resuming must wake the parent again, while one attempt must not
 * deliver twice. `attemptId` is the strong identity; `resumeCount` is the
 * durable fallback the journal already records.
 *
 * @param {object} input settlement input
 * @returns {string}
 */
export function settlementAttemptKey(input) {
  const runId = String(input?.runId ?? '')
  const attemptId = oneLine(input?.attemptId)
  const resumeCount = Number(input?.resumeCount)
  const resume = Number.isFinite(resumeCount) && resumeCount >= 0 ? String(Math.trunc(resumeCount)) : '-'
  // Both halves belong to the identity: a resume keeps `attemptId` (the run's
  // script/attempt is the same) but bumps `resumeCount`, and that bump is what
  // must produce a second notification rather than a silent duplicate.
  return `${runId}::attempt:${attemptId === '' ? 'unlabelled' : attemptId}::resume:${resume}`
}
