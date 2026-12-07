/**
 * Parent questions raised by a running workflow's subagents.
 *
 * The child asks through `ask_parent_session`; the parent answers through
 * `/reply` or the sidebar. This module is the single owner of the in-process
 * waiters and of every state transition:
 *
 * 1. **Journal first, waiter second, delivery third.** A question is persisted
 *    before it can be answered, the waiter is registered before the parent is
 *    woken, and the wake itself is a detached task. A fast parent reply
 *    therefore always finds a waiter; it never races a half-built promise.
 * 2. **One waiter per request.** A duplicate request id is rejected instead of
 *    silently replacing the first waiter.
 * 3. **No dangling promise.** Disposal, run cancellation, child cancellation,
 *    an abort signal, a timeout, or a refused wake all settle the waiter.
 * 4. **A late failure never rewrites a settled question.** Once the parent has
 *    answered and the journal CAS committed, a wake that lands afterwards is
 *    ignored: the answer is the authority.
 * 5. **No unhandled rejection.** Every detached task ends in a `catch`, and
 *    every public method reports a result object instead of throwing.
 *
 * @module dsh-workflow-zcode/engine/question-coordinator
 */

const DEFAULT_WAKE_TIMEOUT_MS = 30 * 60_000
const DEFAULT_REASON = 'cancelled'

/** The uniform failure shape every public method reports. */
const failure = (code, message, extra = {}) => ({ ok: false, reason: code, error: { code, message }, ...extra })
const trimmed = (value) => (typeof value === 'string' ? value.trim() : '')
const codeOf = (entry) => (entry !== null && typeof entry === 'object' && typeof entry.code === 'string' ? entry.code : '')
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/** Normalise `{ok, value}` / `undefined` / thrown errors from one journal call. */
async function settleJournalCall(call) {
  try {
    const value = await call()
    if (value === undefined || value === null) return { ok: false, reason: 'not_pending' }
    if (value !== null && typeof value === 'object' && value.ok === false) return value
    return { ok: true, value }
  } catch (error) {
    return { ok: false, reason: codeOf(error) || 'journal_failed', error }
  }
}

/**
 * Create the per-run question coordinator.
 *
 * @param {object} input
 * @param {object} input.journal durable question rows and their events
 * @param {(row: object) => Promise<{ delivered?: boolean, reason?: string }>} [input.wakeup]
 *   the parent-wakeup seam; `delivered: false` or a thrown error refuses the
 *   question, while `delivered: true` means the parent was actually reached — a
 *   later persistence warning is not a delivery failure.
 * @param {number} [input.wakeTimeoutMs] how long a delivered question may wait
 *   before it is cancelled; `0` disables that guard
 * @returns {QuestionCoordinator}
 */
export function createQuestionCoordinator({ journal, wakeup, wakeTimeoutMs = DEFAULT_WAKE_TIMEOUT_MS } = {}) {
  if (journal === null || typeof journal !== 'object') {
    throw new TypeError('a question coordinator needs a journal')
  }
  for (const method of ['createQuestion', 'getQuestion', 'answerQuestion', 'cancelQuestion']) {
    if (typeof journal[method] !== 'function') {
      throw new TypeError(`the journal must implement ${method} for the question coordinator`)
    }
  }
  const hasWake = typeof wakeup?.question === 'function'
  if (wakeup !== undefined && wakeup !== null && !hasWake) {
    throw new TypeError('the wakeup seam must expose an async question(row) when supplied')
  }
  const timeoutLimit = Number.isFinite(wakeTimeoutMs) && wakeTimeoutMs > 0 ? Math.floor(wakeTimeoutMs) : 0

  /** requestId → live waiter; the single process-local authority for `pending`. */
  const waiters = new Map()
  /** runId → Set<requestId>, so cancelling a run never scans the journal. */
  const byRun = new Map()
  /** runId → childSessionId → Set<requestId>, for `cancelChild`. */
  const byChild = new Map()
  /**
   * Runs and children whose teardown already happened, stamped with a monotone
   * sequence.
   *
   * A teardown can land in the window between `createQuestion` and waiter
   * registration; comparing its stamp with the ask's start stamp makes that
   * late `ask` fail, while a NEW ask after a resume (a higher stamp) is not
   * blocked by the previous attempt's teardown.
   */
  const cancelledRuns = new Map()
  const cancelledChildren = new Map()
  let clock = 0
  const nextSeq = () => {
    clock += 1
    return clock
  }
  const childKey = (runId, childSessionId) => `${runId}\u0000${childSessionId}`

  let disposed = false
  let disposePromise

  const dropFromIndex = (waiter) => {
    const ids = byRun.get(waiter.runId)
    if (ids !== undefined) {
      ids.delete(waiter.requestId)
      if (ids.size === 0) byRun.delete(waiter.runId)
    }
    const children = byChild.get(waiter.runId)
    if (children === undefined) return
    const childIds = children.get(waiter.childSessionId)
    if (childIds !== undefined) {
      childIds.delete(waiter.requestId)
      if (childIds.size === 0) children.delete(waiter.childSessionId)
    }
    if (children.size === 0) byChild.delete(waiter.runId)
  }

  /**
   * Settle one waiter exactly once and report whether this call did it.
   *
   * Every listener/timer is released here, which is what keeps `close()`
   * idempotent and an abort signal from leaking listeners.
   */
  const settleWaiter = (waiter, outcome) => {
    if (waiter.settled === true) return false
    waiter.settled = true
    if (waiter.timeout !== undefined) clearTimeout(waiter.timeout)
    waiter.timeout = undefined
    for (const detach of waiter.detaches.splice(0)) {
      try {
        detach()
      } catch {
        // best effort: an unremovable listener still fires at most once
      }
    }
    waiters.delete(waiter.requestId)
    dropFromIndex(waiter)
    waiter.resolve(outcome)
    return true
  }

  /** Watch one cancellation signal for one waiter. */
  const watchSignal = (waiter, signal, onAbort) => {
    if (signal === null || signal === undefined || typeof signal.addEventListener !== 'function') return
    if (signal.aborted === true) {
      // Defer: `ask` must finish assembling the waiter before it can settle.
      queueMicrotask(onAbort)
      return
    }
    const handler = () => onAbort()
    try {
      signal.addEventListener('abort', handler, { once: true })
    } catch {
      return
    }
    waiter.detaches.push(() => {
      try {
        signal.removeEventListener('abort', handler)
      } catch {
        // a signal that refuses removal is still single-fire
      }
    })
  }

  const scheduleTimeout = (waiter) => {
    if (timeoutLimit === 0) return
    const timer = setTimeout(() => {
      void cancelOne(waiter.requestId, 'timed_out', `the parent did not answer within ${timeoutLimit}ms`)
    }, timeoutLimit)
    // A question that outlives the process must not pin it open.
    timer.unref?.()
    waiter.timeout = timer
  }

  /**
   * Cancel one live waiter and its journal row.
   *
   * The in-process waiter is settled BEFORE the durable write, so the child is
   * released immediately; the write is best effort because a journal that
   * cannot be reached must not keep a subagent waiting forever.
   */
  async function cancelOne(requestId, reasonText, message) {
    const waiter = waiters.get(requestId)
    if (waiter === undefined) return { ok: false, reason: 'no_waiter' }
    if (!settleWaiter(waiter, { ok: false, requestId, error: { code: reasonText, message } })) {
      return { ok: false, reason: 'no_waiter' }
    }
    const settled = await settleJournalCall(() => journal.cancelQuestion(requestId, waiter.runId, reasonText))
    return settled.ok ? { ok: true, question: settled.value } : { ok: false, reason: settled.reason }
  }

  /** Wake the parent once; a definite refusal cancels, a delivery never does. */
  const deliver = (waiter) => {
    if (!hasWake) {
      // No parent-wakeup composition: the question stays answerable through the
      // sidebar, but nobody is actively pinged.
      return
    }
    void (async () => {
      let outcome
      try {
        outcome = await wakeup.question(waiter.row)
      } catch (error) {
        outcome = { delivered: false, reason: messageOf(error) }
      }
      if (outcome !== null && typeof outcome === 'object' && outcome.delivered === true) {
        waiter.delivered = true
        return
      }
      // A refusal that lands after the answer/cancel already settled the waiter
      // must not touch the row: the parent's answer is the authority.
      if (waiter.settled === true) return
      const reasonText = trimmed(outcome?.reason) === ''
        ? 'the parent session could not be woken'
        : outcome.reason
      await cancelOne(waiter.requestId, 'wakeup_delivery_failed', reasonText)
    })().catch(() => {
      // `cancelOne` settles the waiter itself; swallowing here keeps the
      // detached task from ever becoming an unhandled rejection.
    })
  }

  /**
   * Raise one parent-facing question and wait for the answer.
   *
   * Resolves `{ok:true, requestId, answer, answeredBy}` or
   * `{ok:false, requestId?, error:{code, message}}`; it never rejects and never
   * leaves a waiter behind.
   *
   * @param {object} input
   * @param {string} input.runId
   * @param {string} input.parentSessionId
   * @param {string} input.actorSiteId
   * @param {number} input.actorOrdinal
   * @param {string} [input.actorName]
   * @param {string} input.childSessionId
   * @param {string} input.question
   * @param {string} [input.context]
   * @param {string[]} [input.options]
   * @param {AbortSignal} [input.signal] the tool call's own signal
   * @param {AbortSignal} [input.runSignal] the workflow run's signal
   * @returns {Promise<object>}
   */
  async function ask({
    runId, parentSessionId, actorSiteId, actorOrdinal, actorName, childSessionId,
    question, context, options, signal, runSignal,
  } = {}) {
    if (disposed) return failure('coordinator_closed', 'this workflow run can no longer ask the parent session')
    if (typeof runId !== 'string' || runId.trim() === '') return failure('invalid_question', 'runId is required')
    if (trimmed(parentSessionId) === '') return failure('invalid_question', 'parentSessionId is required')
    if (trimmed(childSessionId) === '') return failure('invalid_question', 'the asking subagent session is unknown')
    if (typeof actorSiteId !== 'string' || actorSiteId === '') {
      return failure('invalid_question', 'the asking actor identity is unknown')
    }
    if (!Number.isSafeInteger(actorOrdinal) || actorOrdinal < 0) {
      return failure('invalid_question', 'the asking actor ordinal is unknown')
    }
    const prompt = trimmed(question)
    if (prompt === '') return failure('invalid_question', 'question must be a non-empty string')
    if (context !== undefined && context !== null && trimmed(context) === '') {
      return failure('invalid_question', 'context must be a non-empty string when supplied')
    }
    let choices
    if (options !== undefined && options !== null) {
      if (!Array.isArray(options)) return failure('invalid_question', 'options must be an array of strings')
      choices = []
      for (const entry of options) {
        if (typeof entry !== 'string' || entry.trim() === '') {
          return failure('invalid_question', 'every option must be a non-empty string')
        }
        choices.push(entry)
      }
    }
    if (signal?.aborted === true) return failure('aborted', 'the question was aborted before it reached the parent')

    // The stamp is taken BEFORE the durable insert: a teardown that commits
    // while this ask is in flight gets a later stamp and is caught below, while
    // a teardown from an earlier attempt (or before a resume) is older and does
    // not block this question.
    const startedSeq = nextSeq()
    const requestId = `qst_${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`
    let created
    try {
      created = await journal.createQuestion({
        requestId,
        runId,
        parentSessionId,
        actorSiteId,
        actorOrdinal,
        ...(trimmed(actorName) === '' ? {} : { actorName }),
        childSessionId,
        question: prompt,
        ...(trimmed(context) === '' ? {} : { context }),
        ...(choices === undefined ? {} : { options: choices }),
      })
    } catch (error) {
      return failure(codeOf(error) || 'question_not_recorded', messageOf(error))
    }
    if (created === undefined || created === null) {
      return failure('question_not_recorded', 'the journal refused to record the question')
    }
    // `createQuestion` may resolve as a microtask; a `close()` that landed
    // meanwhile must not leave a durable pending row nobody owns.
    if (disposed) {
      await settleJournalCall(() => journal.cancelQuestion(requestId, runId, 'coordinator_closed'))
      return { ok: false, requestId, error: { code: 'coordinator_closed', message: 'the workflow run ended while the question was being recorded' } }
    }
    const runCancelledAt = cancelledRuns.get(runId)
    if (runCancelledAt !== undefined && runCancelledAt >= startedSeq) {
      await settleJournalCall(() => journal.cancelQuestion(requestId, runId, 'run_cancelled'))
      return { ok: false, requestId, error: { code: 'run_cancelled', message: 'the workflow run ended while the question was being recorded' } }
    }
    const childCancelledAt = cancelledChildren.get(childKey(runId, childSessionId))
    if (childCancelledAt !== undefined && childCancelledAt >= startedSeq) {
      await settleJournalCall(() => journal.cancelQuestion(requestId, runId, 'child_cancelled'))
      return { ok: false, requestId, error: { code: 'child_cancelled', message: 'the subagent stopped while its question was being recorded' } }
    }
    if (waiters.has(requestId)) {
      await settleJournalCall(() => journal.cancelQuestion(requestId, runId, 'duplicate_request'))
      return { ok: false, requestId, error: { code: 'duplicate_request', message: 'this question is already in flight' } }
    }

    let resolve
    const outcome = new Promise((settle) => { resolve = settle })
    const waiter = {
      requestId,
      runId,
      parentSessionId,
      childSessionId,
      row: created,
      settled: false,
      delivered: false,
      timeout: undefined,
      detaches: [],
      resolve,
    }
    // Register SYNCHRONOUSLY inside this tick: any reply that arrives from the
    // wake below is guaranteed to find a waiter.
    waiters.set(requestId, waiter)
    let ids = byRun.get(runId)
    if (ids === undefined) { ids = new Set(); byRun.set(runId, ids) }
    ids.add(requestId)
    let children = byChild.get(runId)
    if (children === undefined) { children = new Map(); byChild.set(runId, children) }
    let childIds = children.get(childSessionId)
    if (childIds === undefined) { childIds = new Set(); children.set(childSessionId, childIds) }
    childIds.add(requestId)

    watchSignal(waiter, signal, () => { void cancelOne(requestId, 'aborted', 'the caller abort signal fired') })
    watchSignal(waiter, runSignal, () => { void cancelOne(requestId, 'run_cancelled', 'the workflow run ended') })
    scheduleTimeout(waiter)
    // The window between `createQuestion` and the registration above is real: a
    // run teardown can sweep the row first. Re-read the durable state so the
    // child is released now instead of waiting on a question nobody can answer.
    if (typeof journal.getQuestion === 'function') {
      let current
      try {
        current = journal.getQuestion(requestId)
      } catch {
        current = undefined
      }
      if (current !== undefined && current !== null && typeof current.then !== 'function') {
        if (current.status !== 'pending') {
          settleWaiter(waiter, {
            ok: false,
            requestId,
            error: {
              code: current.status === 'cancelled' ? 'run_cancelled' : 'question_settled',
              message: 'the question was settled before its waiter was registered',
            },
          })
          return outcome
        }
      }
    }
    deliver(waiter)
    return outcome
  }

  /**
   * Answer one pending question.
   *
   * Returns synchronously so a `/reply` handler gets an immediate verdict. The
   * durable CAS is the authority on that verdict: the current journal API is
   * synchronous, so its result is already known when this returns, and a losing
   * CAS reports `reply_mismatch` instead of a false success. A future async
   * journal still works — the answer is reconciled in a detached task — but a
   * caller that needs a durable guarantee must then await `reply`.
   *
   * Only the run's own parent session may answer: a subagent session that
   * somehow shares this run must not impersonate the parent.
   *
   * @returns {{ok:true,question:object}|{ok:false,reason:string}}
   */
  function reply({ runId, requestId, sessionId, answer, answeredBy = 'user' } = {}) {
    if (trimmed(requestId) === '') return failure('not_found', 'requestId is required')
    const waiter = waiters.get(requestId)
    if (waiter === undefined) return failure('no_waiter', 'this question is no longer waiting for an answer')
    if (waiter.runId !== runId) return failure('wrong_run', 'this question belongs to a different workflow run')
    if (waiter.parentSessionId !== sessionId) {
      return failure('parent_mismatch', 'only the session that owns this workflow run may answer its questions')
    }
    if (disposed) return failure('coordinator_not_ready', 'this workflow run is no longer answering questions')
    if (waiter.settled === true) return failure('not_pending', 'this question already settled')
    const answerText = trimmed(answer)
    if (answerText === '') return failure('invalid_answer', 'answer must be a non-empty string')
    const by = trimmed(answeredBy)
    if (by === '') return failure('invalid_answer', 'answeredBy must be a non-empty string')

    let durable
    try {
      durable = journal.answerQuestion(requestId, runId, answerText, by)
    } catch (error) {
      // A journal that throws is a definite refusal: release the child instead
      // of leaving it parked.
      settleWaiter(waiter, {
        ok: false,
        requestId,
        error: { code: 'reply_mismatch', message: messageOf(error) },
      })
      return failure('reply_mismatch', messageOf(error))
    }

    if (durable !== null && typeof durable === 'object' && typeof durable.then === 'function') {
      // Async journal (not this build's API): keep the immediate optimistic
      // verdict and reconcile the real durability in a detached task.
      void Promise.resolve(durable).then(
        (row) => {
          if (row === undefined || row === null) {
            if (waiter.settled === true) return
            settleWaiter(waiter, {
              ok: false,
              requestId,
              error: { code: 'reply_mismatch', message: 'the question could not be answered because its run is no longer running' },
            })
            return
          }
          waiter.row = row
          settleWaiter(waiter, { ok: true, requestId, answer: answerText, answeredBy: by })
        },
        () => {
          if (waiter.settled === true) return
          settleWaiter(waiter, {
            ok: false,
            requestId,
            error: { code: 'reply_mismatch', message: 'the answer could not be recorded' },
          })
        },
      ).catch(() => {})
      return { ok: true, question: { ...waiter.row, status: 'answered', answer: answerText, answeredBy: by } }
    }

    if (durable === undefined || durable === null) {
      // Another writer settled the row first (or the run stopped): the answer
      // was NOT recorded, so the caller must not report success.
      settleWaiter(waiter, {
        ok: false,
        requestId,
        error: { code: 'reply_mismatch', message: 'the question could not be answered because its run is no longer running' },
      })
      return failure('reply_mismatch', 'the question could not be answered because its run is no longer running')
    }
    waiter.row = durable
    settleWaiter(waiter, { ok: true, requestId, answer: answerText, answeredBy: by })
    return { ok: true, question: durable }
  }

  /**
   * Cancel every question of one run (run end, abort, archive or resume).
   *
   * @param {string} runId
   * @param {string} [reason]
   * @returns {Promise<{ok:boolean, cancelled:object[], reason?:string}>}
   */
  async function cancelRun(runId, reason = DEFAULT_REASON) {
    if (trimmed(runId) === '') return { ok: false, cancelled: [], reason: 'invalid_run' }
    const reasonText = trimmed(reason) === '' ? DEFAULT_REASON : reason
    // Stamped before the scan: an `ask` that is still awaiting `createQuestion`
    // must fail instead of delivering a question for a run that already ended.
    cancelledRuns.set(runId, nextSeq())
    const cancelled = []
    for (const requestId of [...(byRun.get(runId) ?? [])]) {
      const waiter = waiters.get(requestId)
      if (waiter === undefined) continue
      settleWaiter(waiter, { ok: false, requestId, error: { code: 'run_cancelled', message: 'the workflow run ended' } })
      const settled = await settleJournalCall(() => journal.cancelQuestion(requestId, runId, reasonText))
      if (settled.ok) cancelled.push(settled.value)
    }
    // Rows a crashed process left pending are swept durably as well, in one
    // statement, so a resumed run never inherits a live-looking question.
    if (typeof journal.cancelPendingQuestions === 'function') {
      try {
        const swept = await journal.cancelPendingQuestions(runId, reasonText)
        if (Array.isArray(swept)) cancelled.push(...swept)
      } catch {
        // a failed sweep must not fail run teardown
      }
    }
    return { ok: true, cancelled }
  }

  /**
   * Cancel the questions of one child session (actor dispose/close failure).
   *
   * @param {string} runId
   * @param {string} childSessionId
   * @param {string} [reason]
   * @returns {Promise<{ok:boolean, cancelled:object[], reason?:string}>}
   */
  async function cancelChild(runId, childSessionId, reason = DEFAULT_REASON) {
    if (trimmed(runId) === '') return { ok: false, cancelled: [], reason: 'invalid_run' }
    if (trimmed(childSessionId) === '') return { ok: false, cancelled: [], reason: 'invalid_child' }
    const reasonText = trimmed(reason) === '' ? DEFAULT_REASON : reason
    cancelledChildren.set(childKey(runId, childSessionId), nextSeq())
    const cancelled = []
    for (const requestId of [...(byChild.get(runId)?.get(childSessionId) ?? [])]) {
      const waiter = waiters.get(requestId)
      if (waiter === undefined) continue
      settleWaiter(waiter, { ok: false, requestId, error: { code: 'child_cancelled', message: 'the subagent stopped waiting' } })
      const settled = await settleJournalCall(() => journal.cancelQuestion(requestId, runId, reasonText))
      if (settled.ok) cancelled.push(settled.value)
    }
    return { ok: true, cancelled }
  }

  /** The live row of one pending question, or a typed miss. */
  function getPending(requestId) {
    const waiter = waiters.get(requestId)
    if (waiter === undefined) return failure('not_found', 'no question is waiting under that id')
    return { ok: true, question: { ...waiter.row, status: 'pending' } }
  }

  /** Every live waiter of one run, for diagnostics and the panel. */
  function listPending(runId) {
    return [...(byRun.get(runId) ?? [])]
      .map((requestId) => waiters.get(requestId))
      .filter((waiter) => waiter !== undefined)
      .map((waiter) => ({ ...waiter.row, status: 'pending', delivered: waiter.delivered === true }))
  }

  /** How many questions this coordinator currently holds. */
  function size() {
    return waiters.size
  }

  /**
   * Settle every live waiter, durably cancel each question, and forget the
   * indices. Idempotent and safe to call from any teardown path.
   *
   * @returns {Promise<void>}
   */
  function close() {
    if (disposePromise !== undefined) return disposePromise
    disposed = true
    const pending = [...waiters.values()]
    disposePromise = (async () => {
      for (const waiter of pending) {
        settleWaiter(waiter, {
          ok: false,
          requestId: waiter.requestId,
          error: { code: 'coordinator_closed', message: 'the workflow run ended before the parent answered' },
        })
        await settleJournalCall(() => journal.cancelQuestion(waiter.requestId, waiter.runId, 'run_ended'))
      }
      waiters.clear()
      byRun.clear()
      byChild.clear()
      cancelledRuns.clear()
      cancelledChildren.clear()
      clock = 0
    })().catch(() => {})
    return disposePromise
  }

  return { ask, reply, cancelRun, cancelChild, getPending, listPending, size, close, dispose: close }
}

/**
 * @typedef {ReturnType<typeof createQuestionCoordinator>} QuestionCoordinator
 */
