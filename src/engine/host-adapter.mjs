/**
 * The production adapters: the only file that knows DSH.
 *
 * Everything else in `src/engine/` is pure Node and dependency-injected, which
 * is why it can be tested without a harness. This module turns three Host
 * services into those injected interfaces:
 *
 * | adapter | Host services | what it must get right |
 * |---|---|---|
 * | child   | `ctx.subprocess` | Electron needs `ELECTRON_RUN_AS_NODE`, and stdio must be pipes |
 * | agent   | `ctx.agents`, `ctx.subagents`, session events | persistent session, persona as a system section, structured capture |
 * | exec    | `ctx.sandbox` + `ctx.sandboxPolicy` + `ctx.subprocess` | confine BEFORE spawn; never a shell |
 *
 * Four deliberate deviations from the original plan, each because the API it
 * assumed could not be verified in this build:
 *
 * 1. **No `tools.register(..., { when })`.** The conditional-registration option
 *    is not part of any contract this session could confirm, so the
 *    `structured_output` tool is registered once per child and validates against
 *    the *current* turn's schema when it is called. A stale capture is rejected
 *    there and the actor pool's repair loop handles it.
 * 2. **`followup` is preferred for a turn.** `subagents.sendMessage` gates on
 *    durable continuation state ("cannot be resumed"), which a child created
 *    through `agents.create` does not carry, so the live inbox is the correct
 *    door: `agent.followup(message)` then `await agent.whenIdle()`. `sendMessage`
 *    stays as a fallback for a composition that exposes no `followup`.
 * 3. **Replies are read from the session log**, not from a return value: a
 *    `whenIdle()` agent has no "result", only a transcript.
 * 4. **Runtime model changes use `agent.model.select()`**, the only mutation the
 *    Agent runtime exposes (`AgentOptions` is captured at creation). A selection
 *    appended to a session applies from its next step, so a running turn is
 *    never re-routed mid-step: a busy actor records the pending route and the
 *    switch is applied when that turn is idle again. Builds without the API are
 *    reported as unsupported for live actors while new actors still honour the
 *    new route through their creation options.
 *
 * @module dsh-workflow-zcode/engine/host-adapter
 */

import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { validate } from './actor-pool.mjs'
import { jsonSafe } from './json.mjs'
import { createDecoder, encode } from './protocol.mjs'

/** Absolute path of the sandbox entry, resolved from this module. */
export const CHILD_ENTRY = fileURLToPath(new URL('./child-entry.mjs', import.meta.url))

/** Pull the visible text out of one assistant message. */
export function messageText(message) {
  if (message === null || typeof message !== 'object') return ''
  const blocks = Array.isArray(message.content)
    ? message.content
    : (Array.isArray(message.blocks) ? message.blocks : [])
  const parts = []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * The model options a workflow subagent inherits from the agent that ran it.
 *
 * A child created without `provider`/`model` fails its first pre-step with
 * "has no provider/model". The parent's most recent committed request is the
 * authority (it reflects a model switch mid-session), with the parent's own
 * options as the fallback.
 *
 * @param {object} parentAgent
 * @param {{ provider?: string, model?: string }} [defaults]
 * @returns {{ provider?: string, model?: string, reasoningEffort?: unknown, maxTokens?: number, subagentDepth: number }}
 */
export function resolveChildAgentOptions(parentAgent, defaults = {}) {
  let requestHeader
  try {
    requestHeader = parentAgent?.session?.requestHeader?.()
  } catch {
    requestHeader = undefined
  }
  const config = requestHeader?.config
  const parentOptions = parentAgent?.options ?? {}
  // The persisted header is the monotone floor; runtime options may only deepen
  // it. Reading the epoch header above was not enough: it carries no depth.
  const depths = [parentAgent?.session?.header?.delegationDepth ?? 0, parentOptions.subagentDepth ?? 0]
  for (const depth of depths) {
    if (!Number.isSafeInteger(depth) || depth < 0 || Object.is(depth, -0) || depth >= Number.MAX_SAFE_INTEGER) {
      throw new TypeError('agent delegation depth must be a non-negative safe integer with room to increment')
    }
  }
  const provider = config?.provider ?? parentOptions.provider ?? defaults.provider
  const model = config?.model ?? parentOptions.model ?? defaults.model
  const reasoningEffort = config?.reasoningEffort ?? parentOptions.reasoningEffort
  const maxTokens = parentOptions.maxTokens ?? config?.maxTokens
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    subagentDepth: Math.max(...depths) + 1,
  }
}

/** The provider/model/effort a set of creation options describes. */
export function selectionOfOptions(options) {
  if (options === null || options === undefined) return undefined
  if (typeof options.provider !== 'string' || options.provider === '') return undefined
  if (typeof options.model !== 'string' || options.model === '') return undefined
  return {
    provider: options.provider,
    model: options.model,
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
  }
}

/** `provider/model`, the shape the journal and the panel's actor row use. */
export function formatSelection(selection) {
  if (selection === null || selection === undefined) return undefined
  if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return undefined
  return `${selection.provider}/${selection.model}`
}

function sameSelection(left, right) {
  if (left === undefined || right === undefined) return left === right
  return left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
}

/**
 * Normalise a runtime subagent-model policy.
 *
 * Accepted forms mirror the plan's `subagent_model` field so the wiring layer
 * can pass what it already stores: `"session"`, `"provider/model"`,
 * `{ mode: 'session' }` or `{ mode: 'fixed', provider, model, reasoningEffort? }`.
 * Anything else is rejected loudly instead of being ignored.
 *
 * @param {unknown} input
 * @returns {{ mode: 'session' } | { mode: 'fixed', provider: string, model: string, reasoningEffort?: unknown }}
 */
export function normalizeModelPolicy(input) {
  if (typeof input === 'string') {
    const text = input.trim()
    if (text === '' || text === 'session') return { mode: 'session' }
    const slash = text.indexOf('/')
    if (slash > 0 && slash < text.length - 1) {
      return { mode: 'fixed', provider: text.slice(0, slash), model: text.slice(slash + 1) }
    }
    throw new TypeError(`subagent model policy must be "session" or "provider/model", got "${text}"`)
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('subagent model policy must be "session", "provider/model", or a policy object')
  }
  if (input.mode === 'session') return { mode: 'session' }
  if (input.mode === 'fixed') {
    if (typeof input.provider !== 'string' || input.provider === '') {
      throw new TypeError('a fixed subagent model policy needs a non-empty provider')
    }
    if (typeof input.model !== 'string' || input.model === '') {
      throw new TypeError('a fixed subagent model policy needs a non-empty model')
    }
    if (input.reasoningEffort !== undefined && input.reasoningEffort !== null
      && typeof input.reasoningEffort !== 'string') {
      throw new TypeError('a fixed subagent model policy reasoningEffort must be a string')
    }
    return {
      mode: 'fixed',
      provider: input.provider,
      model: input.model,
      ...(input.reasoningEffort === undefined || input.reasoningEffort === null
        ? {}
        : { reasoningEffort: input.reasoningEffort }),
    }
  }
  throw new TypeError(`unknown subagent model policy mode "${String(input.mode)}"`)
}

/**
 * Spawn `child-entry.mjs` and expose the protocol the run service expects.
 *
 * @param {object} input
 * @param {{ spawn: Function }} input.subprocess
 * @param {string} input.cwd
 * @param {AbortSignal} [input.signal]
 * @param {string} [input.execPath] defaults to the current Node binary
 * @returns {{ send: Function, onMessage: Function, waitForExit: Function, terminate: Function, close: Function }}
 *
 * Shutdown contract: `terminate()` is idempotent and never signals a child
 * whose direct exit was observed. `close({ graceMs = 500 })` ends a writable
 * stdin, waits for that exit, and terminates only when the grace period
 * expires without one. A rejected `done` means an UNOBSERVED process, not an
 * exit: only a positive result from the provider's `waitForExit()` (or a later
 * `done` resolution) suppresses termination. The grace timer is unref'd, so it
 * never holds the host process open.
 */
export function createChildProcess({ subprocess, cwd, signal, execPath = process.execPath }) {
  const handle = subprocess.spawn({
    argv: [execPath, CHILD_ENTRY],
    cwd,
    stdio: {
      stdin: 'pipe',
      // PIPE, not collect: this is a live protocol, so the raw stream is what we
      // need. Collect mode buffers for a reader that may never be polled, which
      // is how an earlier version sat silent with a healthy child process.
      stdout: 'pipe',
      stderr: { maxBytes: 256 * 1024, spill: { maxBytes: 1024 * 1024 } },
    },
    graceMs: 5_000,
    // The desktop Host is Electron: without this the binary starts a GUI thread
    // instead of running `CHILD_ENTRY` as a script.
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    ...(signal === undefined ? {} : { signal }),
  })

  const handlers = []
  const feed = createDecoder((message) => {
    for (const handler of handlers) handler(message)
  })

  let stdinBroken = false
  let exited = false
  let terminated = false
  let closePromise
  // `done` resolving means the DIRECT child exited; provider-managed
  // descendants are the provider's own range and are not observed here.
  // `done` can also reject on spawn/provider failure, and a rejected
  // observation is NOT evidence that the process exited. Keep those two apart,
  // and consume the original rejection even when nobody calls waitForExit.
  const completion = typeof handle.done?.then === 'function'
    ? Promise.resolve(handle.done).then(
      () => { exited = true; return true },
      () => { stdinBroken = true; return false },
    )
    : Promise.resolve(false)
  const terminate = () => {
    if (exited || terminated) return
    // Set before invoking the provider: it may throw, reject, or re-enter.
    terminated = true
    try {
      const result = handle.terminate()
      // Although the Host contract returns void, tolerate provider thenables.
      void Promise.resolve(result).catch(() => {})
    } catch {
      // The direct child may already be gone, or provider termination may fail.
    }
  }
  try {
    if (typeof handle.stdin?.on === 'function') {
      // A child can exit or crash while the host still has an in-flight reply;
      // handling stream errors keeps async write EPIPE from killing the host.
      handle.stdin.on('error', () => { stdinBroken = true })
      handle.stdin.on('close', () => { stdinBroken = true })
    }

    if (handle.stdout !== undefined) {
      handle.stdout.on('error', () => {})
      handle.stdout.on('data', (chunk) => feed(chunk))
      if (typeof handle.stdout.setEncoding === 'function') handle.stdout.setEncoding('utf8')
    } else if (handle.collected?.stdout !== undefined) {
      // Fallback for a provider that only exposes the offset reader.
      let offset = 0
      const pump = () => {
        const read = handle.collected.stdout.readFrom(offset)
        if (read.text === '') return
        offset = read.nextOffset
        feed(read.text)
      }
      const timer = setInterval(pump, 20)
      // A never-settling provider must not pin the host process on a poll loop.
      timer.unref?.()
      // A detached `done.finally(...)` creates a rejecting child Promise when
      // done rejects. Use the observed completion and consume pump failures too.
      void completion.then(() => {
        clearInterval(timer)
        pump()
      }).catch(() => {})
    }
  } catch (error) {
    // The provider already created an owned process, and the caller has no
    // handle to stop it: terminate before surfacing the wiring failure.
    terminate()
    throw error
  }

  return {
    send(message) {
      const stream = handle.stdin
      if (stream === undefined) throw new Error('the workflow child has no stdin')
      if (
        exited ||
        stdinBroken ||
        stream.destroyed === true ||
        stream.writableEnded === true ||
        stream.writableFinished === true ||
        stream.writable === false
      ) {
        return false
      }
      try {
        return stream.write(encode(message))
      } catch {
        stdinBroken = true
        return false
      }
    },
    onMessage(handler) {
      handlers.push(handler)
    },
    async waitForExit() {
      const outcome = await handle.done
      return outcome.exitCode
    },
    terminate,
    close({ graceMs = 500 } = {}) {
      // Concurrent callers share one shutdown and one deadline.
      if (closePromise !== undefined) return closePromise
      let resolveClose
      closePromise = new Promise((resolve) => { resolveClose = resolve })
      void (async () => {
        const stream = handle.stdin
        if (!stdinBroken && stream !== undefined && stream !== null
          && stream.destroyed !== true && stream.writableEnded !== true
          && stream.writableFinished !== true && stream.writable !== false
          && typeof stream.end === 'function') {
          // Block sends immediately, including while end() flushes buffered data.
          stdinBroken = true
          try {
            stream.end()
          } catch {
            // Synchronous end errors, like asynchronous EPIPE, are best effort.
          }
        }
        if (exited) return

        let timer
        let controller
        try {
          const deadline = new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), graceMs)
            // A pending grace period alone must not hold the host process open.
            timer.unref?.()
          })
          const outcome = await Promise.race([
            deadline,
            completion.then(async (didExit) => {
              if (didExit) return 'exit'
              // A rejected `done` is not an exit. An explicit positive
              // waitForExit result is the only independent confirmation; any
              // other answer keeps waiting until the deadline.
              if (typeof handle.waitForExit === 'function') {
                controller = new AbortController()
                try {
                  if (await handle.waitForExit(controller.signal) === true) {
                    exited = true
                    return 'exit'
                  }
                } catch {
                  // Failed observation is not proof of exit either.
                }
              }
              return deadline
            }),
          ])
          if (outcome === 'timeout' && !exited) terminate()
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          controller?.abort()
        }
      })().then(resolveClose, resolveClose)
      return closePromise
    },
  }
}

/**
 * Tokens reported for one assistant message.
 *
 * `totalTokens` wins when the Host provides it; otherwise sum the four buckets
 * the protocol exposes. A missing/zero usage is normal (some providers omit it)
 * and must not invent a number.
 */
export function usageOfAssistantEvent(event) {
  return usageTokensOf({ usage: event?.data?.usage ?? event?.data?.message?.usage })
}

export function usageTokensOf(message) {
  const usage = message?.usage
  if (usage === null || typeof usage !== 'object') return 0
  const total = Number(usage.totalTokens)
  if (Number.isFinite(total) && total > 0) return total
  const sum = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
    .map((key) => Number(usage[key]) || 0)
    .reduce((left, right) => left + right, 0)
  return Number.isFinite(sum) && sum > 0 ? sum : 0
}

/** Build the complete JSON Schema root `tools.register()` expects. */
function parametersSchema(properties, required = []) {
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

/**
 * Drive persistent child agents through the Host's Agent service.
 *
 * @param {object} input
 * @param {object} input.ctx the plugin context (for `on` and `get`)
 * @param {object} input.agents `ctx.agents`
 * @param {object} input.subagents `ctx.subagents`
 * @param {object} input.parentAgent the agent that called the tool
 * @param {string} input.cwd
 * @param {object} [input.agentOptions] provider/model pins for children
 * @param {object} [input.questionCoordinator] per-host parent-question coordinator
 * @param {string} [input.runId] run which owns these actors
 * @param {string} [input.parentSessionId] parent session, defaults to parentAgent.id
 * @param {string | object} [input.modelPolicy] initial runtime policy: `"session"`,
 *   `"provider/model"`, or `{ mode: 'session' | 'fixed', ... }`
 * @returns {{ createActor: Function, resumeActor: Function, sendTurn: Function, readReply: Function,
 *   dispose: Function, close: Function, setSubagentModel: Function, modelOf: Function,
 *   listActors: Function, modelPolicy: Function }}
 */
export function createAgentRuntime({
  ctx,
  agents,
  subagents,
  parentAgent,
  cwd,
  agentOptions,
  signal,
  usageSink,
  questionCoordinator,
  runId,
  parentSessionId = parentAgent?.id,
  autoArchiveSubagents = true,
  /** Optional cross-process ownership claim / release for actor sessions. */
  acquireSession,
  releaseSession,
  /** Optional: claim an archived actor session from a previous run for reuse. */
  reuseActorSession,
  /** Optional initial policy: "session"/"provider/model"/policy object. */
  modelPolicy: initialModelPolicy,
}) {
  /** childSessionId → { lastText, captured, schema, persona, turnError, tokens } */
  const sessions = new Map()
  /** childSessionId → live actor record: its Agent, current route, and turn state. */
  const actors = new Map()
  /**
   * childSessionId → identity the pool declared for that actor.
   *
   * It survives `dispose()` on purpose: teardown still has to cancel that
   * child's pending parent questions, and the coordinator is keyed by the
   * session id rather than by a live Agent.
   */
  const actorMeta = new Map()
  /** Sessions this runtime currently owns through the journal lease. */
  const held = new Set()

  const acquire = async (sessionId) => {
    if (typeof acquireSession !== 'function') return
    let result
    try {
      result = await acquireSession(sessionId)
    } catch (error) {
      const failure = new Error(`the actor session ${sessionId} could not be claimed: ${error instanceof Error ? error.message : String(error)}`)
      failure.code = 'actor_session_busy'
      throw failure
    }
    if (result === false || (result !== undefined && result !== null && typeof result === 'object' && result.acquired === false)) {
      const failure = new Error(`the actor session ${sessionId} is already owned by another live workflow run`)
      failure.code = 'actor_session_busy'
      throw failure
    }
    held.add(sessionId)
  }
  const release = async (sessionId) => {
    if (!held.delete(sessionId)) return
    if (typeof releaseSession === 'function') {
      try {
        await releaseSession(sessionId)
      } catch {
        // An unverifiable release must not mask the actor's real outcome.
      }
    }
  }
  /**
   * Creation options for actors created from now on.
   *
   * `setAgentOptions` / `setSubagentModel` replace this so a later actor can
   * never inherit the route a run started with.
   */
  let baseAgentOptions = agentOptions
  let modelPolicy = initialModelPolicy === undefined
    ? { mode: 'static' }
    : normalizeModelPolicy(initialModelPolicy)

  const parentSelection = () => {
    // `model.current()` reflects a switch that is recorded but not yet used by a
    // request; the last request header is the fallback for a parent whose model
    // API is absent (older builds), and the parent's options come last.
    try {
      const current = parentAgent?.model?.current?.()
      if (current !== null && typeof current === 'object'
        && typeof current.provider === 'string' && typeof current.model === 'string') {
        return selectionOfOptions(current)
      }
    } catch {
      // fall through to the request header / options
    }
    const resolved = resolveChildAgentOptions(parentAgent)
    return selectionOfOptions(resolved)
  }

  /** The route the current policy asks for, or undefined for "leave as created". */
  const desiredSelection = () => {
    if (modelPolicy.mode === 'fixed') {
      return {
        provider: modelPolicy.provider,
        model: modelPolicy.model,
        ...(modelPolicy.reasoningEffort === undefined ? {} : { reasoningEffort: modelPolicy.reasoningEffort }),
      }
    }
    if (modelPolicy.mode === 'session') return parentSelection()
    return undefined
  }

  /**
   * The options a NEW actor is created (or resumed) with.
   *
   * In fixed mode the pinned route replaces the inherited one and an omitted
   * effort clears the parent's effort: a different adapter need not accept it.
   * In session mode the parent's current route is resolved at creation time, so
   * a hot update can never leave a later actor on the old provider/model.
   */
  const effectiveAgentOptions = () => {
    const desired = desiredSelection()
    if (desired === undefined) return baseAgentOptions
    const next = { ...(baseAgentOptions ?? {}), provider: desired.provider, model: desired.model }
    if (desired.reasoningEffort === undefined) delete next.reasoningEffort
    else next.reasoningEffort = desired.reasoningEffort
    return next
  }

  const currentSelectionOf = (agent) => {
    try {
      const current = agent?.model?.current?.()
      if (current !== null && typeof current === 'object'
        && typeof current.provider === 'string' && typeof current.model === 'string') {
        return selectionOfOptions(current)
      }
    } catch {
      // an unreadable model API is treated as "no recorded selection"
    }
    return undefined
  }

  /**
   * Apply one selection to one live actor without ever disturbing a busy turn.
   *
   * @returns whether the actor is now (or already was) on `desired`.
   */
  const applySelection = (record, desired, report) => {
    if (desired === undefined) return false
    if (sameSelection(record.selection, desired)) {
      record.pending = undefined
      report?.unchanged.push(record.sessionId)
      return true
    }
    const agent = record.agent
    const target = agent?.model
    if (target === null || typeof target !== 'object' || typeof target.select !== 'function') {
      // OLD HOST: there is no way to re-route a live session. Do not pretend it
      // happened; new actors still use the new creation options.
      record.pending = desired
      const reason = 'this DSH build has no agent.model API: live subagent sessions cannot switch model, '
        + 'but new subagents use the new route'
      if (report !== undefined) {
        report.unsupported.push(record.sessionId)
        report.reason ??= reason
      } else {
        record.warning ??= reason
      }
      return false
    }
    if (record.busy === true || agent.status === 'running') {
      // A selection appended now would apply to the step that is already
      // streaming. Keep it pending and apply it when the actor is idle again.
      record.pending = desired
      report?.deferred.push(record.sessionId)
      return false
    }
    try {
      target.select.call(target, desired)
      record.selection = { ...desired }
      record.pending = undefined
      report?.applied.push(record.sessionId)
      return true
    } catch (error) {
      record.pending = desired
      const message = error instanceof Error ? error.message : String(error)
      if (report !== undefined) report.failed.push({ sessionId: record.sessionId, message })
      else record.warning = `the model selection could not be recorded: ${message}`
      return false
    }
  }

  /**
   * Install one policy and reconcile every live actor with it.
   *
   * `live` answers "did the live execution actually change", which is what the
   * caller surfaces: a build without `agent.model` reports `live: false`
   * instead of a switch that never happened, while "no actors yet" is live
   * because the policy applies to the next actor.
   */
  const applyPolicy = (policy) => {
    const previous = modelPolicy
    modelPolicy = policy
    const report = {
      mode: policy.mode,
      ...(policy.mode === 'fixed'
        ? {
          provider: policy.provider,
          model: policy.model,
          ...(policy.reasoningEffort === undefined ? {} : { reasoningEffort: policy.reasoningEffort }),
        }
        : {}),
      changed: false,
      policyChanged: JSON.stringify(previous) !== JSON.stringify(policy),
      live: true,
      applied: [],
      unchanged: [],
      deferred: [],
      unsupported: [],
      failed: [],
    }
    const desired = desiredSelection()
    if (policy.mode === 'session' && desired === undefined) {
      report.reason = 'the parent agent exposes no provider/model, so children keep their current route'
    }
    if (desired !== undefined) {
      for (const record of actors.values()) applySelection(record, desired, report)
    }
    report.changed = report.applied.length + report.deferred.length > 0
    // A live actor left on its old route is a failed hot update; a deferred one
    // is still "live" (it lands when the turn ends), and an already-correct one
    // is not a failure either.
    report.live = actors.size === 0
      ? true
      : report.unsupported.length === 0 && report.failed.length === 0
    return report
  }

  /** Remember a live actor and reconcile its route with the active policy. */
  const registerActor = ({ sessionId, name, handle, options }) => {
    const selection = currentSelectionOf(handle?.agent) ?? selectionOfOptions(options)
    const record = {
      sessionId,
      name: handle?.name ?? name ?? null,
      handle,
      agent: handle?.agent,
      selection,
      pending: undefined,
      busy: false,
      warning: undefined,
    }
    actors.set(sessionId, record)
    const desired = desiredSelection()
    if (desired !== undefined) applySelection(record, desired, undefined)
    return record
  }
  const entryFor = (sessionId) => {
    let entry = sessions.get(sessionId)
    if (entry === undefined) {
      entry = {
        lastText: '', captured: undefined, schema: undefined, persona: undefined,
        turnError: undefined, tokens: 0,
      }
      sessions.set(sessionId, entry)
    }
    return entry
  }

  /**
   * The `structured_output` tool for one child session.
   *
   * Registered once per child; it validates against the schema of the CURRENT
   * turn, so a capture can never satisfy a later ask with a different shape.
   */
  const structuredOutputTool = (sessionId, toolName = 'structured_output') => ({
      name: toolName,
      description:
        'Submit the structured result for the current workflow step. '
        + 'Call this with a JSON object that satisfies the schema in the task. '
        + 'It is the only accepted way to return a typed result.'
        + (toolName === 'submit_result' ? ' (ZCode-compatible alias of structured_output.)' : ''),
      parameters: parametersSchema({
        json: {
          type: 'string',
          description: 'The JSON object, serialised, satisfying the schema given in the task.',
        },
      }, ['json']),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: () => [{ type: 'text', text: 'structured result accepted' }],
      },
      execute(args, exec) {
        const current = sessions.get(sessionId)
        if (current?.schema === undefined) {
          return { error: { message: 'this step does not expect a structured result' } }
        }
        // Accept the documented `{ json: "<serialised>" }`, a direct object
        // (some models pass the parsed value), or a JSON string in `json`.
        let parsed
        const raw = args?.json
        if (typeof raw === 'string') {
          try {
            parsed = JSON.parse(raw)
          } catch {
            return { error: { message: 'json must be a serialised JSON object' } }
          }
        } else if (raw !== null && typeof raw === 'object') {
          parsed = raw
        } else {
          return { error: { message: 'json must be a serialised JSON object' } }
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { error: { message: 'json must be a JSON object' } }
        }
        // Validate HERE so a wrong shape comes back as a tool error the
        // model can correct in the same turn, instead of a failed ask.
        const violations = validate(parsed, current.schema)
        if (violations.length > 0) {
          return { error: { message: `does not match the schema: ${violations.join('; ')}` } }
        }
        current.captured = parsed
        // A host that can close the turn early should, so the child stops
        // producing prose after a valid submission.
        if (typeof exec?.concludeTurn === 'function') {
          try {
            exec.concludeTurn()
          } catch {
            // concluding is an optimisation, not a requirement
          }
        }
        return { accepted: true }
      },
    });

  /** Normalise one tool descriptor from any of the Host's enumeration APIs. */
  const normaliseTool = (entry) => {
    const fn = entry?.function ?? entry?.tool ?? entry
    const name = fn?.name ?? entry?.name ?? entry?.id
    if (typeof name !== 'string' || name === '') return undefined
    return { name, description: String(fn?.description ?? entry?.description ?? '') }
  }

  /** Read the tools visible to a child, tolerating a context without enumeration. */
  const listVisibleTools = async (agentCtx, agent) => {
    const tools = agentCtx?.tools
    const attempts = [
      () => tools?.schemas?.(agent),
      () => tools?.definitions?.(),
      () => tools?.view?.(agent),
    ]
    for (const attempt of attempts) {
      try {
        const value = await attempt()
        if (Array.isArray(value)) return value.map(normaliseTool).filter((tool) => tool !== undefined)
      } catch {
        // try the next enumeration shape
      }
    }
    return []
  }

  /** `select:` prefix and comma / 顿号 / whitespace separated terms. */
  const parseToolQuery = (raw) => {
    let text = String(raw ?? '').trim()
    if (/^select\s*:/iu.test(text)) text = text.replace(/^select\s*:/iu, '')
    return text.split(/[,\u3001\s]+/u).map((term) => term.trim()).filter((term) => term !== '')
  }

  const LOCAL_TOOL_SEARCH_NOTE =
    '当前 DSH 运行时已将上述工具（含 MCP 工具）直接预加载到上下文中，无需额外加载动作，可直接调用它们。'

  const localToolSearchTool = (agentCtx, child) => ({
    name: 'LocalToolSearch',
    description:
      'Search the tools already available in this session by name or description. '
      + 'The matches are immediately callable; this tool only lists them.',
    parameters: parametersSchema({
      query: {
        type: 'string',
        description: 'Keywords to match against tool names/descriptions. Supports "select:" prefixes and comma/顿号 separated terms.',
      },
      max_results: { type: 'number', description: 'Maximum matches to return (default 10, max 50).' },
    }),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const matches = Array.isArray(value?.matches) ? value.matches : []
        const lines = matches.length === 0
          ? ['LocalToolSearch: no matching tool.']
          : [`LocalToolSearch: ${matches.length} match(es) of ${value?.total ?? matches.length} visible tool(s).`]
        for (const match of matches) {
          lines.push(`- ${match.name}${match.description === '' ? '' : ` — ${match.description}`}`)
        }
        lines.push(LOCAL_TOOL_SEARCH_NOTE)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const query = typeof args?.query === 'string' ? args.query : ''
      const requested = Number(args?.max_results)
      const max = Number.isFinite(requested) ? Math.max(1, Math.min(50, Math.floor(requested))) : 10
      const visible = await listVisibleTools(agentCtx, exec?.agent ?? child)
      const terms = parseToolQuery(query).map((term) => term.toLowerCase())
      const matches = terms.length === 0
        ? visible
        : visible.filter((tool) => terms.some((term) => (
          tool.name.toLowerCase().includes(term) || tool.description.toLowerCase().includes(term)
        )))
      return {
        query,
        matches: matches.slice(0, max),
        total: visible.length,
        note: LOCAL_TOOL_SEARCH_NOTE,
        // An empty enumeration is not an error: the caller still gets the note.
        ...(visible.length === 0 ? { enumeration: 'unavailable' } : {}),
      }
    },
  })

  /**
   * The `ask_parent_session` tool for one child.
   *
   * The executor closes over the actor identity the PARENT supplied at creation
   * time (`siteId`/`ordinal`/`name`) and the child's own session id, so a child
   * cannot impersonate another actor or another session: the tool arguments are
   * only the question, its context, and optional candidate answers. The answer
   * comes back as one JSON object, because the model reads a tool result as text
   * and a thrown error would lose the reason the question failed.
   */
  const askParentSessionTool = (sessionId, actor) => ({
    name: 'ask_parent_session',
    description:
      'Ask the parent session a question and wait for its answer. '
      + 'Use this when the work depends on a decision, a choice, or information only the parent can provide. '
      + 'The call blocks until the parent answers, the question is cancelled, or the run ends, '
      + 'and returns { ok: true, requestId, answer, answeredBy } or { ok: false, error: { code, message } }.',
    parameters: parametersSchema({
      question: {
        type: 'string',
        description: 'The question itself. Must not be empty.',
      },
      context: {
        type: 'string',
        description: 'Optional background the parent needs to answer well (what was tried, why it matters).',
      },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional candidate answers. The parent may answer freely instead of picking one.',
      },
    }, ['question']),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (value?.ok === true) {
          return [{ type: 'text', text: `the parent answered: ${String(value.answer)}` }]
        }
        const reason = value?.error?.message ?? value?.error?.code ?? 'the parent did not answer'
        return [{ type: 'text', text: `ask_parent_session did not get an answer: ${String(reason)}` }]
      },
    },
    async execute(args, exec) {
      const prompt = typeof args?.question === 'string' ? args.question.trim() : ''
      if (prompt === '') {
        return { ok: false, error: { code: 'invalid_question', message: 'question must be a non-empty string' } }
      }
      let choices
      if (args?.options !== undefined && args?.options !== null) {
        if (!Array.isArray(args.options) || args.options.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
          return { ok: false, error: { code: 'invalid_question', message: 'options must be an array of non-empty strings' } }
        }
        choices = args.options
      }
      const context = typeof args?.context === 'string' ? args.context.trim() : ''
      const outcome = await questionCoordinator.ask({
        runId,
        parentSessionId: actor.parentSessionId ?? parentSessionId ?? parentAgent?.id,
        actorSiteId: actor.siteId,
        actorOrdinal: actor.ordinal,
        actorName: actor.name ?? undefined,
        childSessionId: sessionId,
        question: prompt,
        ...(context === '' ? {} : { context }),
        ...(choices === undefined ? {} : { options: choices }),
        ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
        ...(signal === undefined ? {} : { runSignal: signal }),
      })
      // The Host validates a tool value as lossless JSON; `jsonSafe` removes the
      // `undefined` keys a plain object would leak.
      return jsonSafe(outcome)
    },
  })

  /**
   * Everything a child session needs, registered in ONE place so `createActor`
   * and `resumeActor` can never drift apart.
   */
  const registerChildTools = (agentCtx, child, sessionId, actor) => {
    // `structured_output` is this plugin's name; `submit_result` is ZCode's.
    // Both write the same capture slot, so either satisfies the current ask.
    for (const toolName of ['structured_output', 'submit_result']) {
      agentCtx.tools.register(structuredOutputTool(sessionId, toolName))
    }
    // Do not fight a future native LocalToolSearch: register only when absent.
    let existing
    try {
      existing = typeof agentCtx.tools?.get === 'function'
        ? agentCtx.tools.get('LocalToolSearch', child)
        : undefined
    } catch {
      // a context without a readable registry is treated as 'absent'
      existing = undefined
    }
    if (existing === undefined) agentCtx.tools.register(localToolSearchTool(agentCtx, child))
    // Parent questions need a coordinator AND the run identity the pool handed
    // over. A composition that wires neither simply offers no such tool, which
    // is better than a tool that can never succeed.
    if (questionCoordinator !== undefined
      && typeof questionCoordinator.ask === 'function'
      && typeof runId === 'string' && runId !== ''
      && typeof actor?.siteId === 'string' && actor.siteId !== ''
      && Number.isSafeInteger(actor.ordinal) && actor.ordinal >= 0) {
      agentCtx.tools.register(askParentSessionTool(sessionId, actor))
    }
  }

  // One subscription for the whole run: assistant messages are the transcript,
  // and the structured capture wins over text when both are present.
  const off = ctx.on('session/event', (session, event) => {
    const entry = sessions.get(session.id)
    if (entry === undefined) return
    if (event.type === 'assistant/message') {
      const text = messageText(event.data?.message)
      if (text !== '') entry.lastText = text
      // Token usage arrives with the assistant message. Accumulate per session
      // and report the delta, so a run can settle with a real `spent_tokens`
      // instead of a hardcoded zero.
      // The Host carries provider usage beside the message (`data.usage`), not
      // inside `data.message`; reading only the message kept `spent_tokens` at 0.
      const delta = usageOfAssistantEvent(event)
      if (delta > 0) {
        entry.tokens += delta
        try {
          usageSink?.({ sessionId: session.id, tokens: delta })
        } catch {
          // a broken observer must not fail the turn
        }
      }
      return
    }
    if (event.type === 'turn/end') {
      // A failed or aborted turn produces NO assistant text. Without this, the
      // actor pool sees an empty reply and reports "did not answer with JSON",
      // which sends the reader chasing a parse problem that never existed.
      const reason = event.data?.reason
      if (reason?.kind === 'error') {
        entry.turnError = `the subagent turn failed: ${reason.error?.message ?? 'unknown model error'}`
      } else if (reason?.kind === 'aborted') {
        entry.turnError = `the subagent turn was aborted (${reason.reason?.kind ?? 'unknown'})`
      }
    }
  })

  return {
    async createActor({ sessionId, name, persona, siteId, ordinal }) {
      const entry = entryFor(sessionId)
      entry.persona = persona ?? null
      // The pool owns the declaration; capture it here so the child's tool
      // executor can attribute its questions without trusting tool arguments.
      const actor = { siteId, ordinal, name, parentSessionId }
      actorMeta.set(sessionId, actor)
      const personaText = typeof persona === 'string'
        ? persona
        : (persona !== null && typeof persona === 'object' && typeof persona.system === 'string' ? persona.system : '')

      // Resolve the route at CREATION time: a hot update between two actors must
      // reach the later one, and "session" must follow the parent as it is now.
      const options = effectiveAgentOptions()
      // One depth source for both the durable header metadata and the runtime
      // option, exactly as the native child does — they must never disagree.
      const childDepth = resolveChildAgentOptions(parentAgent).subagentDepth
      // Match the native child metadata beyond the required depth: the child
      // is an unseeded subagent of this exact parent and should inherit the
      // parent's live composition rather than the Host default.
      let parentPreset
      try {
        parentPreset = parentAgent?.ctx?.get?.('agentPresets')?.composedPreset?.(parentAgent.ctx)
      } catch {
        parentPreset = undefined
      }
      await acquire(sessionId)
      let handle
      try {
        handle = await agents.create({
        sessionId,
        meta: {
          cwd,
          parentSession: parentAgent.id,
          origin: 'subagent',
          delegationDepth: childDepth,
          isSeeded: false,
          ...(typeof parentPreset === 'string' && parentPreset !== '' ? { agentPreset: parentPreset } : {}),
        },
        agentOptions: { ...(options ?? {}), subagentDepth: childDepth },
        async setup(agentCtx, child) {
          // Standing instructions belong to the child's context, installed once.
          // `text` is the field the prompt assembler reads; `interpolate: false`
          // keeps a persona that contains {{...}} from being treated as a template.
          if (personaText !== '') {
            agentCtx.systemPrompt.section({
              name: 'zcode-actor-persona',
              order: 20,
              text: personaText,
              interpolate: false,
            })
          }
          // The child must read the same workspace the workflow runs in.
          try {
            await agentCtx.get?.('workingDirectory')?.set?.(child, cwd, signal)
          } catch {
            // a composition without the service keeps the inherited directory
          }
          // The capture tool is registered once; it validates against whatever
          // schema the CURRENT turn published, which is how a per-ask schema is
          // enforced without the unverified `when` option.
          registerChildTools(agentCtx, child, sessionId, actor)
        },
      })
      } catch (error) {
        actorMeta.delete(sessionId)
        await release(sessionId)
        throw error
      }
      // The record's route is the source of truth for `resolved_model`: it is
      // updated by every runtime switch, so the journal never keeps a stale pin.
      const record = registerActor({ sessionId, name, handle, options })
      // The tool closure above reads this object, so a child that renamed itself
      // is attributed under the name the runtime actually reports.
      actor.name = handle?.name ?? name
      return {
        ...handle,
        sessionId,
        name: handle?.name ?? name,
        persona: persona ?? null,
        model: formatSelection(record.selection),
      }
    },

    /**
     * Claim a session from an earlier settled run for reuse by this run. The
     * caller resumes it with `resumeActor`; only a real absence falls back to a
     * fresh session, never an ownership or unarchive failure.
     */
    async claimReusableActor({ name, persona }) {
      if (typeof reuseActorSession !== 'function' || typeof name !== 'string' || name.trim() === '') return undefined
      const sessionId = await reuseActorSession({ name, persona })
      if (typeof sessionId !== 'string' || sessionId === '') return undefined
      await acquire(sessionId)
      return sessionId
    },

    /** Drop ownership of a session this run will not use (reuse fallback). */
    async releaseActor(sessionId) {
      await release(sessionId)
    },

    /**
     * Reattach to a session this plugin created in an earlier attempt.
     *
     * A fresh session would silently lose the actor's earlier turns, which is
     * worse than failing: the replay would then disagree with the recorded run.
     */
    async resumeActor({ sessionId, cwd, name, persona, siteId, ordinal }) {
      const entry = entryFor(sessionId)
      entry.persona = persona ?? null
      // A resumed actor keeps its declaration: cancelling its questions still
      // has to work after the Agent object is gone.
      const actor = { siteId, ordinal, name, parentSessionId }
      actorMeta.set(sessionId, actor)
      const personaText = typeof persona === 'string'
        ? persona
        : (persona !== null && typeof persona === 'object' && typeof persona.system === 'string' ? persona.system : '')
      // A recorded `model/selection` outranks creation options in the Host, so
      // resume must re-assert the policy instead of assuming options won.
      const options = effectiveAgentOptions()
      await acquire(sessionId)
      // Unarchiving must succeed before the host can accept any resumed input.
      // A missing registry, an unarchived id, or a build without the service are
      // all safe no-ops; only a real failure blocks the resume, because the
      // archive gate would otherwise swallow the input the resume exists for.
      try {
        await ctx.get?.('workspaceRegistry')?.unarchiveSession?.(sessionId)
      } catch (error) {
        // Not `actor_session_missing`: an unarchive failure is not proof the
        // session is gone, so a pool must not rehydrate over it and lose history.
        const failure = new Error(
          `the actor session ${sessionId} could not be resumed because its unarchive failed: `
          + (error instanceof Error ? error.message : String(error)),
        )
        failure.code = 'actor_unarchive_failed'
        await release(sessionId)
        throw failure
      }
      const childDepth = resolveChildAgentOptions(parentAgent).subagentDepth
      try {
        const handle = await agents.resume({
          resumeSessionId: sessionId,
          agentOptions: { ...(options ?? {}), subagentDepth: childDepth },
          async setup(agentCtx, child) {
            if (personaText !== '') {
              agentCtx.systemPrompt.section({
                name: 'zcode-actor-persona',
                order: 20,
                text: personaText,
                interpolate: false,
              })
            }
            try {
              await agentCtx.get?.('workingDirectory')?.set?.(child, cwd, signal)
            } catch {
              // keep the inherited directory
            }
            registerChildTools(agentCtx, child, sessionId, actor)
          },
        })
        const record = registerActor({ sessionId, name, handle, options })
        actor.name = handle?.name ?? name
        return {
          ...handle,
          sessionId,
          name: handle?.name ?? name,
          persona: persona ?? null,
          model: formatSelection(record.selection),
        }
      } catch (error) {
        const failure = new Error(
          `the actor session ${sessionId} could not be resumed: ${error instanceof Error ? error.message : String(error)}`,
        )
        // Only a genuinely absent stored session may trigger rehydration; any
        // other failure (ownership, migration, setup) must surface unchanged.
        const name = error instanceof Error ? error.name : ''
        const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
        failure.code = name === 'SessionPersistenceNotFoundError' || code === 'ENOENT' || code === 'SESSION_NOT_FOUND'
          ? 'actor_session_missing'
          : 'actor_resume_failed'
        // A session that cannot be resumed is not held by this run; releasing
        // lets a retry claim it once the real cause is fixed.
        actorMeta.delete(sessionId)
        await release(sessionId)
        throw failure
      }
    },

    async sendTurn(handle, turn) {
      const entry = entryFor(handle.sessionId)
      // A capture or failure from the previous turn must never satisfy this one.
      entry.captured = undefined
      entry.lastText = ''
      entry.turnError = undefined
      entry.schema = turn.schema
      const content = [{ type: 'text', text: turn.text }]
      const agent = handle.agent
      const record = actors.get(handle.sessionId)

      if (record !== undefined) {
        // The actor pool serialises asks per actor, so this point is idle: a
        // route chosen here applies to the turn about to start instead of
        // re-routing a step that is already streaming.
        const desired = desiredSelection()
        if (desired !== undefined) applySelection(record, desired, undefined)
        record.busy = true
      }

      try {
        if (agent !== undefined && typeof agent.followup === 'function') {
          // The live receiver has no durable-continuation requirement: this is the
          // same inbox the user's own messages enter.
          agent.followup({
            id: `wfmsg-${randomUUID()}`,
            role: 'user',
            content,
            source: { kind: 'user' },
            time: Date.now(),
          })
        } else {
          // No live agent handle: the send itself is the whole operation, and
          // `whenIdle` would be a call on undefined.
          await subagents.sendMessage(
            parentAgent,
            handle.sessionId,
            content,
            signal === undefined ? {} : { signal },
          )
          return
        }
        await agent.whenIdle()
      } finally {
        if (record !== undefined) {
          record.busy = false
          // A switch requested while the turn was in flight lands now that the
          // actor is idle again, so the next inspection sees the real route.
          if (record.pending !== undefined) {
            const desired = desiredSelection()
            if (desired !== undefined) applySelection(record, desired, undefined)
          }
        }
      }
      if (entry.turnError !== undefined) throw new Error(entry.turnError)
    },

    async readReply(handle) {
      const entry = entryFor(handle.sessionId)
      if (entry.captured !== undefined) return { structured: true, value: entry.captured }
      return entry.lastText
    },

    /**
     * Replace the creation options used from now on and re-route live actors.
     *
     * This is the entry point the run layer calls when the user changes the
     * 子代理模型 setting. `options` is a resolved `AgentOptions` (provider,
     * model, optional effort/maxTokens): the route is pinned, while an omitted
     * effort drops the previous one because a different adapter need not accept
     * it. A non-object or an options bag with no route falls back to following
     * the parent session.
     *
     * Returns `{ live, ...report }`; `live: false` means at least one live
     * actor could not be switched (an older Host without `agent.model`), so the
     * caller must not report a successful hot update.
     *
     * @param {object | null | undefined} options
     * @returns {object}
     */
    setAgentOptions(options) {
      if (options !== undefined && options !== null && (typeof options !== 'object' || Array.isArray(options))) {
        throw new TypeError('setAgentOptions expects an AgentOptions object')
      }
      baseAgentOptions = options === null ? undefined : options
      const candidate = options ?? {}
      const route = selectionOfOptions(candidate)
      const policy = route === undefined
        ? { mode: 'session' }
        : {
          mode: 'fixed',
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        }
      return applyPolicy(policy)
    },

    /**
     * Change the model policy of this run's live subagents.
     *
     * Safe to call during a run: a running turn is never cancelled or
     * re-routed; its actor records the pending route and applies it when idle.
     * Builds without `agent.model` report live actors as unsupported instead of
     * claiming a switch that did not happen; actors created afterwards still use
     * the new route through their creation options.
     *
     * @param {string | { mode: 'session' | 'fixed', provider?: string, model?: string, reasoningEffort?: unknown }} policy
     * @returns {{ live: boolean, mode: string, provider?: string, model?: string, reasoningEffort?: unknown,
     *   changed: boolean, policyChanged: boolean, applied: string[], unchanged: string[],
     *   deferred: string[], unsupported: string[], failed: { sessionId: string, message: string }[],
     *   reason?: string }}
     */
    setSubagentModel(policy) {
      return applyPolicy(normalizeModelPolicy(policy))
    },

    /** The route one actor is currently on, as `provider/model`. */
    modelOf(handleOrId) {
      const sessionId = typeof handleOrId === 'string' ? handleOrId : handleOrId?.sessionId
      return formatSelection(actors.get(sessionId)?.selection)
    },

    /** Every live actor of this run, with the route the journal must record. */
    listActors() {
      return [...actors.values()].map((record) => ({
        sessionId: record.sessionId,
        name: record.name,
        model: formatSelection(record.selection),
        pendingModel: formatSelection(record.pending),
        status: record.agent?.status ?? (record.busy ? 'running' : 'idle'),
        busy: record.busy === true,
        ...(record.warning === undefined ? {} : { warning: record.warning }),
      }))
    },

    /** The active policy, for a status line that must not guess. */
    modelPolicy() {
      return { ...modelPolicy }
    },

    async dispose(handle) {
      // Cancel BEFORE disposing: a question the child is waiting on must settle
      // while its Agent still exists, otherwise the tool never returns and the
      // subagent stays parked on a promise nobody owns.
      if (questionCoordinator !== undefined && typeof questionCoordinator.cancelChild === 'function'
        && typeof runId === 'string' && runId !== '') {
        try {
          await questionCoordinator.cancelChild(runId, handle.sessionId, 'child_closed')
        } catch {
          // A cancel failure must not block releasing the child session.
        }
      }
      sessions.delete(handle.sessionId)
      actors.delete(handle.sessionId)
      actorMeta.delete(handle.sessionId)
      try {
        await handle.dispose()
      } catch {
        // A failed release is not proof that the actor is inactive.
        return
      }
      if (autoArchiveSubagents !== false) {
        try {
          await ctx.get?.('workspaceRegistry')?.archiveSession?.(handle.sessionId)
        } catch {
          // Missing, unknown, or still-active sessions must not fail a run.
        }
      }
      await release(handle.sessionId)
    },

    /**
     * Release every child waiter, the session subscription, and all claims.
     *
     * Questions are settled here as well as in `dispose`, because a runtime can
     * be closed while a child turn (and therefore a live `ask_parent_session`
     * call) is still in flight.
     */
    async close() {
      try {
        off()
      } catch {
        // teardown is not an error
      }
      if (questionCoordinator !== undefined && typeof questionCoordinator.cancelChild === 'function'
        && typeof runId === 'string' && runId !== '') {
        for (const sessionId of [...actorMeta.keys()]) {
          try {
            await questionCoordinator.cancelChild(runId, sessionId, 'run_ended')
          } catch {
            // one stubborn waiter must not strand the rest
          }
        }
      }
      actorMeta.clear()
      for (const sessionId of [...held]) await release(sessionId)
    },
  }
}

/**
 * Build the `exec` the world reader needs: confine, then spawn, never a shell.
 *
 * @param {object} input
 * @param {object} input.sandbox `ctx.sandbox`
 * @param {object} input.sandboxPolicy `ctx.sandboxPolicy`
 * @param {object} input.subprocess `ctx.subprocess`
 * @param {object} [input.session] the calling Session, for its policy
 * @param {string} input.cwd
 * @param {AbortSignal} [input.signal] the workflow run's signal; aborting it
 *   terminates the world child exactly like the timeout does
 * @returns {(argv: readonly string[], options: { timeoutMs?: number }) => Promise<{ exitCode: number|null, stdout: string, stderr: string, timedOut?: boolean }>}
 */
export function createHostExec({ sandbox, sandboxPolicy, subprocess, session, cwd, signal }) {
  return async function exec(argv, { timeoutMs = 300_000 } = {}) {
    const policy = sandboxPolicy.resolve(session === undefined ? {} : { session })
    let spawnArgv = [...argv]
    if (policy.mode !== 'danger-full-access') {
      // `confine` takes the exact argv about to be spawned — never a shell
      // string — and returns what to spawn instead.
      const confined = await sandbox.confine(spawnArgv, {
        mode: policy.mode,
        workspaceRoot: policy.workspaceRoot,
        ...(policy.additionalWritableRoots === undefined
          ? {}
          : { additionalWritableRoots: policy.additionalWritableRoots }),
        ...(policy.sessionId === undefined ? {} : { sessionId: policy.sessionId }),
      })
      spawnArgv = confined.argv
    }

    const controller = new AbortController()
    // One signal for both reasons, because the provider only takes one: a run
    // abort must terminate the child just as a timeout does, while the reason
    // stays distinguishable so `timedOut` never lies about a cancelled run.
    const abortWith = (reason) => {
      if (controller.signal.aborted !== true) controller.abort(reason)
    }
    const onRunAbort = () => abortWith('run_aborted')
    if (signal?.aborted === true) abortWith('run_aborted')
    else signal?.addEventListener?.('abort', onRunAbort, { once: true })
    const timer = setTimeout(() => abortWith('timeout'), Math.max(1, timeoutMs))
    try {
      const handle = subprocess.spawn({
        argv: spawnArgv,
        cwd,
        stdio: {
          stdin: 'ignore',
          // Deliberately ABOVE the world limit (256 KiB): capping the transport at
          // the same number silently truncated a 300 KB stdout into a "successful"
          // read, so the caller could never detect the loss. The transport keeps a
          // bigger ceiling and the world layer rejects what exceeds its own.
          stdout: { maxBytes: 4 * 1024 * 1024, spill: { maxBytes: 16 * 1024 * 1024 } },
          stderr: { maxBytes: 4 * 1024 * 1024, spill: { maxBytes: 16 * 1024 * 1024 } },
        },
        graceMs: 2_000,
        signal: controller.signal,
      })
      const outcome = await handle.done
      const read = (name) => {
        const reader = handle.collected?.[name]
        if (reader === undefined) return { text: '', lossy: false }
        return reader.readFrom(0)
      }
      const stdout = read('stdout')
      const stderr = read('stderr')
      // Only the timeout reason is a timeout; a run abort also aborts the same
      // controller and must not be reported as one.
      const timedOut = controller.signal.aborted === true && controller.signal.reason === 'timeout'
      // A lossy read means bytes were dropped: report it instead of letting a
      // truncated string look like a complete output.
      const lossy = stdout.lossy === true || stderr.lossy === true
        || stdout.truncated === true || stderr.truncated === true
      return {
        exitCode: outcome.exitCode,
        stdout: stdout.text,
        stderr: stderr.text,
        ...(timedOut ? { timedOut: true } : {}),
        ...(lossy ? { truncated: true } : {}),
      }
    } finally {
      clearTimeout(timer)
      try {
        signal?.removeEventListener?.('abort', onRunAbort)
      } catch {
        // a signal that refuses removal still fires at most once
      }
    }
  }
}
