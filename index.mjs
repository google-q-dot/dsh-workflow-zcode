/**
 * `dsh-workflow-zcode` — run ZCode dynamic workflows (`.dwf.ts`) on DSH.
 *
 * This plugin is a **self-contained workflow engine**. It does not use
 * `ctx.workflowEngine` (`dsh-workflow-ptc`): the script runs in its own sandbox
 * child process, the journal is a local SQLite database, the subagents are
 * persistent sessions owned by this plugin, and the workspace surface is built
 * on `ctx.sandbox` + `ctx.subprocess`. The engine core lives in `src/engine/`
 * and is deliberately free of DSH imports; `src/engine/host-adapter.mjs` is the
 * only file that talks to the Host.
 *
 * Two model-facing tools:
 *
 * - `run_zcode_workflow` — compile a script or saved `.dwf.ts` file, run it, and
 *   return its value plus the reports and artifacts it published;
 * - `list_zcode_workflows` — list saved workflows visible from this Session.
 *
 * @module dsh-workflow-zcode
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'

import { compile, loadTypeScript } from './src/compiler.mjs'
import { FRONTMATTER_ERRORS, normalizeFrontmatter, parseFrontmatterYaml, resolveArgs, splitFrontmatter } from './src/frontmatter.mjs'
import { openJournal, RUN_STATUS } from './src/engine/journal.mjs'
import { createArtifactPublisher } from './src/engine/artifacts.mjs'
import { createArtifactStore } from './src/engine/storage.mjs'
import { createWorld } from './src/engine/world.mjs'
import { createActorPool } from './src/engine/actor-pool.mjs'
import { executeRun } from './src/engine/run-service.mjs'
import { createAgentRuntime, createChildProcess, createHostExec, resolveChildAgentOptions } from './src/engine/host-adapter.mjs'
import { jsonSafe } from './src/engine/json.mjs'
import { createTraceStore } from './src/engine/trace-projection.mjs'
import { createWorkflowControlService, WorkflowServiceError, ZCODE_SERVICE_NAME } from './src/engine/control-service.mjs'
import { readWorkflowSessionHistory } from './src/engine/session-history.mjs'
import { inputHash } from './src/engine/input-hash.mjs'
import { createParentWakeup } from './src/engine/parent-wakeup.mjs'
import { createQuestionCoordinator } from './src/engine/question-coordinator.mjs'

export const name = 'dsh-workflow-zcode'

/**
 * Everything the engine needs from the Host. All of it is required: without a
 * child-process service there is no sandbox, and without the Agent service there
 * are no subagents, so the plugin stays inactive rather than half-working.
 */
export const inject = {
  tools: { required: true },
  agents: { required: true },
  subagents: { required: true },
  sandbox: { required: true },
  sandboxPolicy: { required: true },
  subprocess: { required: true },
  sessions: { required: false },
  workingDirectory: { required: false },
  connection: { required: false },
  userQuestions: { required: false },
  // Archiving a finished subagent session; absent on a Host without the
  // registry, where auto-archival becomes a safe no-op.
  workspaceRegistry: { required: false },
  // Resolves an ordinary cold parent Session without creating a new identity.
  sessionController: { required: false },
  // Read-only transcript of an archived actor session.
  sessionQuery: { required: false },
  // Used only to offer the Host's real model catalog on the confirmation card;
  // the plugin still runs without it (manual `provider/model` remains).
  llm: { required: false },
}

const DEFAULTS = {
  runToolName: 'run_zcode_workflow',
  listToolName: 'list_zcode_workflows',
  resumeToolName: 'resume_zcode_workflow',
  replyToolName: 'reply_zcode_workflow',
  cancelToolName: 'cancel_zcode_workflow',
  typeCheck: true,
  confirmExecution: 'ask',
  maxTotalAgents: 200,
  // The origin's 最大并发数: simultaneous subagent turns, NOT the lifetime
  // agent ceiling. 13 is the dashboard's default; users can change it per run.
  maxConcurrency: 13,
  subagentModel: '',
  // Release every finished actor's session from the user's list by default.
  autoArchiveSubagents: true,
  // Cross-run reuse stays opt-in: a fresh run normally starts clean contexts.
  reuseSubagents: false,
  questionDelivery: 'followup',
  questionTimeoutMs: 30 * 60_000,
  globalWorkflowDir: '',
  projectWorkflowDir: '.zcode/workflows',
  journalFile: '',
  snapshotDir: '',
}

/** Build the complete JSON Schema root `tools.register()` expects. */
function toolParameters(properties, required = []) {
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

const DESCRIPTION = `Run a ZCode dynamic workflow: a TypeScript orchestration script that fans work out across subagents.

ZCode authoring surface:
- \`agent(name, persona)\` creates a NAMED subagent. Its session persists, so later asks on the same actor accumulate context. Reuse one handle (or a small fixed set) for a batch of sequential tasks; do not create a new \`agent()\` inside a loop just to make calls.
- \`await actor.ask<T>(instructions)\` runs one turn. With a \`T\` declared as a local \`interface\`, the value comes back schema-validated; without \`T\` it is the child's final text.
- \`await actor.close()\` releases that actor early: accepted asks finish in FIFO order, the session is disposed and archived, and later asks fail. Use it when a phase is finished with a role.
- A fresh run starts clean subagent contexts by default. Pass \`reuse_subagents: true\` to continue a NAMED actor from the most recent settled run in this same calling session when its name and persona match; anonymous actors are always new.
- \`phase("...")\` declares a phase; \`log("...")\` narrates; \`report(item, artifactId?)\` feeds a declared artifact.
- \`artifact.markdown(id, text, opts?)\` / \`artifact.file(id, path, opts?)\` publish deliverables (awaitable, catchable).
- \`artifact.chart|table|metrics|board(id, spec)\` DECLARE a dashboard fed by report() (synchronous, no await).
- \`world.run(command, args, { timeoutMs })\`, \`files.read/glob/grep\`, \`git.changedFiles/diff/status/log\` read the workspace read-only, without a shell.
- \`args\` holds the validated workflow arguments.

Submit either \`script\` (the body) or \`path\` (a saved \`.dwf.ts\` whose front matter declares the arguments).

Runs start in the BACKGROUND by default (\`wait: false\`): the tool returns a run id immediately, and this session is woken with the outcome when the run settles or a subagent needs your decision. Do not poll a background run.
- A subagent that needs the parent session calls \`ask_parent_session\`; answer it with \`reply_zcode_workflow({ run_id, request_id, answer })\`, or the user answers in the workflow panel.
- Stop a background run with \`cancel_zcode_workflow({ run_id })\` when the user asks you to.
- Pass \`wait: true\` only when this same turn genuinely needs the result; that mode blocks and honours the caller's cancellation.`

/**
 * Open the journal once per plugin instance. It is the run's source of truth:
 * the sidebar panel, the resume path and the failure history all read it.
 *
 * The journal is opened with the run's artifact store, so a prune can reclaim
 * the snapshots on disk together with the rows that point at them. Both must
 * name the same directory: the publisher writes snapshots under
 * `settings.snapshotDir` (or the default next to the journal file), and the
 * store removes exactly there.
 */
function openRunJournal(settings) {
  const file = settings.journalFile !== ''
    ? settings.journalFile
    : join(homedir(), '.dsh', 'zcode-workflow', 'runs.db')
  const artifactStore = createArtifactStore({
    journalFile: file,
    artifactRoot: settings.snapshotDir,
  })
  const journal = openJournal({ file, artifactStore })
  // A previous host process may have died mid-run. Those rows cannot make
  // progress any more; settle them now so the panel stops spinning and resume
  // can pick them up.
  try {
    journal.reconcileInterruptedRuns()
  } catch {
    // a corrupt or locked journal must not prevent the plugin from loading
  }
  return journal
}

export function apply(ctx, config = {}) {
  const merged = { ...DEFAULTS, ...(config ?? {}) }
  const settings = {
    runToolName: String(merged.runToolName),
    listToolName: String(merged.listToolName),
    resumeToolName: String(merged.resumeToolName),
    replyToolName: String(merged.replyToolName),
    cancelToolName: String(merged.cancelToolName),
    typeCheck: merged.typeCheck !== false,
    confirmExecution: resolveConfirmExecution(merged.confirmExecution),
    maxTotalAgents: Number(merged.maxTotalAgents ?? 200),
    maxConcurrency: Number(merged.maxConcurrency ?? 13),
    subagentModel: typeof merged.subagentModel === 'string' ? merged.subagentModel : '',
    autoArchiveSubagents: merged.autoArchiveSubagents !== false,
    reuseSubagents: merged.reuseSubagents === true,
    questionDelivery: merged.questionDelivery === 'steer' ? 'steer' : 'followup',
    questionTimeoutMs: merged.questionTimeoutMs === 0
      ? 0
      : (Number.isFinite(Number(merged.questionTimeoutMs)) && Number(merged.questionTimeoutMs) > 0
        ? Math.floor(Number(merged.questionTimeoutMs))
        : 30 * 60_000),
    globalWorkflowDir: merged.globalWorkflowDir || join(homedir(), '.zcode', 'workflows'),
    projectWorkflowDir: merged.projectWorkflowDir || '.zcode/workflows',
    journalFile: typeof merged.journalFile === 'string' ? merged.journalFile : '',
    snapshotDir: typeof merged.snapshotDir === 'string' ? merged.snapshotDir : '',
  }

  const journal = openRunJournal(settings)
  // A crash leaves ownership claims behind. Runs were settled above, so any
  // claim whose run is terminal is stale and would only block safe cleanup.
  try {
    journal.releaseSettledActorSessionLeases?.()
    journal.releaseSettledRunLeases?.()
  } catch {
    // a locked journal must not prevent the plugin from loading
  }
  ctx.effect?.(() => () => {
    // Abort first: a controller that is still driving a child would keep
    // writing into a journal we are about to close.
    for (const handle of activeRuns.values()) {
      handle.stopReason = 'the host unloaded the workflow plugin'
      abortLiveRun(handle, 'the host unloaded the workflow plugin')
    }
    try {
      wakeup.close?.()
    } catch {
      // stop attempts to deliver into a closing session
    }
    try {
      questionCoordinator.close?.()
    } catch {
      // waiters are process-local and are being torn down anyway
    }
    try {
      journal.close()
    } catch {
      // a double close during unload is harmless
    }
  }, 'dsh-workflow-zcode: journal')

  /** runId → live handle. A handle always carries `controller` plus optional
   * hot-update methods (`setMaxConcurrency`, `setAgentOptions`). A bare
   * AbortController is accepted for older callers and tests. */
  const activeRuns = new Map()
  /** parentSessionId → Set<runId>, for activity reporting and session-stop. */
  const runsBySession = new Map()
  /** runId → background execution Promise; keeps failures observed and unload drainable. */
  const inflightRuns = new Map()

  const controllerOf = (handle) => handle?.controller ?? handle
  const abortLiveRun = (handle, reason) => {
    const controller = controllerOf(handle)
    if (typeof controller?.abort !== 'function') return false
    try {
      controller.abort(reason)
      return true
    } catch {
      return false
    }
  }

  const trackRun = (runId, parentSessionId, handle) => {
    activeRuns.set(runId, handle)
    if (parentSessionId !== undefined) {
      let set = runsBySession.get(parentSessionId)
      if (set === undefined) {
        set = new Set()
        runsBySession.set(parentSessionId, set)
      }
      set.add(runId)
    }
  }
  const untrackRun = (runId, parentSessionId) => {
    activeRuns.delete(runId)
    const set = runsBySession.get(parentSessionId)
    if (set !== undefined) {
      set.delete(runId)
      if (set.size === 0) runsBySession.delete(parentSessionId)
    }
  }
  const tracking = { trackRun, untrackRun, activeRuns, inflightRuns }

  // The archive gate asks every owner what still runs before it writes an
  // archive. A background workflow belongs to its parent Session even while the
  // Agent turn itself is idle, so it must be reported or the archive would stop
  // work the user never asked to stop.
  ctx.on?.('workspace/session-activity', async (request, next) => {
    const rest = typeof next === 'function' ? await next() : []
    const sessionId = request?.sessionId ?? request?.session?.id
    const set = runsBySession.get(sessionId)
    if (set === undefined || set.size === 0) return rest
    // Only a detached attempt needs this family: a foreground run is already
    // covered by the Agent `turn` activity its tool call lives in.
    const backgroundIds = [...set].filter((runId) => activeRuns.get(runId)?.background === true)
    if (backgroundIds.length === 0) return rest
    const items = backgroundIds.map((runId) => {
      const run = safeGetRun(journal, runId)
      return { id: runId, label: run?.name ?? 'zcode-workflow' }
    })
    // Prepend rather than append: this listener's family is the reason the
    // caller is being refused, and consumers render the first entry.
    return [{ kind: 'zcode-workflow', items }, ...(Array.isArray(rest) ? rest : [])]
  })

  // Archiving or stopping a session must stop the work it started: the subagent
  // sessions this plugin owns hold write locks, and nothing else would end them.
  ctx.on?.('workspace/session-stop', (request) => {
    const sessionId = request?.sessionId ?? request?.session?.id
    const set = runsBySession.get(sessionId)
    if (set === undefined) return
    for (const runId of [...set]) {
      const handle = activeRuns.get(runId)
      if (handle !== undefined) {
        handle.stopReason = 'the owning session was stopped'
        abortLiveRun(handle, 'the owning session was stopped')
      }
    }
  })

  const store = createTraceStore(journal)

  const registryOf = () => ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
  // One wakeup pipeline for every outbound parent message: it owns archived and
  // cold-session policy, dedupes settlement notices per attempt, and never
  // unarchives a Session just to notify it.
  const wakeup = createParentWakeup({
    ctx,
    journal,
    questionDelivery: settings.questionDelivery,
    replyTool: settings.replyToolName,
  })
  // The coordinator owns only in-memory waiters; the journal row is the durable
  // request of record, so a host restart converges pending questions instead of
  // resurrecting them.
  const questionCoordinator = createQuestionCoordinator({ journal, wakeup, wakeTimeoutMs: settings.questionTimeoutMs })

  const archiveSubagentSession = async (sessionId, options = {}) => {
    const registry = registryOf()
    if (typeof registry?.archiveSession !== 'function') {
      throw new Error('workspaceRegistry.archiveSession is unavailable on this Host')
    }
    return registry.archiveSession(sessionId, { stopActivity: options.stopActivity === true })
  }
  // A lease, not a process-wide mutex: the SQLite row is the cross-process
  // claim, so a resume in another Host cannot race an archive for the session.
  const withActorSessionSafetyLock = async (sessionId, operation) => {
    if (typeof journal.claimActorSession !== 'function') return { acquired: false }
    const token = `cleanup:${randomUUID()}`
    const lease = journal.claimActorSession({ sessionId, runId: null, token })
    if (lease?.token !== token) return { acquired: false }
    try {
      return { acquired: true, value: await operation() }
    } finally {
      try {
        journal.releaseActorSession(token)
      } catch {
        // A failed release is visible as a stale lease, not as data loss.
      }
    }
  }

  const control = createWorkflowControlService({
    journal,
    activeRuns,
    questionCoordinator,
    launcher: {
      resume: (runId, overrides) => startResumeFromUi({
        ctx, settings, journal, tracking, wakeup, questionCoordinator, runId, overrides,
      }),
    },
    configure: (runId, overrides) => updateRunSettingsOnly({ ctx, journal, tracking, runId, overrides }),
    sessionPolicy: {
      get: (sessionId) => journal.isSessionAutoApproved(sessionId),
      set: (sessionId, enabled) => journal.setSessionAutoApprove(sessionId, enabled),
    },
    archiveSubagentSession,
    withActorSessionSafetyLock,
  })

  registerRunRoutes(ctx, store, {
    journal,
    activeRuns,
    questionCoordinator,
    replyQuestion: (args) => control.replyQuestion(args),
    archiveSettledSubagents: (args) => control.archiveSettledSubagents(args),
    deleteRun: (args) => control.deleteRun(args),
    sessionPolicy: {
      get: (sessionId) => journal.isSessionAutoApproved(sessionId),
      set: (sessionId, enabled) => journal.setSessionAutoApprove(sessionId, enabled),
    },
    launcher: {
      resume: (runId, overrides) => startResumeFromUi({
        ctx, settings, journal, tracking, wakeup, questionCoordinator, runId, overrides,
      }),
      configure: (runId, overrides) => configureRunFromUi({
        ctx, settings, journal, tracking, wakeup, questionCoordinator, runId, overrides,
      }),
    },
  })

  ctx.tools.register(defineRunTool(ctx, settings, journal, tracking, wakeup, questionCoordinator))
  ctx.tools.register(defineResumeTool(ctx, settings, journal, tracking, wakeup, questionCoordinator))
  ctx.tools.register(defineListTool(ctx, settings))
  ctx.tools.register(defineReplyTool(ctx, settings, journal, questionCoordinator))
  ctx.tools.register(defineCancelTool(ctx, settings, journal, tracking, questionCoordinator))

  // The optional public contract for other plugins (notably dsh-mcp-bridge).
  // `ctx.provide` unregisters it with this plugin's fiber; the bridge never
  // imports this package, it only probes the service name.
  if (typeof ctx.provide === 'function') ctx.provide(ZCODE_SERVICE_NAME, control)
}

function defineRunTool(ctx, settings, journal, tracking, wakeup, questionCoordinator) {
  return {
    name: settings.runToolName,
    description: DESCRIPTION,
    parameters: toolParameters({
      script: {
        type: 'string',
        description: 'The workflow body as TypeScript, without a front-matter block. Provide this or `path`.',
      },
      path: {
        type: 'string',
        description: 'A saved `.dwf.ts` workflow file, relative to the Session working directory or absolute.',
      },
      args: {
        type: 'object',
        additionalProperties: true,
        description: 'Workflow arguments. A saved file rejects unknown, missing and mistyped arguments before the run starts.',
      },
      name: {
        type: 'string',
        description: 'Display name for the run; defaults to the saved file name or `zcode-workflow`.',
      },
      max_total_agents: {
        type: 'number',
        description: 'Optional cap on subagent calls for this run (lifetime ceiling).',
      },
      max_concurrency: {
        type: 'number',
        description: 'Optional simultaneous subagent turns (1-64). Defaults to the plugin setting (13).',
      },
      subagent_model: {
        type: 'string',
        description: 'Optional subagent model as "provider/model", or "session" to follow the calling session model.',
      },
      dry_run: {
        type: 'boolean',
        description: 'Compile and report diagnostics, phases and the subagent/command inventory without running anything.',
      },
      reuse_subagents: {
        type: 'boolean',
        description:
          'Reuse a named actor session from the most recent settled run in this same calling session when its name and '
          + 'persona match. Default false: a new run starts with clean, independent subagent contexts.',
      },
      wait: {
        type: 'boolean',
        description:
          'False (default) runs the workflow in the background and returns immediately; you will be woken when it '
          + 'finishes or a subagent asks you a question. True blocks this tool call until the run settles and respects '
          + 'the caller\'s cancellation. Use true only when you explicitly need the result in this same turn.',
      },
    }),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: renderEnvelope(value) }]
      },
    },
    async execute(args, exec) {
      // The Host rejects a return value that is not losslessly JSON; a single
      // `undefined` key anywhere in the envelope would fail the whole call.
      return jsonSafe(await runWorkflowTool(ctx, settings, journal, tracking, wakeup, questionCoordinator, args, exec))
    },
  }
}

function defineResumeTool(ctx, settings, journal, tracking, wakeup, questionCoordinator) {
  return {
    name: settings.resumeToolName,
    description:
      'Resume a ZCode workflow run that failed or was cancelled, reusing everything it already completed. '
      + 'Nodes whose recorded input still matches are replayed from the journal at zero token cost; '
      + 'subagent sessions are reattached, not recreated. Refuses a run whose script no longer compiles to the recorded hash.',
    parameters: toolParameters({
      run_id: {
        type: 'string',
        description: 'The run id returned by a previous run_zcode_workflow call.',
      },
      allow_rehydrate: {
        type: 'boolean',
        description:
          'Continue with a fresh subagent session when a recorded one is gone. That loses the actor\'s earlier turns, '
          + 'so the default is to fail with actor_session_missing.',
      },
      max_concurrency: {
        type: 'number',
        description: 'Optional new simultaneous-subagent limit for the resumed attempt (1-64).',
      },
      subagent_model: {
        type: 'string',
        description: 'Optional subagent model override for the resumed attempt ("provider/model" or "session").',
      },
      wait: {
        type: 'boolean',
        description:
          'False (default) resumes in the background and returns immediately; you will be woken on settlement. True '
          + 'blocks until the attempt settles and respects the caller\'s cancellation.',
      },
    }, ['run_id']),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: renderEnvelope(value) }]
      },
    },
    async execute(args, exec) {
      return jsonSafe(await resumeWorkflowTool(ctx, settings, journal, tracking, wakeup, questionCoordinator, args, exec))
    },
  }
}

async function resumeWorkflowTool(ctx, settings, journal, tracking, wakeup, questionCoordinator, args, exec) {
  const parentAgent = exec.agent
  if (parentAgent === undefined) {
    return { error: { message: 'resuming a workflow needs a calling agent (exec.agent was undefined)' } }
  }
  const runId = typeof args?.run_id === 'string' ? args.run_id.trim() : ''
  if (runId === '') return { error: { message: 'run_id is required' } }

  const run = journal.getRun(runId)
  if (run === undefined) return { error: { message: `no run \`${runId}\` in this journal` } }
  // Scope: a run belongs to the Session that started it.
  if (run.parentSessionId !== parentAgent.id) {
    return { error: { message: `run \`${runId}\` belongs to another session and cannot be resumed here` } }
  }
  if (run.status !== RUN_STATUS.failed && run.status !== RUN_STATUS.cancelled) {
    return {
      error: {
        message: `run \`${runId}\` is ${run.status}; only a failed or cancelled run can be resumed`,
      },
    }
  }
  if (run.plan === undefined || run.plan === null || typeof run.plan.source !== 'string') {
    return {
      error: {
        message:
          `run \`${runId}\` was recorded before resumable journals existed (no plan); start a new run instead`,
      },
    }
  }
  if (typeof run.scriptHash !== 'string' || run.scriptHash === '') {
    return { error: { message: `run \`${runId}\` has no script hash; it cannot be verified for resume` } }
  }

  const loadedTs = loadTypeScript()
  if (loadedTs.ok !== true) return { error: { message: loadedTs.message } }
  const compiled = compile({ body: run.plan.source, facade: await facadeText(), ts: loadedTs.ts, bodyLineOffset: 0 })
  if (compiled.ok !== true) {
    return {
      error: {
        message: `the recorded script no longer compiles; nothing was resumed.\n${formatDiagnostics(compiled.diagnostics ?? [])}`,
      },
    }
  }
  // The lowered text must be byte-identical: a compiler change that alters
  // lowering would make the recorded nodes mean something different.
  if (scriptHashOf(compiled.code) !== run.scriptHash) {
    return {
      error: {
        name: 'ScriptHashMismatch',
        code: 'script_mismatch',
        message:
          `run \`${runId}\` was recorded with a different lowered script (hash ${run.scriptHash.slice(0, 12)}…); `
          + 'resuming would mix two versions. Start a new run instead.',
      },
    }
  }

  // Per-call overrides become part of the stored plan, exactly like the UI's
  // configure action, so a later resume keeps them. Validate before confirming
  // so an unapproved resume leaves the journal untouched.
  const overrides = {}
  if (args?.max_concurrency !== undefined) overrides.maxConcurrency = args.max_concurrency
  if (typeof args?.subagent_model === 'string' && args.subagent_model.trim() !== '') {
    overrides.subagentModel = args.subagent_model
  }
  let mergedOverrides
  let candidatePlan = run.plan
  if (Object.keys(overrides).length > 0) {
    try {
      mergedOverrides = applyPlanSettings(run.plan, overrides)
    } catch (error) {
      return { error: { message: messageOf(error) } }
    }
    if (mergedOverrides.changes.length > 0) candidatePlan = mergedOverrides.plan
  }

  const confirmation = await confirmWorkflowExecution({
    ctx,
    settings,
    journal,
    exec,
    parentAgent,
    mode: 'resume',
    workflowId: run.name ?? 'zcode-workflow',
    runId,
    resumeCount: run.resumeCount ?? 0,
    sourcePath: candidatePlan.sourcePath ?? null,
    directory: run.cwd,
    description: candidatePlan.description ?? null,
    phases: candidatePlan.phases ?? compiled.phases ?? [],
    actors: candidatePlan.actors ?? compiled.actors ?? [],
    commands: compiled.commands ?? [],
    args: run.args,
    maxConcurrency: candidatePlan.maxConcurrency ?? run.capsMaxConcurrency ?? settings.maxConcurrency,
    subagentModel: candidatePlan.subagentModel ?? resolveSubagentModel(settings.subagentModel),
    source: run.plan.source,
  })
  if (confirmation.approved !== true) return confirmation.result
  if (exec.signal?.aborted === true) {
    return {
      workflowId: run.name ?? 'zcode-workflow',
      runId,
      executed: false,
      error: {
        code: 'cancelled',
        message: 'the calling tool step was cancelled before the workflow resume started',
      },
    }
  }

  let effectivePlan = mergedOverrides?.changes?.length > 0 ? mergedOverrides.plan : run.plan
  let planChanges = mergedOverrides?.changes ?? []
  const chosenModel = confirmation.subagentModel
  if (chosenModel !== undefined && modelValue(chosenModel) !== modelValue(effectivePlan.subagentModel)) {
    const applied = applyPlanSettings(effectivePlan, { subagentModel: modelValue(chosenModel) })
    effectivePlan = applied.plan
    // The confirmation choice is the last word on the model field.
    planChanges = [
      ...planChanges.filter((change) => change.field !== 'subagentModel'),
      ...applied.changes,
    ]
  }
  if (planChanges.length > 0) {
    journal.updatePlan(runId, effectivePlan)
    journal.setRunCaps(runId, effectivePlan.maxConcurrency ?? run.capsMaxConcurrency)
    journal.appendEvent(runId, 'run-configured', {
      at: Date.now(),
      origin: mergedOverrides?.changes?.length > 0 ? 'tool' : 'confirmation',
      changes: planChanges,
    })
  }

  const actors = journal.listActors(runId)
  const resumeSessions = new Map(
    actors.filter((actor) => typeof actor.sessionId === 'string' && actor.sessionId !== '')
      .map((actor) => [`${actor.siteId}@${actor.ordinal}`, actor.sessionId]),
  )

  if (tracking.activeRuns?.has(runId) === true) {
    return { error: { code: 'workflow_run_busy', message: `run \`${runId}\` is already executing in this host` } }
  }
  const ownerToken = `${process.pid}:${randomUUID()}`
  if (typeof journal.takeRunLease === 'function' && journal.takeRunLease(runId, ownerToken) !== true) {
    return { error: { code: 'workflow_run_busy', message: `run \`${runId}\` is already owned by another live workflow host` } }
  }
  try {
    journal.markResumed(runId)
    journal.appendEvent(runId, 'run-resumed', {
      resumeCount: run.resumeCount + 1,
      sessions: resumeSessions.size,
    })
  } catch (error) {
    journal.releaseRun?.(runId, ownerToken)
    throw error
  }

  const background = args?.wait !== true
  const attemptId = `attempt-${Date.now().toString(36)}-${randomUUID()}`
  const execution = executeCompiledRun({
    ctx, settings, journal, tracking, exec,
    runId,
    cwd: run.cwd ?? (await workingDirectoryOf(ctx, exec)),
    workflowId: run.name ?? 'zcode-workflow',
    sourcePath: null,
    args: run.args ?? {},
    plan: effectivePlan,
    diagnostics: [],
    replay: true,
    allowRehydrate: args?.allow_rehydrate === true,
    resumeSessions,
    ownerToken,
    background,
    parentSessionId: parentAgent.id,
    questionCoordinator,
    attemptId,
  })
  if (!background) {
    try {
      return await execution
    } catch (error) {
      // A setup failure before executeCompiledRun's own cleanup boundary must
      // not leak the lease the caller already took.
      try {
        journal.releaseRun?.(runId, ownerToken)
      } catch {
        // a double release during teardown is harmless
      }
      throw error
    }
  }

  superviseBackgroundAttempt({
    execution,
    runId,
    parentSessionId: parentAgent.id,
    workflowId: run.name ?? 'zcode-workflow',
    attemptId,
    ownerToken,
    journal,
    wakeup,
    inflightRuns: tracking.inflightRuns,
  })
  return {
    runId,
    status: RUN_STATUS.running,
    background: true,
    resumed: true,
    workflow: run.name ?? 'zcode-workflow',
    phases: effectivePlan.phases ?? [],
    actors: effectivePlan.actors ?? [],
    message:
      'The workflow resumed in the background. Do not poll it; the system wakes this session when it settles '
      + 'or a subagent needs your decision.',
  }
}

/**
 * Start a resume from the desktop UI (no model turn involved).
 *
 * The tool path has a calling Agent; a UI click does not, so the parent is
 * looked up by session id and falls back to a minimal identity. Execution is
 * intentionally NOT awaited: the route returns the run id immediately and the
 * panel polls, exactly like a tool-launched run.
 */
async function startResumeFromUi({ ctx, settings, journal, tracking, wakeup, questionCoordinator, runId, overrides = {}, parentAgent }) {
  const run = journal.getRun(runId)
  if (run === undefined) throw new Error(`no run \`${runId}\` in this journal`)
  if (run.status !== RUN_STATUS.failed && run.status !== RUN_STATUS.cancelled) {
    throw new Error(`run \`${runId}\` is ${run.status}; only a failed or cancelled run can be resumed`)
  }
  if (run.plan === undefined || run.plan === null || typeof run.plan.source !== 'string') {
    throw new Error(`run \`${runId}\` has no stored plan and cannot be resumed`)
  }
  if (typeof run.scriptHash !== 'string' || run.scriptHash === '') {
    throw new Error(`run \`${runId}\` has no script hash and cannot be resumed`)
  }
  const loadedTs = loadTypeScript()
  if (loadedTs.ok !== true) throw new Error(loadedTs.message)
  const compiled = compile({ body: run.plan.source, facade: await facadeText(), ts: loadedTs.ts, bodyLineOffset: 0 })
  if (compiled.ok !== true) throw new Error('the recorded script no longer compiles')
  if (scriptHashOf(compiled.code) !== run.scriptHash) throw new Error('the recorded script hash no longer matches')

  const { plan, changes } = applyPlanSettings(run.plan, overrides)
  if (changes.length > 0) {
    journal.updatePlan(runId, plan)
    journal.setRunCaps(runId, plan.maxConcurrency ?? run.capsMaxConcurrency)
    journal.appendEvent(runId, 'run-configured', {
      at: Date.now(),
      origin: 'ui',
      changes,
    })
  }

  const actors = journal.listActors(runId)
  const resumeSessions = new Map(
    actors.filter((actor) => typeof actor.sessionId === 'string' && actor.sessionId !== '')
      .map((actor) => [`${actor.siteId}@${actor.ordinal}`, actor.sessionId]),
  )
  const agentsService = ctx.get?.('agents') ?? ctx.agents
  const parent = parentAgent
    ?? agentsService?.get?.(run.parentSessionId)
    ?? { id: run.parentSessionId }
  const directory = run.cwd ?? await workingDirectoryOf(ctx, { agent: parent })

  if (tracking.activeRuns?.has(runId) === true) {
    throw new Error(`run \`${runId}\` is already executing in this host`)
  }
  const ownerToken = `${process.pid}:${randomUUID()}`
  if (typeof journal.takeRunLease === 'function' && journal.takeRunLease(runId, ownerToken) !== true) {
    throw new Error(`run \`${runId}\` is already owned by another live workflow host`)
  }
  try {
    journal.markResumed(runId)
    journal.appendEvent(runId, 'run-resumed', { resumeCount: run.resumeCount + 1, sessions: resumeSessions.size, origin: 'ui' })
  } catch (error) {
    journal.releaseRun?.(runId, ownerToken)
    throw error
  }

  const background = true
  const attemptId = `attempt-${Date.now().toString(36)}-${randomUUID()}`
  const execution = executeCompiledRun({
    ctx, settings, journal, tracking,
    exec: { agent: parent },
    runId,
    cwd: directory,
    workflowId: run.name ?? 'zcode-workflow',
    sourcePath: plan.sourcePath ?? null,
    args: run.args ?? {},
    plan,
    diagnostics: [],
    replay: true,
    allowRehydrate: overrides.allowRehydrate === true,
    resumeSessions,
    ownerToken,
    background,
    parentSessionId: run.parentSessionId,
    questionCoordinator,
    attemptId,
  })
  // The route has already returned; supervision observes the failure, settles
  // the row if setup could not, and wakes the parent on settlement.
  superviseBackgroundAttempt({
    execution,
    runId,
    parentSessionId: run.parentSessionId,
    workflowId: run.name ?? 'zcode-workflow',
    attemptId,
    ownerToken,
    journal,
    wakeup,
    inflightRuns: tracking.inflightRuns,
  })
  return { runId, resumed: true, planned: true }
}

/**
 * The live Agent for a run's parent session, when the Host still has it.
 * A UI-launched run may outlive the Agent object, so a minimal `{ id }`
 * identity is the fallback the rest of the engine already understands.
 */
function parentAgentFor(ctx, sessionId) {
  try {
    const agents = ctx?.get?.('agents') ?? ctx?.agents
    return agents?.get?.(sessionId) ?? { id: sessionId }
  } catch {
    return { id: sessionId }
  }
}

/**
 * Push one plan's settings into a live run.
 *
 * The pool's semaphore can change immediately; a model switch goes through the
 * runtime, which updates existing children and if possible their next turn.
 * Returns the effective `live` flag plus the runtime's own report, so callers
 * can say `live: false` and WHY instead of claiming a hot update that never
 * happened.
 */
async function applyLiveSettings({ ctx, run, plan, changes, handle }) {
  if (handle === undefined || handle === null) {
    return {
      live: false,
      report: {
        live: false,
        reason: 'this process holds no live handle for the run (it may have been started by another process); settings were persisted for the next attempt',
      },
    }
  }
  let live = false
  let requested = 0
  let applied = 0
  let report
  if (changes.some((change) => change.field === 'maxConcurrency')) {
    requested += 1
    if (typeof handle.setMaxConcurrency === 'function') {
      handle.setMaxConcurrency(plan.maxConcurrency)
      applied += 1
    }
  }
  if (changes.some((change) => change.field === 'subagentModel')) {
    requested += 1
    let result
    let invoked = false
    if (plan.subagentModel?.mode === 'session' && typeof handle.setSubagentModel === 'function') {
      // "Follow the session model" is a live policy, not a snapshot: each later
      // turn re-reads the parent's current route instead of keeping the route
      // the parent had when Apply was clicked.
      invoked = true
      result = await handle.setSubagentModel('session')
    } else if (typeof handle.setAgentOptions === 'function') {
      invoked = true
      result = await handle.setAgentOptions(resolveRunAgentOptions(plan, parentAgentFor(ctx, run.parentSessionId)))
    }
    if (result !== undefined) {
      report = result
      // A runtime on an older Host can persist the plan yet be unable to switch
      // an agent that is already alive; it reports that instead of pretending.
      if (result?.live !== false) applied += 1
    } else if (invoked) {
      // A handle that returns nothing still accepted the call (older callers).
      applied += 1
    }
  }
  live = requested > 0 && applied === requested
  if (!live && report === undefined) {
    report = { live: false, reason: 'this live run has no handle for the requested setting' }
  }
  return { live, report }
}

/**
 * Update a settled run's plan/caps without starting it.
 *
 * A `pending` or `running` run is updated IN PLACE: the journal changes, and
 * the execution's live handle applies the concurrency window / model route to
 * the work that is already happening. It is never stopped, replayed, or given
 * a new run id.
 *
 * This is the service counterpart of `configureRunFromUi`: the MCP caller asked
 * for a configuration change, not for a new turn, so `resumeRun` is a separate
 * action. Completed runs are rejected because rewriting their plan would mix
 * two attempts.
 */
async function updateRunSettingsOnly({ ctx, journal, tracking, runId, overrides = {} }) {
  const run = journal.getRun(runId)
  if (run === undefined) throw new WorkflowServiceError('WORKFLOW_RUN_NOT_FOUND', `no run \`${runId}\` in this journal`)
  if (run.status === 'completed') {
    throw new WorkflowServiceError('WORKFLOW_BAD_STATE', `run \`${runId}\` completed; start a new workflow instead of rewriting it`)
  }
  if (run.plan === undefined || run.plan === null) {
    throw new WorkflowServiceError('WORKFLOW_BAD_STATE', `run \`${runId}\` has no stored plan and cannot be configured`)
  }
  const { plan, changes } = applyPlanSettings(run.plan, overrides)
  if (changes.length === 0) {
    return {
      changed: false,
      live: false,
      changes: [],
      maxConcurrency: plan.maxConcurrency ?? run.capsMaxConcurrency,
      subagentModel: plan.subagentModel?.label ?? null,
    }
  }
  journal.updatePlan(runId, plan)
  journal.setRunCaps(runId, plan.maxConcurrency ?? run.capsMaxConcurrency)
  journal.appendEvent(runId, 'run-configured', { at: Date.now(), origin: 'mcp', changes })
  const isLive = run.status === RUN_STATUS.running || run.status === RUN_STATUS.pending
  const applied = isLive
    ? await applyLiveSettings({
      ctx,
      run,
      plan,
      changes,
      handle: tracking?.activeRuns?.get(runId),
    })
    : { live: false, report: undefined }
  return {
    changed: true,
    live: applied.live,
    ...(applied.report === undefined ? {} : { liveReport: applied.report }),
    changes,
    maxConcurrency: plan.maxConcurrency ?? run.capsMaxConcurrency,
    subagentModel: plan.subagentModel?.label ?? null,
  }
}

/**
 * Apply settings from the UI.
 *
 * Live runs are reconfigured in place. A settled failed/cancelled run resumes
 * with the new plan; a completed run becomes a successor (`resumedFrom`).
 */
async function configureRunFromUi({ ctx, settings, journal, tracking, wakeup, questionCoordinator, runId, overrides = {} }) {
  const run = journal.getRun(runId)
  if (run === undefined) throw new Error(`no run \`${runId}\` in this journal`)
  if (run.plan === undefined || run.plan === null || typeof run.plan.source !== 'string') {
    throw new Error(`run \`${runId}\` has no stored plan and cannot be configured`)
  }
  const { plan, changes } = applyPlanSettings(run.plan, overrides)
  if (changes.length === 0) {
    return {
      runId,
      live: false,
      changed: false,
      changes: [],
      maxConcurrency: plan.maxConcurrency ?? run.capsMaxConcurrency,
      subagentModel: plan.subagentModel?.label ?? null,
    }
  }

  if (run.status === RUN_STATUS.running || run.status === RUN_STATUS.pending) {
    // Hot update: the same run keeps going. No stop, no replay, no new run id.
    journal.updatePlan(runId, plan)
    journal.setRunCaps(runId, plan.maxConcurrency ?? run.capsMaxConcurrency)
    journal.appendEvent(runId, 'run-configured', { at: Date.now(), origin: 'ui', changes })
    const applied = await applyLiveSettings({
      ctx,
      run,
      plan,
      changes,
      handle: tracking?.activeRuns?.get(runId),
    })
    return {
      runId,
      live: applied.live,
      ...(applied.report === undefined ? {} : { liveReport: applied.report }),
      changed: true,
      changes,
      maxConcurrency: plan.maxConcurrency ?? run.capsMaxConcurrency,
      subagentModel: plan.subagentModel?.label ?? null,
    }
  }

  if (run.status === 'failed' || run.status === 'cancelled') {
    // Resuming the same run: the settings belong to it.
    journal.updatePlan(runId, plan)
    journal.setRunCaps(runId, plan.maxConcurrency ?? run.capsMaxConcurrency)
    journal.appendEvent(runId, 'run-configured', { at: Date.now(), origin: 'ui', changes })
    const resumed = await startResumeFromUi({
      ctx, settings, journal, tracking, wakeup, questionCoordinator, runId, overrides, parentAgent: undefined,
    })
    return { ...resumed, changes }
  }
  // completed → a NEW successor run. The old run is history: never rewrite its
  // plan/caps, and record the settings change on the run the user will see.
  const newId = `dwfrun-${randomUUID()}`
  journal.createRun({
    id: newId,
    parentSessionId: run.parentSessionId,
    cwd: run.cwd,
    name: run.name,
    scriptText: run.scriptText,
    scriptHash: run.scriptHash,
    plan,
    args: run.args,
    resumedFrom: runId,
    capsMaxConcurrency: plan.maxConcurrency ?? 13,
  })
  journal.appendEvent(newId, 'run-configured', { at: Date.now(), origin: 'ui', changes })
  const agentsService = ctx.get?.('agents') ?? ctx.agents
  const parent = agentsService?.get?.(run.parentSessionId) ?? { id: run.parentSessionId }
  const background = true
  const attemptId = `attempt-${Date.now().toString(36)}-${randomUUID()}`
  const execution = executeCompiledRun({
    ctx, settings, journal, tracking,
    exec: { agent: parent },
    runId: newId,
    cwd: run.cwd,
    workflowId: run.name ?? 'zcode-workflow',
    sourcePath: plan.sourcePath ?? null,
    args: run.args ?? {},
    plan,
    diagnostics: [],
    replay: false,
    background,
    parentSessionId: run.parentSessionId,
    questionCoordinator,
    attemptId,
  })
  superviseBackgroundAttempt({
    execution,
    runId: newId,
    parentSessionId: run.parentSessionId,
    workflowId: run.name ?? 'zcode-workflow',
    attemptId,
    journal,
    wakeup,
    inflightRuns: tracking.inflightRuns,
  })
  return { runId: newId, resumedFrom: runId, relaunched: true, changes }
}

function defineListTool(ctx, settings) {
  return {
    name: settings.listToolName,
    description:
      'List saved ZCode workflows (`.dwf.ts`) visible from this Session: the working-directory `.zcode/workflows` '
      + 'directory and the global ZCode workflow directory. Returns each workflow\'s name, description, whenToUse and declared arguments.',
    parameters: toolParameters({
      query: { type: 'string', description: 'Optional case-insensitive filter over the name and description.' },
    }),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const rows = value?.workflows ?? []
        if (rows.length === 0) {
          const searched = (value?.searchedIn ?? []).map((root) => `- ${root.scope}: ${root.dir}`).join('\n')
          return [{ type: 'text', text: `No saved ZCode workflows were found. Searched:\n${searched}` }]
        }
        const lines = rows.map((row) => {
          const declared = row.args === undefined || Object.keys(row.args).length === 0
            ? ''
            : ` args: ${Object.keys(row.args).join(', ')}`
          return `- ${row.name} — ${row.description}${declared}\n  ${row.path}`
        })
        return [{ type: 'text', text: `Saved ZCode workflows (${rows.length}):\n${lines.join('\n')}` }]
      },
    },
    async execute(args, exec) {
      const directory = await workingDirectoryOf(ctx, exec)
      const roots = workflowRoots(settings, directory)
      const workflows = await scanWorkflows(settings, directory, args?.query)
      return jsonSafe({ workflows, searchedIn: roots })
    },
  }
}

function defineReplyTool(ctx, settings, journal, questionCoordinator) {
  return {
    name: settings.replyToolName,
    description:
      'Answer a pending question raised by a workflow subagent through ask_parent_session. '
      + 'Use the run_id and request_id from the notification, or from the workflow panel. '
      + 'Only the session that owns the run may answer, and only while that run is still running. '
      + 'If the user must decide, ask the user first and send their decision here.',
    parameters: toolParameters({
      run_id: { type: 'string', description: 'The workflow run that asked the question.' },
      request_id: { type: 'string', description: 'The pending question id from the notification.' },
      answer: { type: 'string', description: 'The answer the waiting subagent should receive. Must not be empty.' },
    }, ['run_id', 'request_id', 'answer']),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (value?.ok === true) {
          return [{
            type: 'text',
            text: `answer delivered for ${value.question?.requestId ?? 'the workflow question'}; the waiting subagent continues.`,
          }]
        }
        const reason = value?.reason ?? value?.error?.code ?? 'the question could not be answered'
        return [{ type: 'text', text: `reply_zcode_workflow refused: ${String(reason)}` }]
      },
    },
    async execute(args, exec) {
      const runId = typeof args?.run_id === 'string' ? args.run_id.trim() : ''
      const requestId = typeof args?.request_id === 'string' ? args.request_id.trim() : ''
      const answer = typeof args?.answer === 'string' ? args.answer.trim() : ''
      if (runId === '' || requestId === '') {
        return { ok: false, reason: 'bad_request', error: { code: 'bad_request', message: 'run_id and request_id are required' } }
      }
      if (answer === '') {
        return { ok: false, reason: 'invalid_answer', error: { code: 'invalid_answer', message: 'answer must not be empty' } }
      }
      const sessionId = exec?.agent?.id
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { ok: false, reason: 'bad_request', error: { code: 'bad_request', message: 'this tool needs a calling agent' } }
      }
      const run = safeGetRun(journal, runId)
      if (run === undefined) {
        return { ok: false, reason: 'not_found', error: { code: 'not_found', message: `no run \`${runId}\` in this journal` } }
      }
      if (run.parentSessionId !== sessionId) {
        return {
          ok: false,
          reason: 'parent_mismatch',
          error: { code: 'parent_mismatch', message: 'only the session that owns this workflow run may answer its questions' },
        }
      }
      if (run.status !== RUN_STATUS.running && run.status !== RUN_STATUS.pending) {
        return {
          ok: false,
          reason: 'not_running',
          error: { code: 'not_running', message: `run \`${runId}\` is ${run.status}; it cannot answer a question` },
        }
      }
      if (typeof questionCoordinator?.reply !== 'function') {
        return { ok: false, reason: 'coordinator_not_ready', error: { code: 'coordinator_not_ready', message: 'this run is not accepting answers' } }
      }
      try {
        const verdict = questionCoordinator.reply({
          runId,
          requestId,
          sessionId,
          answer,
          answeredBy: 'parent-model',
        })
        if (verdict?.ok !== true) {
          return jsonSafe(verdict)
        }
        // The coordinator accepts before its durable CAS finishes. Re-read the
        // committed row so a run that settled in that window is a conflict, not
        // a success the waiting child never receives.
        const stored = journal.getQuestion?.(requestId)
        if (stored === null || stored === undefined || stored.status !== 'answered'
          || stored.answer !== answer) {
          return {
            ok: false,
            reason: 'reply_mismatch',
            error: {
              code: 'reply_mismatch',
              message: 'the answer was not committed; the run may have stopped',
            },
          }
        }
        return jsonSafe({ ...verdict, question: stored })
      } catch (error) {
        return { ok: false, reason: 'reply_failed', error: { code: 'reply_failed', message: messageOf(error) } }
      }
    },
  }
}

function defineCancelTool(ctx, settings, journal, tracking, questionCoordinator) {
  return {
    name: settings.cancelToolName,
    description:
      'Stop a running ZCode workflow that belongs to this session. '
      + 'Use it when the user explicitly asks to stop the background run; the run settles as cancelled and wakes this '
      + 'session once with the cancelled outcome. Pending subagent questions of that run are cancelled.',
    parameters: toolParameters({
      run_id: { type: 'string', description: 'The workflow run to stop.' },
    }, ['run_id']),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (value?.cancelled === true) {
          return [{ type: 'text', text: `workflow ${value.runId} is stopping.` }]
        }
        return [{ type: 'text', text: `cancel_zcode_workflow refused: ${String(value?.error?.message ?? 'the run is not running')}` }]
      },
    },
    async execute(args, exec) {
      const runId = typeof args?.run_id === 'string' ? args.run_id.trim() : ''
      if (runId === '') return { error: { code: 'bad_request', message: 'run_id is required' } }
      const sessionId = exec?.agent?.id
      const run = safeGetRun(journal, runId)
      if (run === undefined) return { error: { code: 'not_found', message: `no run \`${runId}\` in this journal` } }
      if (typeof sessionId !== 'string' || run.parentSessionId !== sessionId) {
        return { error: { code: 'forbidden', message: 'run belongs to another session and cannot be cancelled here' } }
      }
      const handle = tracking.activeRuns?.get(runId)
      const controller = handle?.controller ?? handle
      if (handle === undefined || typeof controller?.abort !== 'function') {
        return { error: { code: 'not_running', message: `run \`${runId}\` is ${run.status}; only a running run can be stopped` } }
      }
      if (handle !== null && typeof handle === 'object') handle.stopReason = 'cancelled by the parent session'
      try {
        controller.abort('cancelled through cancel_zcode_workflow')
      } catch (error) {
        return { error: { code: 'cancel_failed', message: messageOf(error) } }
      }
      try {
        await questionCoordinator?.cancelRun?.(runId, 'run_cancelled')
      } catch {
        // the run abort already settles the waiting tools
      }
      return { runId, status: 'cancelling', cancelled: true }
    },
  }
}

async function runWorkflowTool(ctx, settings, journal, tracking, wakeup, questionCoordinator, args, exec) {
  const directory = await workingDirectoryOf(ctx, exec)
  const loaded = await loadSource(settings, args, directory)
  if (loaded.fail !== undefined) return loaded.fail

  const { body, bodyLineOffset, meta, resolvedArgs, sourcePath } = loaded
  const workflowId = args?.name
    ?? (sourcePath === undefined ? 'zcode-workflow' : basename(sourcePath).replace(/\.dwf\.ts$/u, ''))

  const diagnostics = []
  let compiled
  if (settings.typeCheck) {
    const loadedTs = loadTypeScript()
    if (loadedTs.ok !== true) return { error: { message: loadedTs.message } }
    compiled = compile({ body, facade: await facadeText(), ts: loadedTs.ts, bodyLineOffset })
  } else {
    compiled = { ok: true, diagnostics: [], code: body, askSchemas: [], commands: [], phases: [], actors: [], artifacts: [], sites: {} }
  }
  diagnostics.push(...(compiled.diagnostics ?? []))

  if (args?.dry_run === true) {
    // `dryRun` marks this shape for the renderer, and the compile-time artifact
    // SITES are named separately from a run's published artifacts: the same key
    // used for both is what made a dry run print "artifact#1 (undefined)".
    return {
      dryRun: true,
      workflowId,
      sourcePath: sourcePath ?? null,
      ok: compiled.ok,
      phases: compiled.phases ?? [],
      actors: compiled.actors ?? [],
      askSchemas: (compiled.askSchemas ?? []).length,
      commands: compiled.commands ?? [],
      artifactSites: compiled.artifacts ?? [],
      sites: compiled.sites ?? {},
      diagnostics,
    }
  }
  if (compiled.ok !== true) {
    return {
      error: {
        message: `the ZCode workflow ${sourcePath === undefined ? 'script' : `\`${sourcePath}\``} did not compile; nothing was executed.\n${formatDiagnostics(diagnostics)}`,
      },
    }
  }

  const parentAgent = exec.agent
  if (parentAgent === undefined) {
    return { error: { message: 'the ZCode workflow tool needs a calling agent (exec.agent was undefined)' } }
  }

  const runId = `dwfrun-${randomUUID()}`
  const maxConcurrency = resolveMaxConcurrency(settings, args)
  const subagentModel = resolveSubagentModel(
    typeof args?.subagent_model === 'string' && args.subagent_model.trim() !== ''
      ? args.subagent_model
      : settings.subagentModel,
  )
  if (subagentModel.mode === 'invalid') {
    return { error: { message: subagentModel.message } }
  }

  const confirmation = await confirmWorkflowExecution({
    ctx,
    settings,
    journal,
    exec,
    parentAgent,
    mode: 'run',
    workflowId,
    sourcePath: sourcePath ?? null,
    directory,
    description: typeof meta?.description === 'string' ? meta.description : null,
    phases: compiled.phases ?? [],
    actors: compiled.actors ?? [],
    commands: compiled.commands ?? [],
    args: resolvedArgs,
    maxConcurrency,
    subagentModel,
    source: body,
  })
  if (confirmation.approved !== true) return confirmation.result
  if (exec.signal?.aborted === true) {
    return {
      workflowId,
      executed: false,
      error: {
        code: 'cancelled',
        message: 'the calling tool step was cancelled before the workflow run started',
      },
    }
  }
  const chosenModel = confirmation.subagentModel ?? subagentModel

  const plan = {
    // Everything a later resume needs, stored once so it never depends on the
    // original file still existing or on the caller re-sending the script.
    source: body,
    askSchemas: compiled.askSchemas ?? [],
    actors: compiled.actors ?? [],
    phases: compiled.phases ?? [],
    artifactSites: compiled.artifacts ?? [],
    sites: compiled.sites ?? {},
    // The run row has no source_path column; the plan is the one place that
    // survives a resume, so the panel reads it from there.
    sourcePath: sourcePath ?? null,
    // Human-readable metadata for the run switcher/card, when the file has it.
    description: typeof meta?.description === 'string' ? meta.description : null,
    // Settings survive a resume: the resumed attempt inherits the same window
    // and model unless the caller overrides them explicitly.
    maxConcurrency,
    maxTotalAgents: maxAgentsFor(settings, resolvedArgs),
    subagentModel: chosenModel,
    // The parent's resolved route at creation time. A desktop UI resume has no
    // live model turn, so this is what keeps `session` mode usable when the
    // parent lookup falls back to `{ id }`.
    defaultAgentOptions: resolveChildAgentOptions(parentAgent),
  }

  journal.createRun({
    id: runId,
    parentSessionId: parentAgent.id,
    cwd: directory,
    name: workflowId,
    scriptText: compiled.code,
    scriptHash: scriptHashOf(compiled.code),
    plan,
    args: resolvedArgs,
    capsMaxConcurrency: maxConcurrency,
  })

  const background = args?.wait !== true
  const attemptId = `attempt-${Date.now().toString(36)}-${randomUUID()}`
  const execution = executeCompiledRun({
    ctx, settings, journal, tracking, exec,
    runId, cwd: directory, workflowId, sourcePath, args: resolvedArgs, plan, diagnostics,
    replay: false,
    reuseSubagents: args?.reuse_subagents === true || settings.reuseSubagents === true,
    background,
    parentSessionId: parentAgent.id,
    questionCoordinator,
    attemptId,
  })
  if (!background) return execution

  superviseBackgroundAttempt({
    execution,
    runId,
    parentSessionId: parentAgent.id,
    workflowId,
    attemptId,
    journal,
    wakeup,
    inflightRuns: tracking.inflightRuns,
  })
  return {
    runId,
    status: RUN_STATUS.running,
    background: true,
    workflow: workflowId,
    phases: plan.phases ?? [],
    actors: plan.actors ?? [],
    message:
      'The workflow is now running in the background. Do not poll it; the system wakes this session when it '
      + 'settles or a subagent needs your decision.',
  }
}

/**
 * Persist the actor-pool events that are not already covered by a table row.
 *
 * `actor-created` has a `dwf_actor` row, while `actor-resumed` (reattached) and
 * `actor-rehydrated` (rebuilt after the session was lost) have none — without
 * this sink a resume left no trace of which of the three actually happened.
 */
export function journalEventSink(journal, runId) {
  return (event) => {
    if (event?.type !== 'actor-created' && event?.type !== 'actor-resumed'
      && event?.type !== 'actor-rehydrated' && event?.type !== 'actor-reused') return
    try {
      journal.appendEvent(runId, event.type, event)
    } catch {
      // the actor row itself is the durable record
    }
  }
}

/**
 * Merge UI settings into a stored plan.
 *
 * Returns the new plan and the human-readable change list the panel shows as
 * `由你调整设置 · HH:MM` / `子代理模型 … → …` / `最大并发数 … → …`.
 */
export function applyPlanSettings(plan, { maxConcurrency, subagentModel } = {}) {
  const next = { ...(plan ?? {}) }
  const changes = []
  if (maxConcurrency !== undefined && maxConcurrency !== null) {
    const value = Math.max(1, Math.min(64, Math.floor(Number(maxConcurrency))))
    if (!Number.isFinite(value)) throw new Error('max_concurrency must be a number')
    const before = Number(next.maxConcurrency ?? 0)
    if (before !== value) {
      next.maxConcurrency = value
      changes.push({ field: 'maxConcurrency', label: '最大并发数', from: before, to: value })
    }
  }
  if (subagentModel !== undefined && subagentModel !== null) {
    const resolved = resolveSubagentModel(String(subagentModel))
    if (resolved.mode === 'invalid') throw new Error(resolved.message)
    const before = next.subagentModel?.label ?? '会话模型'
    if (before !== resolved.label) {
      next.subagentModel = resolved
      changes.push({ field: 'subagentModel', label: '子代理模型', from: before, to: resolved.label })
    }
  }
  return { plan: next, changes }
}

/** The agent options one run's children inherit, including a pinned model. */
export function resolveRunAgentOptions(plan, parentAgent) {
  const live = resolveChildAgentOptions(parentAgent)
  // Stored defaults fill the gaps when a UI resume has only a session id.
  const inherited = { ...(plan?.defaultAgentOptions ?? {}), ...live }
  const pinned = plan?.subagentModel?.mode === 'fixed' ? plan.subagentModel : undefined
  return pinned === undefined ? inherited : { ...inherited, provider: pinned.provider, model: pinned.model }
}

/** The simultaneous-subagent limit for one run: per-call wins, then settings. */
function resolveMaxConcurrency(settings, args) {
  const requested = Number(args?.max_concurrency)
  if (Number.isFinite(requested) && requested >= 1) return Math.min(64, Math.floor(requested))
  const fallback = Number(settings?.maxConcurrency)
  return Number.isFinite(fallback) && fallback >= 1 ? Math.min(64, Math.floor(fallback)) : 13
}

/**
 * Parse `subagent_model`: `"session"` follows the caller, `"provider/model"` pins
 * one. Anything else is reported instead of silently ignored.
 */
function resolveSubagentModel(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '' || text === 'session') return { mode: 'session', label: '会话模型' }
  const slash = text.indexOf('/')
  if (slash <= 0 || slash === text.length - 1) {
    return { mode: 'invalid', message: `subagent_model must be "session" or "provider/model", got "${text}"` }
  }
  return { mode: 'fixed', provider: text.slice(0, slash), model: text.slice(slash + 1), label: text }
}

const CONFIRM_QUESTION_ID = 'workflow_execution_confirm'
const CONFIRM_MODEL_QUESTION_ID = 'workflow_subagent_model'
const CONFIRM_OPTIONS = Object.freeze({
  once: '允许这一次工作流执行',
  session: '允许这个 Session 的所有工作流自动执行',
  reject: '拒绝执行',
})
const MODEL_FOLLOW_VALUE = 'session'

/** One `provider/model` value for a resolved subagent-model setting. */
function modelValue(model) {
  if (model?.mode !== 'fixed') return MODEL_FOLLOW_VALUE
  if (typeof model.provider !== 'string' || model.provider === '') return MODEL_FOLLOW_VALUE
  if (typeof model.model !== 'string' || model.model === '') return MODEL_FOLLOW_VALUE
  return `${model.provider}/${model.model}`
}

/**
 * The models the Host currently routes, in `provider/model` form.
 *
 * `ctx.llm` is the routing authority: `listProviders()` names registered
 * adapters and `listModels(provider)` asks each adapter for its catalog. Both
 * are best-effort here — one failing or slow provider must not block the
 * confirmation card, and a composition without `llm` simply offers the
 * current setting plus manual entry.
 */
async function readAvailableModels(ctx, { timeoutMs = 2_500 } = {}) {
  const llm = ctx?.get?.('llm') ?? ctx?.llm
  if (typeof llm?.listProviders !== 'function' || typeof llm?.listModels !== 'function') return []
  const within = (promise) => new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      settled = true
      resolve(undefined)
    }, timeoutMs)
    timer.unref?.()
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(undefined)
      },
    )
  })
  let providers
  try {
    providers = await within(llm.listProviders())
  } catch {
    return []
  }
  if (!Array.isArray(providers)) return []
  // Ask every provider concurrently: one slow adapter must not add its
  // timeout to the next provider's.
  const perProvider = await Promise.all(providers.map(async (provider) => {
    const providerId = typeof provider === 'string' ? provider : provider?.id
    if (typeof providerId !== 'string' || providerId === '') return []
    let catalog
    try {
      catalog = await within(llm.listModels(providerId))
    } catch {
      return []
    }
    const rows = []
    for (const model of Array.isArray(catalog) ? catalog : []) {
      const modelId = typeof model?.id === 'string' ? model.id : ''
      if (modelId === '') continue
      rows.push({
        value: `${providerId}/${modelId}`,
        label: `${provider?.name === undefined ? providerId : `${provider.name} / `}${model?.name ?? modelId}`,
      })
    }
    return rows
  }))
  const models = []
  const seen = new Set()
  for (const row of perProvider.flat()) {
    if (seen.has(row.value)) continue
    seen.add(row.value)
    models.push(row)
  }
  return models
}

/**
 * Build the model question and the label→value table for its answer.
 *
 * The first option keeps the CURRENT resolved setting so an answer that only
 * touches question 1 never changes the model. A label is the wire format the
 * question UI returns, so every label maps to exactly one `provider/model`.
 */
function buildModelQuestion({ resolved, catalog }) {
  const options = []
  const byLabel = new Map()
  const push = (value, label) => {
    if (byLabel.has(label)) return
    byLabel.set(label, value)
    options.push({ value, label })
  }
  const currentValue = modelValue(resolved)
  const currentLabel = currentValue === MODEL_FOLLOW_VALUE
    ? '保留当前设置：跟随会话模型（推荐）'
    : `保留当前设置：${currentValue}（推荐）`
  push(currentValue, currentLabel)
  if (currentValue !== MODEL_FOLLOW_VALUE) {
    push(MODEL_FOLLOW_VALUE, '跟随会话模型（session）')
  }
  for (const model of catalog) {
    if (model.value === currentValue) continue
    // The selected LABEL is the answer key, so two providers that show the
    // same display name must not collapse into one answer: disambiguate with
    // the wire value only when that actually happens.
    const label = byLabel.has(model.label) ? `${model.label}（${model.value}）` : model.label
    push(model.value, label)
  }
  return { options, byLabel }
}

/**
 * Read the model answer. A missing second answer is backward compatible with
 * older callers and returns the current setting unchanged.
 */
function readModelChoice(answer, { resolved, byLabel }) {
  if (answer === undefined) return { model: resolved }
  const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
  if (custom !== '') {
    const model = resolveSubagentModel(custom)
    if (model.mode === 'invalid') {
      return {
        error: `子代理模型无效：${model.message}。请选择列表中的模型，或输入 provider/model。`,
      }
    }
    return { model }
  }
  const selected = Array.isArray(answer?.selected) && answer.selected.length > 0 ? answer.selected[0] : undefined
  if (selected === undefined) return { model: resolved }
  const value = byLabel.get(selected)
  if (value === undefined) {
    return { error: `无法识别所选子代理模型「${selected}」，请重新选择或输入 provider/model。` }
  }
  const model = resolveSubagentModel(value)
  if (model.mode === 'invalid') return { error: `子代理模型无效：${model.message}` }
  return { model }
}

function resolveConfirmExecution(value) {
  if (value === false || value === 'never' || value === 'off') return 'never'
  return 'ask'
}

/**
 * Format a compact Markdown summary + source snippet shown inside the pre-run
 * confirmation card so the user can review what will run before approving.
 */
function buildWorkflowConfirmDetail({
  mode,
  workflowId,
  runId,
  resumeCount,
  sourcePath,
  directory,
  description,
  maxConcurrency,
  subagentModel,
  phases,
  actors,
  commands,
  args,
  source,
}) {
  const lines = []
  lines.push(`- **工作流**：\`${workflowId}\`${description ? ` — ${description}` : ''}`)
  lines.push(`- **来源**：${sourcePath ? `\`${sourcePath}\`` : '内联脚本（未落盘）'}`)
  if (mode === 'resume' && runId) {
    lines.push(`- **动作**：续跑运行 \`${runId}\`（已续跑 ${resumeCount ?? 0} 次）`)
  }
  if (directory) lines.push(`- **工作目录**：\`${directory}\``)
  lines.push(`- **并发与模型**：最大并发 \`${maxConcurrency}\` · 子代理模型 \`${subagentModel?.label ?? '会话模型'}\``)

  const phaseList = Array.isArray(phases) ? phases : []
  if (phaseList.length > 0) {
    const names = phaseList.slice(0, 8).map((p) => (
      typeof p === 'string' ? `\`${p}\`` : `\`${p?.name ?? p?.title ?? '(动态阶段)'}\``
    ))
    lines.push(`- **阶段 (${phaseList.length})**：${names.join(' → ')}${phaseList.length > 8 ? ' → …' : ''}`)
  }

  const actorList = Array.isArray(actors) ? actors : []
  if (actorList.length > 0) {
    const names = actorList.slice(0, 8).map((a) => (
      typeof a === 'string' ? `\`${a}\`` : `\`${a?.name ?? a?.id ?? 'subagent'}\``
    ))
    lines.push(`- **子代理 (${actorList.length})**：${names.join('、')}${actorList.length > 8 ? ` 等 ${actorList.length} 个` : ''}`)
  }

  const cmdList = Array.isArray(commands) ? commands : []
  if (cmdList.length > 0) {
    const preview = cmdList.slice(0, 6).map((c) => `\`${c}\``).join('、')
    lines.push(`- **声明命令 (${cmdList.length})**：${preview}${cmdList.length > 6 ? ' 等' : ''}`)
  }

  if (args && typeof args === 'object' && Object.keys(args).length > 0) {
    const serialized = JSON.stringify(args)
    const clipped = serialized.length > 200 ? `${serialized.slice(0, 200)}…` : serialized
    lines.push(`- **输入参数**：\`${clipped}\``)
  }

  if (typeof source === 'string' && source.trim() !== '') {
    const allLines = source.split('\n')
    const maxLines = 48
    const maxChars = 2000
    let body = allLines.slice(0, maxLines).join('\n')
    let truncated = allLines.length > maxLines
    if (body.length > maxChars) {
      body = body.slice(0, maxChars)
      truncated = true
    }
    const fence = body.includes('```') ? '~~~~' : '```'
    lines.push('')
    lines.push(`${fence}ts`)
    lines.push(body)
    if (truncated) lines.push(`// ...（共 ${allLines.length} 行，已截断预览）`)
    lines.push(fence)
  }

  return lines.join('\n')
}

/**
 * Ask the user whether a compiled workflow (new run or resume) should start.
 * Allows once, session-wide auto-approval (persisted in SQLite), rejection,
 * or free-form revision feedback entered in the QuestionFlow input box.
 */
async function confirmWorkflowExecution({
  ctx,
  settings,
  journal,
  exec,
  parentAgent,
  mode,
  workflowId,
  runId,
  resumeCount,
  sourcePath,
  directory,
  description,
  phases,
  actors,
  commands,
  args,
  maxConcurrency,
  subagentModel,
  source,
}) {
  if (settings?.confirmExecution === 'never') return { approved: true, scope: 'config' }
  if (journal?.isSessionAutoApproved?.(parentAgent?.id) === true) {
    return { approved: true, scope: 'session' }
  }

  const userQuestions = ctx?.get?.('userQuestions') ?? ctx?.userQuestions
  if (typeof userQuestions?.ask !== 'function') {
    return { approved: true, scope: 'no-service' }
  }

  const declined = (confirmation) => ({
    approved: false,
    result: {
      workflowId,
      ...(runId === undefined ? {} : { runId }),
      executed: false,
      confirmation,
    },
  })

  const header = mode === 'resume' ? '工作流续跑确认' : '工作流执行确认'
  const actionText = mode === 'resume'
    ? `工作流「${workflowId}」已准备好续跑，请确认是否继续执行（可在下方输入框直接填写修改意见）：`
    : `工作流「${workflowId}」已编译完成，请确认是否开始执行（可在下方输入框直接填写修改意见）：`

  const detail = buildWorkflowConfirmDetail({
    mode,
    workflowId,
    runId,
    resumeCount,
    sourcePath,
    directory,
    description,
    maxConcurrency,
    subagentModel,
    phases,
    actors,
    commands,
    args,
    source,
  })

  let response
  let modelQuestion
  try {
    const catalog = await readAvailableModels(ctx)
    modelQuestion = buildModelQuestion({ resolved: subagentModel, catalog })
    response = await userQuestions.ask({
      agent: parentAgent,
      ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
      questions: [
        {
          id: CONFIRM_QUESTION_ID,
          header,
          question: actionText,
          detail,
          multiSelect: false,
          options: [
            { label: CONFIRM_OPTIONS.once, description: '仅批准本次工作流运行，下次仍会弹出确认' },
            { label: CONFIRM_OPTIONS.session, description: '批准本次并开启当前会话自动执行，后续不再询问' },
            { label: CONFIRM_OPTIONS.reject, description: '不执行此工作流，等待你的下一步指令' },
          ],
        },
        {
          id: CONFIRM_MODEL_QUESTION_ID,
          header: '子代理模型',
          question: '选择本次运行使用的子代理模型。列表中没有目标模型时，可在此问题的输入框直接填写 provider/model：',
          detail: '该设置只影响本次运行（续跑会沿用存储的计划）；问题 1 的输入框仍是修改意见。',
          multiSelect: false,
          options: modelQuestion.options.map((option) => ({
            label: option.label,
            description: option.value === MODEL_FOLLOW_VALUE ? '每个子代理跟随调用它的会话当前模型' : '本次工作流创建的子代理使用该路由',
          })),
        },
      ],
    })
  } catch (error) {
    const code = error?.code
    if (code === 'ASK_CANCELLED') {
      return declined({ decision: 'cancelled', reason: messageOf(error) })
    }
    if (code === 'ASK_ABORTED') {
      return declined({ decision: 'aborted', reason: messageOf(error) })
    }
    if (code === 'NO_PROVIDER' || code === 'DELEGATED_CALLER' || code === 'CALLER_NOT_LIVE') {
      return {
        approved: false,
        result: {
          workflowId,
          ...(runId === undefined ? {} : { runId }),
          executed: false,
          error: {
            code: 'confirmation_unavailable',
            message: `cannot confirm workflow execution (${code}): ${messageOf(error)}`,
          },
        },
      }
    }
    return {
      approved: false,
      result: {
        workflowId,
        ...(runId === undefined ? {} : { runId }),
        executed: false,
        error: {
          code: 'confirmation_failed',
          message: `workflow confirmation failed: ${messageOf(error)}`,
        },
      },
    }
  }

  const answer = response?.answers?.find((entry) => entry?.id === CONFIRM_QUESTION_ID) ?? response?.answers?.[0]
  const feedback = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
  if (feedback !== '') {
    return declined({ decision: 'revise', feedback })
  }

  const choice = Array.isArray(answer?.selected) ? answer.selected[0] : undefined
  if (choice === CONFIRM_OPTIONS.reject) return declined({ decision: 'rejected' })
  if (choice !== CONFIRM_OPTIONS.once && choice !== CONFIRM_OPTIONS.session) {
    return declined({ decision: 'skipped' })
  }

  // The model answer is validated BEFORE the caller allocates a run id or
  // touches the journal, so an invalid route is a zero-side-effect failure.
  const modelAnswer = response?.answers?.find((entry) => entry?.id === CONFIRM_MODEL_QUESTION_ID)
  const modelResult = readModelChoice(modelAnswer, {
    resolved: subagentModel,
    byLabel: modelQuestion?.byLabel ?? new Map(),
  })
  if (modelResult.error !== undefined) {
    return {
      approved: false,
      result: {
        workflowId,
        ...(runId === undefined ? {} : { runId }),
        executed: false,
        error: { code: 'invalid_subagent_model', message: modelResult.error },
      },
    }
  }

  if (choice === CONFIRM_OPTIONS.session) {
    journal?.setSessionAutoApprove?.(parentAgent?.id, true)
    return { approved: true, scope: 'session', subagentModel: modelResult.model }
  }
  return { approved: true, scope: 'once', subagentModel: modelResult.model }
}

/**
 * The subagent ceiling for one run.
 *
 * A per-call `max_total_agents` outranks the row config. Kept in one function so
 * a fresh run and a resume can never disagree about the cap.
 */
function maxAgentsFor(settings, args) {
  return Number.isFinite(args?.max_total_agents)
    ? Number(args.max_total_agents)
    : settings.maxTotalAgents
}

/** sha256 of the lowered script: the identity a resume compares against. */
function scriptHashOf(code) {
  return createHash('sha256').update(code, 'utf8').digest('hex')
}

/**
 * Run one already-compiled workflow. Both a fresh run and a resume land here;
 * `replay` is the only difference, and it is decided by the caller.
 */
async function executeCompiledRun({
  ctx, settings, journal, tracking, exec,
  runId, cwd, workflowId, sourcePath, args, plan, diagnostics,
  replay, allowRehydrate = false, resumeSessions, reuseSubagents = false, ownerToken: providedOwnerToken,
  /** A background attempt: the caller's tool step no longer owns its lifetime. */
  background = false,
  /** The session this attempt reports as its activity owner; defaults to the caller. */
  parentSessionId,
  parentWakeup,
  questionCoordinator,
  attemptId,
}) {
  const directory = cwd
  const resolvedArgs = args
  const parentAgent = exec.agent
  const activityOwner = parentSessionId ?? parentAgent?.id
  const maxTotalAgents = Number(plan.maxTotalAgents ?? maxAgentsFor(settings, resolvedArgs))
  const maxConcurrency = Number(plan.maxConcurrency ?? settings.maxConcurrency ?? 13)

  // One ownership token for this attempt. It claims the run and every actor
  // session the attempt creates or reuses, so cleanup in another process can
  // never archive work that is being started here.
  // A resume claims the run lease BEFORE it rewrites the row, so two callers
  // cannot both pass the status check and one later fail the other's run.
  const ownerToken = providedOwnerToken ?? `${process.pid}:${randomUUID()}`
  let runLeaseHeld = providedOwnerToken !== undefined
  const sessionToken = (sessionId) => `${ownerToken}:${sessionId}`
  const acquireSession = (sessionId) => {
    if (typeof journal.claimActorSession !== 'function') return true
    const lease = journal.claimActorSession({ sessionId, runId, token: sessionToken(sessionId) })
    return lease?.token === sessionToken(sessionId)
  }
  const releaseSession = (sessionId) => journal.releaseActorSession?.(sessionToken(sessionId))
  const reused = new Set()
  const reuseActorSession = reuseSubagents !== true
    ? undefined
    : ({ name, persona }) => selectReusableActorSession({
      journal,
      parentSessionId: parentAgent.id,
      runId,
      name,
      persona,
      used: reused,
      claim: (sessionId) => {
        const lease = journal.claimActorSession({ sessionId, runId, token: sessionToken(sessionId) })
        return lease?.token === sessionToken(sessionId)
      },
    })

  /**
   * Token ledger shared by the adapter (which sees each assistant message) and
   * the run service (which settles the row). One object per attempt.
   */
  // Resume keeps counting up: start from what earlier attempts already spent.
  const priorActors = typeof journal.listActors === 'function' ? journal.listActors(runId) : []
  const usage = {
    total: Number(journal.getRun(runId)?.spentTokens ?? 0),
    bySession: new Map(
      priorActors
        .filter((actor) => typeof actor.sessionId === 'string' && actor.sessionId !== '')
        .map((actor) => [actor.sessionId, Number(actor.tokens ?? 0)]),
    ),
  }
  const usageSink = ({ sessionId, tokens }) => {
    if (!Number.isFinite(tokens) || tokens <= 0) return
    usage.total += tokens
    usage.bySession.set(sessionId, (usage.bySession.get(sessionId) ?? 0) + tokens)
  }

  // `subagent_model` either pins a provider/model or follows the caller's
  // committed request. Pinning replaces only the model fields; maxTokens and
  // subagentDepth still come from the parent resolution.
  const agentOptions = resolveRunAgentOptions(plan, parentAgent)

  const artifacts = createArtifactPublisher({
    runId,
    cwd: directory,
    journal,
    // The journal already resolved where runs keep their snapshots. Pointing
    // the publisher at exactly that directory is what keeps the two in
    // agreement: a publisher writing somewhere else would leave snapshots
    // that no prune could ever reclaim.
    ...(journal.artifactRoot === undefined ? {} : { snapshotRoot: journal.artifactRoot }),
  })

  // Created before anything that observes it: the child spawn, the agent runtime
  // and the world executor all take this one signal.
  const controller = new AbortController()
  // Foreground: the tool step owns the attempt, so its cancellation cancels the
  // run. Background: the caller returns immediately, so binding this signal
  // would cancel accepted work the moment the tool call settled — the exact
  // coupling this architecture removes. Explicit cancellation goes through the
  // run handle / control service / session-stop only.
  const onAbort = () => controller.abort('the calling tool step was cancelled')
  if (background !== true) {
    if (exec.signal?.aborted === true) onAbort()
    else exec.signal?.addEventListener('abort', onAbort, { once: true })
  }

  // Own every resource from creation onward. Setup itself can fail after a
  // child has spawned, so it belongs under the same cleanup boundary as the run.
  let agentRuntime
  let child
  let tracked = false
  let gracefulClose = false
  try {
  // The lease is taken inside the cleanup boundary: setup below can fail before
  // the run ever starts, and a leaked lease would block its own resume.
  if (!runLeaseHeld) {
    if (typeof journal.takeRunLease === 'function' && journal.takeRunLease(runId, ownerToken) !== true) {
      throw new Error(`run \`${runId}\` is already owned by another live workflow host`)
    }
    runLeaseHeld = true
  }
  // A child has no model of its own: it inherits the caller's committed request.
  agentRuntime = createAgentRuntime({
    ctx,
    agents: ctx.get('agents') ?? ctx.agents,
    subagents: ctx.get('subagents') ?? ctx.subagents,
    parentAgent,
    cwd: directory,
    signal: controller.signal,
    agentOptions,
    usageSink,
    questionCoordinator,
    runId,
    parentSessionId: activityOwner,
    autoArchiveSubagents: settings.autoArchiveSubagents !== false,
    acquireSession,
    releaseSession,
    ...(reuseActorSession === undefined ? {} : { reuseActorSession }),
  })

  // The registration is the live surface a UI `configure` reaches. It is
  // installed before the child starts so an early change cannot hit a
  // half-created run; the concurrency setter is deferred until the pool
  // exists, and a model switch is safe immediately because the runtime does.
  let actors
  let pendingMaxConcurrency
  const live = { controller }
  // A background handle carries why an explicit stop happened, so settlement
  // can distinguish "user cancelled" from the archive path that must not bounce
  // a wakeup back into the Session it is closing.
  if (background === true) {
    live.background = true
    live.parentSessionId = activityOwner
    live.attemptId = attemptId
  }

  /** Record each actor's ACTUAL route (a switch may still be pending). */
  const syncActorModels = () => {
    if (actors === undefined) return
    try {
      const prior = new Map((journal.listActors?.(runId) ?? []).map((actor) => [
        `${actor.siteId}@${actor.ordinal}`,
        actor,
      ]))
      for (const actor of actors.list()) {
        const previous = prior.get(`${actor.siteId}@${actor.ordinal}`)
        journal.putActor({
          runId,
          siteId: actor.siteId,
          ordinal: actor.ordinal,
          name: actor.name,
          persona: actor.persona,
          resolvedModel: actor.model ?? null,
          sessionId: actor.sessionId ?? null,
          tokens: Number(previous?.tokens ?? 0),
        })
      }
    } catch {
      // an unwritable actor row must not undo a successful route switch
    }
  }

  live.setMaxConcurrency = (next) => {
    pendingMaxConcurrency = next
    return actors === undefined ? next : actors.setMaxConcurrency(next)
  }
  live.setSubagentModel = async (value) => {
    if (typeof agentRuntime.setSubagentModel !== 'function') {
      return { live: false, reason: 'this Host build cannot switch a live subagent model' }
    }
    const result = await agentRuntime.setSubagentModel(value)
    syncActorModels()
    return result
  }
  live.setAgentOptions = async (next) => {
    if (typeof agentRuntime.setAgentOptions !== 'function') {
      return { live: false, reason: 'this Host build cannot switch a live subagent model' }
    }
    const result = await agentRuntime.setAgentOptions(next)
    syncActorModels()
    return result
  }

  tracking.trackRun(runId, activityOwner, live)
  tracked = true

  try {
    child = createChildProcess({
      subprocess: ctx.get('subprocess') ?? ctx.subprocess,
      cwd: directory,
      signal: controller.signal,
    })
  } catch (error) {
    if (controller.signal.aborted) {
      const failure = { message: 'the run was cancelled', code: 'cancelled' }
      journal.settleRun(runId, { status: RUN_STATUS.cancelled, failure })
      return { workflowId, runId, status: RUN_STATUS.cancelled, error: failure }
    }
    journal.settleRun(runId, {
      status: RUN_STATUS.failed,
      failure: { message: messageOf(error), code: 'child_unavailable' },
    })
    return { error: { message: `the workflow sandbox could not start: ${messageOf(error)}` } }
  }

  const world = createWorld({
    cwd: directory,
    exec: createHostExec({
      sandbox: ctx.get('sandbox') ?? ctx.sandbox,
      sandboxPolicy: ctx.get('sandboxPolicy') ?? ctx.sandboxPolicy,
      subprocess: ctx.get('subprocess') ?? ctx.subprocess,
      session: sessionOf(ctx, parentAgent),
      cwd: directory,
      signal: controller.signal,
    }),
  })

  actors = createActorPool({
    runId,
    cwd: directory,
    maxTotalAgents,
    maxConcurrency,
    runtime: agentRuntime,
    ...(resumeSessions === undefined ? {} : { resumeSessions }),
    allowRehydrate,
    // Without this the pool's identity events (notably `actor-rehydrated`)
    // existed only in memory: nothing wrote them to `dwf_event`, so a degraded
    // resume was invisible in the journal and on the panel.
    onEvent: journalEventSink(journal, runId),
  })
  // A configure that arrived while the pool was being built is not lost.
  if (pendingMaxConcurrency !== undefined) actors.setMaxConcurrency(pendingMaxConcurrency)

  // Declarations are a fallback only: the pool prefers identity reported by the
  // child, which is what a computed name or a loop-created actor actually has.
  const actorDeclarations = new Map(
    (plan.actors ?? []).map((actor) => [
      actor.id ?? actor.siteId,
      { name: actor.name, persona: actor.persona },
    ]),
  )

    const outcome = await executeRun({
      journal,
      runId,
      script: journal.getRun(runId)?.scriptText ?? '',
      args: resolvedArgs,
      cwd: directory,
      child,
      actors,
      world,
      artifacts,
      askSchemas: Object.fromEntries((plan.askSchemas ?? []).map((entry) => [entry.siteId, entry.schema])),
      actorDeclarations,
      signal: controller.signal,
      replay,
      resumedFrom: journal.getRun(runId)?.resumedFrom,
      usage,
    })
    // A child-reported `complete` includes a legitimate script error. Only
    // that protocol boundary is safe for a graceful wait; watchdog, missing
    // child, cancellation and exceptions must stop the process promptly.
    gracefulClose = outcome.childReportedComplete === true && !controller.signal.aborted

    const snapshot = artifacts.snapshot()
    return {
      workflowId,
      runId,
      status: outcome.status,
      sourcePath: sourcePath ?? null,
      phases: plan.phases ?? [],
      agentsStarted: outcome.agentsStarted ?? 0,
      diagnostics,
      durationMs: outcome.durationMs,
      spentTokens: outcome.spentTokens ?? usage.total,
      ...(replay
        ? {
          resumed: true,
          resumeCount: journal.getRun(runId)?.resumeCount ?? 0,
          cachedNodes: outcome.cachedNodes ?? 0,
        }
        : {}),
      ...(outcome.status === RUN_STATUS.completed ? {} : { error: outcome.error }),
      ...(outcome.status === RUN_STATUS.cancelled && live.stopReason !== undefined
        ? { stopReason: live.stopReason }
        : {}),
      value: outcome.value,
      reports: snapshot.reports.map((report) => ({ tag: report.artifactId, item: report.item })),
      artifacts: snapshot.artifacts,
      ...(snapshot.primaryMarkdown === undefined ? {} : { primaryMarkdown: snapshot.primaryMarkdown }),
    }
  } catch (error) {
    // Setup or executeRun can throw before it settles the journal. Never leave
    // a spawned child's run permanently pending/running after cleanup.
    try {
      const row = journal.getRun(runId)
      // Only this attempt may settle the row: a lease refusal means another
      // host is driving it, and its state must not be overwritten from here.
      if (runLeaseHeld && (row?.status === RUN_STATUS.pending || row?.status === RUN_STATUS.running)) {
        const cancelled = controller.signal.aborted
        journal.settleRun(runId, {
          status: cancelled ? RUN_STATUS.cancelled : RUN_STATUS.failed,
          failure: {
            message: cancelled ? 'the run was cancelled' : messageOf(error),
            code: cancelled ? 'cancelled' : 'run_setup_failed',
          },
        })
      }
    } catch {
      // The host can be unloading/closing the journal; preserve the exception.
    }
    throw error
  } finally {
    // Close resources even when setup, execution, or settlement throws. The
    // adapter's terminate is normally synchronous, but consume a returned
    // thenable too for older Host/mocked implementations.
    if (child !== undefined) {
      try {
        if (gracefulClose && !controller.signal.aborted && typeof child.close === 'function') {
          await child.close({ graceMs: 500 })
        } else {
          await child.terminate()
        }
      } catch {
        // Cleanup must not replace the already-settled workflow outcome.
        // If graceful close itself failed, still make one best-effort stop.
        if (gracefulClose) {
          try { await child.terminate() } catch { /* already gone */ }
        }
      }
    }
    try { await agentRuntime?.close?.() } catch { /* host may be unloading */ }
    // A run that reaches any terminal state has no further questions to answer:
    // settle the in-memory waiters and durably cancel their rows before the
    // lease is released, so a resume cannot inherit a live-looking question.
    try {
      await questionCoordinator?.cancelRun?.(runId, 'run_ended')
    } catch {
      // question teardown never changes the run outcome
    }
    // Actor sessions are released by the runtime; the run lease goes last so a
    // cleanup never sees a half-released attempt as free work.
    if (runLeaseHeld) {
      try { journal.releaseRun?.(runId, ownerToken) } catch { /* journal may be closing */ }
    }
    exec.signal?.removeEventListener('abort', onAbort)
    if (tracked) tracking.untrackRun(runId, activityOwner)
  }
}

/** Read a run row without letting a closing journal fail a wakeup decision. */
function safeGetRun(journal, runId) {
  try {
    return journal?.getRun?.(runId)
  } catch {
    return undefined
  }
}

/** The public artifact summary a settlement notice carries, never a full body. */
function artifactSummaryOf(journal, runId, artifacts) {
  const rows = Array.isArray(artifacts) && artifacts.length > 0
    ? artifacts
    : (() => {
      try {
        return journal?.listArtifacts?.(runId) ?? []
      } catch {
        return []
      }
    })()
  return rows.map((artifact) => ({
    id: artifact.id ?? artifact.artifactId ?? null,
    title: artifact.title ?? null,
    kind: artifact.kind ?? artifact.op ?? null,
    sourcePath: artifact.sourcePath ?? null,
    primary: artifact.primary === true,
  }))
}

/**
 * Own the life of one background attempt.
 *
 * The returned promise is intentionally observed here and nowhere else: a
 * rejected promise created from a synchronous adapter call would otherwise
 * become an unhandled rejection and can take the Host down. Every terminal
 * path settles the row when the engine could not, then wakes the parent once.
 */
function superviseBackgroundAttempt({
  execution,
  runId,
  parentSessionId,
  workflowId,
  attemptId,
  ownerToken,
  journal,
  wakeup,
  inflightRuns,
}) {
  const task = (async () => {
    let outcome
    let failure
    try {
      outcome = await execution
    } catch (error) {
      failure = error
      // The engine normally settles its own row. A throw from setup outside
      // that boundary leaves it pending; with no lease holder it can no longer
      // make progress, so settle it instead of leaving a spinning panel.
      try {
        const row = safeGetRun(journal, runId)
        const lease = typeof journal?.getRunLease === 'function' ? journal.getRunLease(runId) : undefined
        const owned = typeof ownerToken === 'string' && lease?.token === ownerToken
        if (row !== undefined && (row.status === RUN_STATUS.pending || row.status === RUN_STATUS.running)
          && (lease === undefined || owned)) {
          if (owned) {
            try {
              journal.releaseRun?.(runId, ownerToken)
            } catch {
              // the settle below is still the durable outcome
            }
          }
          journal.settleRun(runId, {
            status: RUN_STATUS.failed,
            failure: { message: messageOf(error), code: 'background_launch_failed' },
          })
        }
      } catch {
        // the journal may already be closing
      }
    }

    const row = safeGetRun(journal, runId)
    let status = outcome?.status ?? row?.status ?? (failure === undefined ? RUN_STATUS.failed : RUN_STATUS.failed)
    if (status !== RUN_STATUS.completed && status !== RUN_STATUS.failed && status !== RUN_STATUS.cancelled) {
      status = row?.status ?? RUN_STATUS.failed
    }
    const createdAt = Number(row?.timeCreated ?? Date.now())
    const updatedAt = Number(row?.timeUpdated ?? Date.now())
    const durationMs = Number(outcome?.durationMs ?? Math.max(0, updatedAt - createdAt))
    const error = outcome?.error ?? (failure === undefined
      ? (row?.failure ?? undefined)
      : { message: messageOf(failure), code: failure?.code ?? 'background_launch_failed' })
    const stopReason = outcome?.stopReason
    try {
      await wakeup?.settlement?.({
        runId,
        workflowId,
        parentSessionId: parentSessionId ?? row?.parentSessionId,
        attemptId,
        status,
        durationMs,
        value: outcome?.value,
        error,
        artifacts: artifactSummaryOf(journal, runId, outcome?.artifacts),
        cancelledReason: status === RUN_STATUS.cancelled ? stopReason : undefined,
        // The wakeup seam distinguishes a run the user stopped from the parent
        // Session itself going away; only the latter must suppress the notice.
        ...(status === RUN_STATUS.cancelled && stopReason !== undefined ? { reason: stopReason } : {}),
      })
    } catch (wakeupError) {
      // A settlement notice is best effort: the run already has its durable
      // row, and notification must never turn a finished run into a failure.
      console.warn(`[workflow-zcode] settlement wakeup failed for ${runId}: ${messageOf(wakeupError)}`)
    }
    return outcome
  })().catch((error) => {
    // This catch is the unhandled-rejection barrier for the background task.
    console.warn(`[workflow-zcode] background run ${runId} supervision failed: ${messageOf(error)}`)
    return undefined
  })
  try {
    inflightRuns?.set(runId, task)
  } catch {
    // an observed task without a map entry is still safe
  }
  const clear = () => inflightRuns?.delete(runId)
  task.then(clear, clear)
  return task
}

/** The live Session for an agent, when the composition exposes them. */
function sessionOf(ctx, agent) {
  try {
    const sessions = ctx.get?.('sessions') ?? ctx.sessions
    if (sessions?.get === undefined) return undefined
    return sessions.get(agent.id) ?? sessions.get?.(agent)
  } catch {
    return undefined
  }
}

/**
 * Publish the run store over the Web carrier so the browser half can read it.
 *
 * The panel predates the SQLite journal and expects a trace shape, so these
 * routes keep that shape and project it from journal rows. That is deliberate:
 * the sidebar keeps working while the engine underneath changes.
 */
function registerRunRoutes(ctx, store, {
  journal, activeRuns, questionCoordinator, replyQuestion, launcher, sessionPolicy, archiveSettledSubagents, deleteRun,
} = {}) {
  ctx.inject?.(['connection'], (connectionCtx) => {
    const connection = connectionCtx.get?.('connection') ?? connectionCtx.connection
    const register = connection?.fetch?.register
    if (typeof register !== 'function') return
    const json = (value) => new Response(JSON.stringify(value), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
    connectionCtx.effect?.(() => register({
      path: '/api/dsh-workflow-zcode/runs',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json().catch(() => ({}))
          const parentSessionId = typeof body?.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined
          const cwd = typeof body?.cwd === 'string' && body.cwd !== '' ? body.cwd : undefined
          return json({ ok: true, value: jsonSafe(await store.listRuns({ parentSessionId, cwd })) })
        } catch (error) {
          return json({ ok: false, error: { code: 'list-failed', message: messageOf(error) } })
        }
      },
    }), 'dsh-workflow-zcode: runs route')
    connectionCtx.effect?.(() => register({
      path: '/api/dsh-workflow-zcode/run',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json().catch(() => ({}))
          const runId = typeof body?.runId === 'string' ? body.runId : ''
          const sessionId = typeof body?.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined
          if (runId === '') {
            return json({ ok: false, error: { code: 'bad-request', message: 'a runId is required' } })
          }
          const value = await store.readRun(runId)
          if (value === undefined) {
            return json({ ok: false, error: { code: 'unknown-run', message: `no run \`${runId}\`` } })
          }
          // Scope check: a session may read only its own runs. The UI always
          // sends its session id; the id alone is not an authorization token.
          if (sessionId !== undefined && value?.parentSessionId !== null && value?.parentSessionId !== undefined && value?.parentSessionId !== sessionId) {
            return json({ ok: false, error: { code: 'forbidden', message: 'this run belongs to another session' } })
          }
          return json({ ok: true, value: jsonSafe(value) })
        } catch (error) {
          return json({ ok: false, error: { code: 'read-failed', message: messageOf(error) } })
        }
      },
    }), 'dsh-workflow-zcode: run route')
    connectionCtx.effect?.(() => register({
      path: '/api/dsh-workflow-zcode/cancel',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json().catch(() => ({}))
          const runId = typeof body?.runId === 'string' ? body.runId : ''
          if (runId === '') {
            return json({ ok: false, error: { code: 'bad-request', message: 'a runId is required' } })
          }
          const live = activeRuns?.get(runId)
          if (live === undefined) {
            // Not in the live map: either it never started here, or it settled
            // already. Say which without pretending the call worked.
            const run = store.readRun === undefined ? undefined : await store.readRun(runId).catch(() => undefined)
            return json({
              ok: false,
              error: {
                code: run === undefined ? 'unknown-run' : 'not-running',
                message: run === undefined
                  ? `no run \`${runId}\` in this journal`
                  : `run \`${runId}\` is ${run.status}; only a running or pending run can be stopped`,
              },
            })
          }
          const controller = live?.controller ?? live
          if (typeof controller?.abort !== 'function') {
            return json({ ok: false, error: { code: 'not-running', message: `run \`${runId}\` has no live controller` } })
          }
          if (live !== null && typeof live === 'object') live.stopReason = 'cancelled by user'
          controller.abort('cancelled by user')
          return json({ ok: true, value: { cancelled: true, runId } })
        } catch (error) {
          return json({ ok: false, error: { code: 'cancel-failed', message: messageOf(error) } })
        }
      },
    }), 'dsh-workflow-zcode: cancel route')
    connectionCtx.effect?.(() => register({
      path: '/api/dsh-workflow-zcode/reply',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json().catch(() => ({}))
          const runId = typeof body?.runId === 'string' ? body.runId.trim() : ''
          const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : ''
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
          const answer = typeof body?.answer === 'string' ? body.answer.trim() : ''
          if (runId === '' || requestId === '' || sessionId === '') {
            return json({
              ok: false,
              error: { code: 'bad-request', message: 'runId, requestId and sessionId are required' },
            })
          }
          if (answer === '') {
            return json({ ok: false, error: { code: 'bad-request', message: 'answer must not be empty' } })
          }
          const run = safeGetRun(journal, runId)
          if (run === undefined) {
            return json({ ok: false, error: { code: 'unknown-run', message: `no run \`${runId}\`` } })
          }
          // The run's own parent session is the only answerer, exactly as the
          // model-facing reply tool enforces.
          if (run.parentSessionId === null || run.parentSessionId === undefined || run.parentSessionId !== sessionId) {
            return json({ ok: false, error: { code: 'forbidden', message: 'this run belongs to another session' } })
          }
          if (run.status !== RUN_STATUS.running && run.status !== RUN_STATUS.pending) {
            return json({
              ok: false,
              error: { code: 'not-running', message: `run \`${runId}\` is ${run.status}; it cannot answer a question` },
            })
          }
          // The control service is the canonical answerer: it re-reads the
          // committed row after the coordinator CAS, so a lost race is a
          // conflict instead of a fabricated success.
          if (typeof replyQuestion === 'function') {
            try {
              const value = await replyQuestion({
                runId,
                requestId,
                sessionId,
                answer,
                answeredBy: 'user',
              })
              return json({ ok: true, value: jsonSafe(value) })
            } catch (error) {
              return json({
                ok: false,
                error: {
                  code: typeof error?.code === 'string' ? error.code : 'reply-failed',
                  message: messageOf(error),
                },
              })
            }
          }
          if (typeof questionCoordinator?.reply !== 'function') {
            return json({
              ok: false,
              error: { code: 'unavailable', message: 'answering workflow questions is not available in this composition' },
            })
          }
          const value = questionCoordinator.reply({
            runId,
            requestId,
            sessionId,
            answer,
            answeredBy: 'user',
          })
          if (value?.ok !== true) {
            const reason = typeof value?.reason === 'string' ? value.reason : 'reply_failed'
            let stored
            try {
              stored = journal.getQuestion?.(requestId)
            } catch {
              stored = undefined
            }
            const code = reason === 'parent_mismatch'
              ? 'forbidden'
              : reason === 'wrong_run'
                ? 'question-not-found'
                : reason === 'not_pending' || reason === 'no_waiter'
                  ? (stored === undefined || stored === null ? 'question-not-found' : 'question-not-pending')
                  : reason === 'invalid_answer'
                    ? 'bad-request'
                    : 'question-unavailable'
            return json({ ok: false, error: { code, message: value?.error?.message ?? 'the question could not be answered' } })
          }
          // Acceptance is not the fact: re-read the committed row so a lost CAS
          // (the run settled between the check and the write) is a conflict.
          let stored
          try {
            stored = journal.getQuestion?.(requestId)
          } catch {
            stored = undefined
          }
          if (stored === null || stored === undefined || stored.status !== 'answered') {
            return json({
              ok: false,
              error: { code: 'question-conflict', message: 'the answer was not committed; the run may have stopped' },
            })
          }
          return json({ ok: true, value: jsonSafe({ ...value, question: stored }) })
        } catch (error) {
          return json({ ok: false, error: { code: 'reply-failed', message: messageOf(error) } })
        }
      },
    }), 'dsh-workflow-zcode: reply route')

    const launchRoute = (path, label, invoke) => {
      connectionCtx.effect?.(() => register({
        path,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            const body = await request.json().catch(() => ({}))
            const runId = typeof body?.runId === 'string' ? body.runId : ''
            if (runId === '') {
              return json({ ok: false, error: { code: 'bad-request', message: 'a runId is required' } })
            }
            const value = await invoke(runId, body)
            return json({ ok: true, value: jsonSafe(value) })
          } catch (error) {
            return json({ ok: false, error: { code: 'launch-failed', message: messageOf(error) } })
          }
        },
      }), label)
    }

    launchRoute('/api/dsh-workflow-zcode/resume', 'dsh-workflow-zcode: resume route', (runId, body) => {
      if (launcher?.resume === undefined) throw new Error('resume is not available in this composition')
      return launcher.resume(runId, {
        allowRehydrate: body?.allow_rehydrate === true,
        ...(body?.max_concurrency === undefined ? {} : { maxConcurrency: body.max_concurrency }),
        ...(body?.subagent_model === undefined ? {} : { subagentModel: body.subagent_model }),
      })
    })

    launchRoute('/api/dsh-workflow-zcode/configure', 'dsh-workflow-zcode: configure route', (runId, body) => {
      if (launcher?.configure === undefined) throw new Error('configure is not available in this composition')
      return launcher.configure(runId, {
        ...(body?.maxConcurrency === undefined ? {} : { maxConcurrency: body.maxConcurrency }),
        ...(body?.subagentModel === undefined ? {} : { subagentModel: body.subagentModel }),
      })
    })

    connectionCtx.effect?.(() => register({
      path: '/api/dsh-workflow-zcode/actor-history',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json().catch(() => ({}))
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
          if (sessionId === '') {
            return json({ ok: false, error: { code: 'bad-request', message: 'a sessionId is required' } })
          }
          const value = await readWorkflowSessionHistory({
            sessionQuery: connectionCtx.get?.('sessionQuery') ?? ctx.get?.('sessionQuery') ?? ctx.sessionQuery,
            journal,
            runId: body?.runId,
            childSessionId: body?.childSessionId,
            sessionId,
          })
          return json({ ok: true, value: jsonSafe(value) })
        } catch (error) {
          return json({
            ok: false,
            error: { code: error?.code ?? 'history-failed', message: messageOf(error) },
          })
        }
      },
    }), 'dsh-workflow-zcode: actor history route')

    connectionCtx.effect?.(() => register({
      path: '/api/dsh-workflow-zcode/archive-settled',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json().catch(() => ({}))
          return json({
            ok: true,
            value: jsonSafe(await archiveSettledSubagents?.({
              runId: body?.runId,
              sessionId: body?.sessionId,
              dryRun: body?.dryRun !== false,
            })),
          })
        } catch (error) {
          return json({ ok: false, error: { code: 'archive-failed', message: messageOf(error) } })
        }
      },
    }), 'dsh-workflow-zcode: archive-settled route')

    connectionCtx.effect?.(() => register({
      path: '/api/dsh-workflow-zcode/delete',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json().catch(() => ({}))
          const runId = typeof body?.runId === 'string' ? body.runId : ''
          if (runId === '') return json({ ok: false, error: { code: 'bad-request', message: 'a runId is required' } })
          if (activeRuns?.has(runId) === true) {
            return json({ ok: false, error: { code: 'running', message: `run \`${runId}\` is still running` } })
          }
          const run = store.readRun === undefined ? undefined : await store.readRun(runId).catch(() => undefined)
          if (run === undefined) return json({ ok: false, error: { code: 'unknown-run', message: `no run \`${runId}\`` } })
          if (run.status === 'running' || run.status === 'pending') {
            return json({ ok: false, error: { code: 'running', message: `run \`${runId}\` is ${run.status}` } })
          }
          // Delete through the service so the actor sessions are archived first
          // and the row is removed conditionally; the run's own parent is the
          // default scope when the panel did not send one.
          if (typeof deleteRun === 'function') {
            const sessionId = typeof body?.sessionId === 'string' && body.sessionId !== ''
              ? body.sessionId
              : run.parentSessionId
            const value = await deleteRun({ runId, sessionId })
            return json({ ok: true, value: jsonSafe({ ...value, runId }) })
          }
          const deleted = store.deleteRun === undefined ? false : await store.deleteRun(runId)
          return json({ ok: true, value: { deleted, runId } })
        } catch (error) {
          return json({ ok: false, error: { code: 'delete-failed', message: messageOf(error) } })
        }
      },
    }), 'dsh-workflow-zcode: delete route')

    connectionCtx.effect?.(() => register({
      path: '/api/dsh-workflow-zcode/session-policy',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json().catch(() => ({}))
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
          if (sessionId === '') {
            return json({ ok: false, error: { code: 'bad-request', message: 'a sessionId is required' } })
          }
          if (typeof body?.autoApprove === 'boolean') {
            if (sessionPolicy?.set === undefined) {
              return json({ ok: false, error: { code: 'unavailable', message: 'session policy is not available' } })
            }
            const autoApprove = Boolean(await sessionPolicy.set(sessionId, body.autoApprove))
            return json({ ok: true, value: { sessionId, autoApprove } })
          }
          const autoApprove = sessionPolicy?.get === undefined ? false : Boolean(await sessionPolicy.get(sessionId))
          return json({ ok: true, value: { sessionId, autoApprove } })
        } catch (error) {
          return json({ ok: false, error: { code: 'session-policy-failed', message: messageOf(error) } })
        }
      },
    }), 'dsh-workflow-zcode: session-policy route')
  })
}

/**
 * Read-only projection of the journal for the existing sidebar panel.
 *
 * The panel was written against the old JSON trace file, which had `runs`,
 * `phases` and `nodes` with a `state` per node. Rather than break it, this
 * adapter reproduces that shape from journal rows and events.
 */
async function facadeText() {
  facadePromise ??= readFile(new URL('./facade.d.ts', import.meta.url), 'utf8')
  return facadePromise
}

let facadePromise

async function loadSource(settings, args, directory) {
  const script = typeof args?.script === 'string' ? args.script : ''
  const pathArg = typeof args?.path === 'string' ? args.path : ''
  if (script === '' && pathArg === '') {
    return { fail: { error: { message: 'provide either `script` or `path`' } } }
  }
  if (script !== '' && pathArg !== '') {
    return { fail: { error: { message: 'provide exactly one of `script` and `path`' } } }
  }

  if (script !== '') {
    if (script.startsWith('/* zcode-workflow')) {
      const split = splitFrontmatter(script)
      if (split.error !== undefined) {
        return { fail: { error: { message: `${split.error}: ${split.message}` } } }
      }
      const parsed = parseFrontmatterYaml(split.block)
      if (parsed.ok !== true) {
        return { fail: { error: { message: `${FRONTMATTER_ERRORS.invalidYaml}: ${parsed.message} (line ${parsed.line})` } } }
      }
      const normalized = normalizeFrontmatter(parsed.value, args?.args)
      if (normalized.ok !== true) {
        return { fail: { error: { message: `${FRONTMATTER_ERRORS.invalidMetadata}: ${normalized.issues.join('; ')}` } } }
      }
      return { body: split.body, bodyLineOffset: split.lineOffset, meta: normalized.meta, resolvedArgs: normalized.args, sourcePath: undefined }
    }
    return { body: script, bodyLineOffset: 0, meta: undefined, resolvedArgs: args?.args ?? {}, sourcePath: undefined }
  }

  const absolute = isAbsolute(pathArg) ? pathArg : resolve(directory, pathArg)
  let text
  try {
    text = await readFile(absolute, 'utf8')
  } catch (error) {
    return { fail: { error: { message: `cannot read the workflow file \`${pathArg}\`: ${messageOf(error)}` } } }
  }
  const split = splitFrontmatter(text)
  if (split.error !== undefined) {
    return { fail: { error: { message: `${pathArg}: ${split.error}: ${split.message}` } } }
  }
  const parsed = parseFrontmatterYaml(split.block)
  if (parsed.ok !== true) {
    return { fail: { error: { message: `${pathArg}: ${FRONTMATTER_ERRORS.invalidYaml}: ${parsed.message} (line ${parsed.line})` } } }
  }
  const normalized = normalizeFrontmatter(parsed.value, args?.args)
  if (normalized.ok !== true) {
    return { fail: { error: { message: `${pathArg}: ${FRONTMATTER_ERRORS.invalidMetadata}: ${normalized.issues.join('; ')}` } } }
  }
  return { body: split.body, bodyLineOffset: split.lineOffset, meta: normalized.meta, resolvedArgs: normalized.args, sourcePath: absolute }
}

function formatDiagnostics(diagnostics) {
  if (diagnostics.length === 0) return ''
  return diagnostics
    .map((diagnostic) => `  ${diagnostic.code} ${diagnostic.line}:${diagnostic.column} ${diagnostic.message}`)
    .join('\n')
}

function renderEnvelope(value) {
  const lines = []
  if (value?.dryRun === true) {
    lines.push(`ZCode workflow "${value.workflowId}" ${value.ok === true ? 'compiled' : 'did NOT compile'} (dry run: nothing was executed)`)
    if (value.sourcePath !== null && value.sourcePath !== undefined) lines.push(`source: ${value.sourcePath}`)
    lines.push(`ok: ${value.ok === true}`)
    const actors = Array.isArray(value.actors) ? value.actors : []
    const phases = Array.isArray(value.phases) ? value.phases : []
    // A phase label may be assembled at run time (`"Phase 1 · " + sceneId`), so a
    // static name is genuinely absent rather than lost: say so instead of
    // printing an empty string.
    const phaseLabels = phases.map((phase) => (
      typeof phase === 'string' ? phase : (phase?.name ?? phase?.title ?? '(runtime label)')
    ))
    lines.push(`phases: ${phases.length}${phases.length === 0 ? '' : ` — ${phaseLabels.join(' · ')}`}`)
    const actorLabels = actors.map((actor) => (
      typeof actor === 'string' ? actor : (actor?.name ?? `${actor?.id ?? '?'} (runtime name)`)
    ))
    lines.push(`subagents: ${actors.length}${actorLabels.length === 0 ? '' : ` — ${actorLabels.join(', ')}`}`)
    lines.push(`typed asks: ${value.askSchemas ?? 0}`)
    lines.push(`world sites: ${value.sites?.worldReads ?? 0}`)
    lines.push(`commands: ${(value.commands ?? []).length}`)
    const declared = Array.isArray(value.artifactSites) ? value.artifactSites : []
    if (declared.length > 0) {
      lines.push(`declared artifacts: ${declared.length} — ${declared.map((site) => `${site.artifactId ?? site.id ?? '?'}(${site.op ?? site.kind ?? '?'})`).join(', ')}`)
    }
    const diagnostics = Array.isArray(value.diagnostics) ? value.diagnostics : []
    if (diagnostics.length === 0) {
      lines.push('diagnostics: none')
    } else {
      lines.push(`diagnostics (${diagnostics.length}):`)
      for (const entry of diagnostics.slice(0, 20)) {
        lines.push(`- ${entry.code} ${entry.line}:${entry.column} ${entry.message}`)
      }
    }
    return lines.join('\n')
  }

  if (value?.background === true && value?.status === RUN_STATUS.running) {
    lines.push(`ZCode workflow "${value.workflow ?? value.workflowId ?? 'workflow'}" started in the background.`)
    lines.push(`run: ${value.runId}`)
    lines.push('Do not poll this run; stop calling status tools.')
    lines.push(
      'This session will be woken automatically when the run settles or when a subagent asks a question '
      + 'that needs your decision.',
    )
    if (Array.isArray(value.phases) && value.phases.length > 0) {
      const labels = value.phases.map((phase) => (
        typeof phase === 'string' ? phase : (phase?.name ?? phase?.title ?? '(runtime label)')
      ))
      lines.push(`phases: ${labels.join(' · ')}`)
    }
    return lines.join('\n')
  }

  if (value?.confirmation !== undefined) {
    const { decision, feedback, reason } = value.confirmation
    const label = value.workflowId ?? 'workflow'
    const suffix = value.runId === undefined ? '' : ` (run ${value.runId})`
    if (decision === 'revise') {
      lines.push(`ZCode workflow "${label}"${suffix} was NOT executed — user requested modifications before running.`)
      lines.push(`User feedback: ${feedback ?? ''}`)
      lines.push(
        'Action required: modify the workflow script according to the user\'s feedback and validate/run it again.',
      )
      return lines.join('\n')
    }
    const detail = reason ? `${decision}: ${reason}` : decision
    lines.push(`ZCode workflow "${label}"${suffix} was NOT executed — user declined execution (${detail ?? 'rejected'}).`)
    lines.push('Action required: do not retry automatically; wait for the user\'s next instruction.')
    return lines.join('\n')
  }

  // Any error means this call failed, with or without a `status`: a compile
  // failure has no run yet and used to fall through to "finished".
  if (value?.error !== undefined) {
    lines.push(`ZCode workflow "${value.workflowId ?? 'workflow'}" failed: ${value.error?.message ?? 'failed'}`)
    if (value?.runId !== undefined) lines.push(`run: ${value.runId}`)
    if (value?.resumed === true) {
      const reused = value.cachedNodes === undefined ? 0 : value.cachedNodes
      lines.push(`resumed: attempt ${value.resumeCount ?? 1}, ${reused} completed step(s) replayed from the journal (0 model calls for those steps)`)
    }
    const diagnostics = Array.isArray(value.diagnostics) ? value.diagnostics : []
    if (diagnostics.length > 0) {
      lines.push(`diagnostics (${diagnostics.length}):`)
      for (const entry of diagnostics.slice(0, 20)) {
        lines.push(`- ${entry.code} ${entry.line}:${entry.column} ${entry.message}`)
      }
    }
    return lines.join('\n')
  }

  const summary = value?.workflowId === undefined
    ? 'ZCode workflow finished.'
    : `ZCode workflow "${value.workflowId}" finished`
  lines.push(summary + (value?.agentsStarted === undefined ? '' : ` (${value.agentsStarted} subagent(s)).`))
  if (value?.runId !== undefined) lines.push(`run: ${value.runId}`)
  if (value?.resumed === true) {
    // A resumed attempt must be visible as one: the run id is deliberately the
    // same as the original, so nothing else would distinguish them.
    const reused = value.cachedNodes === undefined ? 0 : value.cachedNodes
    // Precise wording: the REPLAYED steps cost nothing; the run may still have
    // called the model for the steps that were not replayable.
    lines.push(`resumed: attempt ${value.resumeCount ?? 1}, ${reused} completed step(s) replayed from the journal (0 model calls for those steps)`)
  }
  if (value?.primaryMarkdown !== undefined && value.primaryMarkdown !== null) {
    lines.push('')
    lines.push(String(value.primaryMarkdown))
  }
  if (Array.isArray(value?.reports) && value.reports.length > 0) {
    lines.push('')
    lines.push(`Reports (${value.reports.length}):`)
    for (const report of value.reports.slice(0, 40)) {
      lines.push(`- ${report.tag === null || report.tag === undefined ? '' : `[${report.tag}] `}${truncate(JSON.stringify(report.item), 400)}`)
    }
    if (value.reports.length > 40) lines.push(`… ${value.reports.length - 40} more`)
  }
  if (Array.isArray(value?.artifacts) && value.artifacts.length > 0) {
    lines.push('')
    lines.push(`Artifacts (${value.artifacts.length}):`)
    for (const artifact of value.artifacts) {
      const size = artifact.itemCount === undefined ? '' : ` ${artifact.itemCount} bytes`
      lines.push(`- ${artifact.id} (${artifact.kind}) v${artifact.version}${size}${artifact.primary === true ? ' [primary]' : ''}`)
    }
  }
  if (value?.value !== undefined) {
    lines.push('')
    lines.push('Return value:')
    lines.push(truncate(JSON.stringify(value.value, null, 2) ?? 'null', 20000))
  }
  return lines.join('\n')
}

function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n… [truncated ${text.length - limit} characters]`
}

function workflowRoots(settings, directory) {
  return [
    { scope: 'project', dir: resolve(directory, settings.projectWorkflowDir) },
    { scope: 'global', dir: settings.globalWorkflowDir },
  ]
}

async function scanWorkflows(settings, directory, query) {
  const roots = workflowRoots(settings, directory)
  const seen = new Set()
  const out = []
  for (const root of roots) {
    let names
    try {
      names = await readdir(root.dir)
    } catch {
      continue
    }
    for (const entry of names.sort()) {
      if (!entry.endsWith('.dwf.ts')) continue
      const absolute = join(root.dir, entry)
      const display = basename(entry, '.dwf.ts')
      if (seen.has(display)) continue
      let info
      try {
        info = await stat(absolute)
        if (!info.isFile()) continue
      } catch {
        continue
      }
      const parsed = await describeWorkflowFile(absolute)
      if (parsed === undefined) continue
      seen.add(display)
      const haystack = `${display} ${parsed.description ?? ''} ${parsed.whenToUse ?? ''}`.toLowerCase()
      if (typeof query === 'string' && query !== '' && !haystack.includes(query.toLowerCase())) continue
      out.push({
        name: display,
        scope: root.scope,
        path: absolute,
        description: parsed.description ?? '',
        whenToUse: parsed.whenToUse,
        args: parsed.args,
      })
    }
  }
  return out
}

async function describeWorkflowFile(absolute) {
  try {
    const text = await readFile(absolute, 'utf8')
    const split = splitFrontmatter(text)
    if (split.error !== undefined) return undefined
    const parsed = parseFrontmatterYaml(split.block)
    if (parsed.ok !== true) return undefined
    const description = typeof parsed.value.description === 'string' ? parsed.value.description.trim() : undefined
    const whenToUse = typeof parsed.value.whenToUse === 'string' ? parsed.value.whenToUse : undefined
    const declared = parsed.value.args
    const args = declared !== null && typeof declared === 'object' && !Array.isArray(declared) ? declared : undefined
    return { description, whenToUse, args }
  } catch {
    return undefined
  }
}

async function workingDirectoryOf(ctx, exec) {
  try {
    const working = ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory
    if (exec?.agent !== undefined && working !== undefined) {
      try {
        const declared = working.get(exec.agent)
        if (typeof declared === 'string' && declared !== '') return declared
      } catch {
        // an unpublished Agent may have no committed directory yet
      }
      const ensured = await working.ensure(exec.agent)
      if (typeof ensured === 'string' && ensured !== '') return ensured
    }
  } catch (error) {
    console.warn(`[workflow-zcode] working directory unavailable: ${messageOf(error)}`)
  }
  return process.cwd()
}

/**
 * Pick one reusable named actor session from the most recent settled runs of
 * the same calling session. The caller supplies the atomic claim: an already
 * owned or concurrently claimed session is skipped, never shared.
 *
 * Anonymous actors, a different calling session, a different persona, a live
 * run, or a session already used in this run all yield `undefined`.
 */
function selectReusableActorSession({
  journal,
  parentSessionId,
  runId,
  name,
  persona,
  used = new Set(),
  claim = () => true,
}) {
  if (typeof name !== 'string' || name.trim() === '') return undefined
  if (typeof parentSessionId !== 'string' || parentSessionId === '') return undefined
  if (typeof journal?.listRuns !== 'function' || typeof journal?.listActors !== 'function') return undefined
  const target = inputHash({ name, persona: persona ?? null })
  const runs = journal.listRuns({ parentSessionId, limit: 256 })
  for (const run of runs) {
    if (run.id === runId || !['completed', 'failed', 'cancelled'].includes(run.status)) continue
    for (const actor of journal.listActors(run.id)) {
      if (!actor.sessionId || used.has(actor.sessionId) || actor.name !== name) continue
      if (inputHash({ name: actor.name, persona: actor.persona ?? null }) !== target) continue
      if (claim(actor.sessionId) === false) continue
      used.add(actor.sessionId)
      return actor.sessionId
    }
  }
  return undefined
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

export {
  resolveArgs, splitFrontmatter, parseFrontmatterYaml, normalizeFrontmatter, compile, renderEnvelope,
  CONFIRM_OPTIONS,
  // Exported for the route tests: the cancel/read/list handlers are pure
  // functions of (store, activeRuns), so they can be exercised without a Host.
  registerRunRoutes,
  // Exported for the launch-path tests: these validate before spending a model call.
  startResumeFromUi, configureRunFromUi, updateRunSettingsOnly, resolveMaxConcurrency, resolveSubagentModel,
  // Exported for the cross-plugin confirmation test: the bridge answers this
  // exact `userQuestions.ask` call through dsh_respond_interaction.
  confirmWorkflowExecution,
  selectReusableActorSession,
}
