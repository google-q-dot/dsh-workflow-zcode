/**
 * The run-configuration dialog's contract, without a browser.
 *
 * The dialog is where a run's settings are changed, so the interesting
 * questions are not visual: which session it belongs to when the page has no
 * session of its own, what it does when the model directory refuses to load,
 * how a manual `provider/model` route is validated, and — after a change that
 * keeps the same run — that the panel re-reads THAT run instead of silently
 * letting the old trace stand.
 *
 * All of it is pinned against the shapes the installed Harness actually
 * exposes: `ctx.modelDirectories.directoryFor()` throws for an unknown session
 * (ui-model-selection/src/client/service.ts), and its snapshot carries
 * `groups` / `failures` / `error` (directory.ts).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')

/** Load client.js with a minimal React stub, returning its exports. */
function loadClient() {
  let loaded
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat() }
    },
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  }
  const window = { __ModuleLoader__: { load({ factory }) { loaded = factory(() => react) } } }
  const previous = globalThis.window
  globalThis.window = window
  try {
    new Function('window', 'fetch', clientSource)(window, async () => ({ json: async () => ({ ok: true, value: {} }) }))
  } finally {
    globalThis.window = previous
  }
  return loaded
}

/** Walk an element tree, invoking function components. */
function walk(node, visit) {
  if (node === null || node === undefined || node === false) return
  if (Array.isArray(node)) {
    for (const entry of node) walk(entry, visit)
    return
  }
  if (typeof node === 'function') {
    walk(node({}), visit)
    return
  }
  if (typeof node === 'object') {
    visit(node)
    if (typeof node.type === 'function') {
      walk(node.type(node.props ?? {}), visit)
      return
    }
    walk(node.children ?? node.props?.children, visit)
  }
}

function textOf(node) {
  let out = ''
  walk(node, (element) => {
    const children = element.children ?? element.props?.children
    const list = Array.isArray(children) ? children : [children]
    for (const child of list) {
      if (typeof child === 'string' || typeof child === 'number') out += `${child} `
    }
  })
  return out
}

function byTestId(node, id) {
  const found = []
  walk(node, (element) => {
    if (element.props?.['data-testid'] === id) found.push(element)
  })
  return found
}

/** A directory stub with the real snapshot shape. */
function directoryContext(snapshot) {
  return {
    get: (name) => (name === 'modelDirectories'
      ? { directoryFor: () => ({ store: { getSnapshot: () => snapshot, subscribe: () => () => {} }, load: async () => snapshot }) }
      : undefined),
  }
}

const READY_CATALOG = {
  status: 'ready',
  error: null,
  failures: [],
  groups: [
    { id: 'cpa', name: 'CPA', models: [{ id: 'gpt-6.1', name: 'GPT-6.1' }, { id: 'gpt-image', name: 'GPT Image' }] },
    { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'v4.1', name: 'V4.1' }] },
  ],
}

test('config: the dialog session falls back to the run parent session', () => {
  const client = loadClient()
  const { effectiveSessionId } = client.__internals
  assert.equal(effectiveSessionId({ parentSessionId: 'run-parent' }, 'page-session'), 'page-session')
  // A full-page panel (scope "all") has no session of its own: the run's
  // parent is the only identity the model directory can be resolved for.
  assert.equal(effectiveSessionId({ parentSessionId: 'run-parent' }, undefined), 'run-parent')
  assert.equal(effectiveSessionId({ parentSessionId: 'run-parent' }, ''), 'run-parent')
  assert.equal(effectiveSessionId({ parentSessionId: null }, undefined), undefined)
  assert.equal(effectiveSessionId({ parentSessionId: '' }, ''), undefined)
  assert.equal(effectiveSessionId(undefined, undefined), undefined)
})

test('config: a directory lookup that throws is contained, never rendered as a crash', () => {
  const client = loadClient()
  const { resolveModelDirectory } = client.__internals
  const throwing = { get: () => ({ directoryFor: () => { throw new Error('ui-model-selection: session "x" resolved no scope') } }) }
  assert.equal(resolveModelDirectory(throwing, 'x'), undefined)
  assert.equal(resolveModelDirectory({ get: () => undefined }, 'x'), undefined)
  assert.equal(resolveModelDirectory(undefined, 'x'), undefined)
  // Without a session id the service would throw; asking is not attempted.
  assert.equal(resolveModelDirectory({ get: () => ({ directoryFor: () => { throw new Error('no scope') } }) }, undefined), undefined)
})

test('config: a provider failure is named inside the dialog, not hidden behind a generic note', () => {
  const client = loadClient()
  const { ConfigDialog } = client.__internals
  const ctx = directoryContext({
    status: 'error',
    error: 'catalog request failed',
    groups: [],
    failures: [{ id: 'cpa', name: 'CPA', message: '401 unauthorized' }],
  })
  const tree = ConfigDialog({ trace: { maxConcurrency: 13 }, sessionId: 's1', ctx, onClose: () => {}, onApply: () => {} })
  const text = textOf(tree)
  assert.match(text, /CPA/)
  assert.match(text, /401 unauthorized/)
  // A failed directory is exactly the case that needs the manual route.
  assert.equal(byTestId(tree, 'model-manual').length, 1)
})

test('config: an unusable directory still offers the session route and a manual input', () => {
  const client = loadClient()
  const { ConfigDialog } = client.__internals
  const tree = ConfigDialog({
    trace: { maxConcurrency: 13, subagentModel: '会话模型' },
    sessionId: 's1', ctx: { get: () => undefined }, onClose: () => {}, onApply: () => {},
  })
  const text = textOf(tree)
  assert.match(text, /跟随会话模型/)
  assert.match(text, /未检测到模型目录服务/)
  const manual = byTestId(tree, 'model-manual')
  assert.equal(manual.length, 1)
  assert.equal(manual[0].props.placeholder, 'provider/model')
})

test('config: a loaded directory keeps the select and hides the manual fallback', () => {
  const client = loadClient()
  const { ConfigDialog } = client.__internals
  const tree = ConfigDialog({
    trace: { maxConcurrency: 13, subagentModel: 'cpa/gpt-6.1' },
    sessionId: 's1', ctx: directoryContext(READY_CATALOG), onClose: () => {}, onApply: () => {},
  })
  const values = []
  walk(tree, (node) => { if (node.type === 'option') values.push(node.props.value) })
  assert.deepEqual(values, ['session', 'cpa/gpt-6.1', 'cpa/gpt-image', 'deepseek/v4.1'])
  assert.equal(byTestId(tree, 'model-manual').length, 0)
})

test('config: a partial provider failure still allows a manual route', () => {
  const client = loadClient()
  const { ConfigDialog } = client.__internals
  // One provider loaded, another failed: the failed provider's models cannot be
  // picked from the list, which is exactly when a typed route is needed.
  const ctx = directoryContext({
    status: 'ready',
    error: null,
    groups: [{ id: 'cpa', name: 'CPA', models: [{ id: 'gpt-6.1', name: 'GPT-6.1' }] }],
    failures: [{ id: 'minimax', name: 'MiniMax', message: 'timeout' }],
  })
  const tree = ConfigDialog({ trace: { maxConcurrency: 13 }, sessionId: 's1', ctx, onClose: () => {}, onApply: () => {} })
  const values = []
  walk(tree, (node) => { if (node.type === 'option') values.push(node.props.value) })
  assert.deepEqual(values, ['session', 'cpa/gpt-6.1'])
  assert.equal(byTestId(tree, 'model-manual').length, 1)
  assert.match(textOf(tree), /MiniMax/)
})

test('config: the manual route is validated with the server rule', () => {
  const client = loadClient()
  const { resolveDialogModel } = client.__internals
  assert.deepEqual(resolveDialogModel({ selectValue: 'session', manualText: '' }), { ok: true, value: 'session' })
  assert.deepEqual(
    resolveDialogModel({ selectValue: 'session', manualText: '  cpa/gpt-6.1 ' }),
    { ok: true, value: 'cpa/gpt-6.1' },
  )
  // The server splits on the FIRST slash, so a model id may itself contain one.
  assert.deepEqual(
    resolveDialogModel({ selectValue: 'session', manualText: 'cpa/qwen/image' }),
    { ok: true, value: 'cpa/qwen/image' },
  )
  const noModel = resolveDialogModel({ selectValue: 'session', manualText: 'cpa' })
  assert.equal(noModel.ok, false)
  assert.match(noModel.message, /provider\/model/)
  assert.equal(resolveDialogModel({ selectValue: 'session', manualText: 'cpa/' }).ok, false)
  assert.equal(resolveDialogModel({ selectValue: 'session', manualText: '/gpt-6.1' }).ok, false)
})

test('config: apply carries the manual route, and refuses an invalid one', () => {
  const client = loadClient()
  const { ConfigDialog } = client.__internals
  const applied = []
  // Pinned model with no directory: the manual field starts at the pinned value
  // so re-opening the dialog never silently downgrades the run to "session".
  const pinned = ConfigDialog({
    trace: { maxConcurrency: 20, subagentModel: 'cpa/gpt-6.1' },
    sessionId: 's1', ctx: { get: () => undefined }, onClose: () => {}, onApply: (value) => applied.push(value),
  })
  byTestId(pinned, 'config-apply')[0].props.onClick()
  assert.deepEqual(applied, [{ maxConcurrency: 20, subagentModel: 'cpa/gpt-6.1' }])

  const plain = ConfigDialog({
    trace: { maxConcurrency: 13 }, sessionId: 's1', ctx: { get: () => undefined },
    onClose: () => {}, onApply: (value) => applied.push(value),
  })
  byTestId(plain, 'config-apply')[0].props.onClick()
  assert.deepEqual(applied[1], { maxConcurrency: 13, subagentModel: 'session' })

  const invalid = ConfigDialog({
    trace: { maxConcurrency: 13, subagentModel: 'bare-provider' },
    sessionId: 's1', ctx: { get: () => undefined }, onClose: () => {}, onApply: (value) => applied.push(value),
  })
  byTestId(invalid, 'config-apply')[0].props.onClick()
  // Nothing is submitted: the server would reject it, so the click is refused here.
  assert.equal(applied.length, 2)
})

test('config: a failure inside the dialog keeps it open and names the reason', () => {
  const client = loadClient()
  const { ConfigDialog } = client.__internals
  const tree = ConfigDialog({
    trace: { maxConcurrency: 13 }, sessionId: 's1', ctx: { get: () => undefined },
    onClose: () => {}, onApply: () => {},
    error: 'run `r1` is running; stop it before changing settings',
  })
  const error = byTestId(tree, 'config-error')
  assert.equal(error.length, 1)
  assert.equal(error[0].props.role, 'alert')
  assert.match(textOf(tree), /stop it before changing settings/)
  // A rejected change is retryable: apply stays available.
  assert.equal(byTestId(tree, 'config-apply')[0].props.disabled, false)
})

test('config: a same-run change reloads THAT run; a successor selects the new one', () => {
  const client = loadClient()
  const { configOutcome } = client.__internals

  // failed/cancelled run resumed in place → the run id is unchanged, and the
  // panel must re-read it: setSelected(sameId) is a React no-op, so without an
  // explicit reload the header would keep showing the old settings.
  assert.deepEqual(
    configOutcome({ traceRunId: 'r1', result: { runId: 'r1', resumed: true, planned: true, changes: [{ field: 'maxConcurrency', label: '最大并发数', from: 13, to: 20 }] } }),
    { close: true, reload: 'r1' },
  )
  // A hot update that keeps the run running behaves the same way.
  assert.deepEqual(
    configOutcome({ traceRunId: 'r1', result: { runId: 'r1', hot: true, changes: [{ field: 'subagentModel', label: '子代理模型', from: '会话模型', to: 'cpa/gpt-6.1' }] } }),
    { close: true, reload: 'r1' },
  )
  // A completed run gets a successor: switch to it rather than reloading history.
  assert.deepEqual(
    configOutcome({ traceRunId: 'r1', result: { runId: 'r2', resumedFrom: 'r1', relaunched: true, changes: [] } }),
    { close: true, select: 'r2' },
  )
  // "nothing changed" still refreshes, so the header can never disagree with the journal.
  assert.deepEqual(
    configOutcome({ traceRunId: 'r1', result: { runId: 'r1', changed: false, changes: [] } }),
    { close: true, reload: 'r1' },
  )
  // A result without a runId closes the dialog and does nothing else.
  assert.deepEqual(configOutcome({ traceRunId: 'r1', result: {} }), { close: true })

  const rejected = configOutcome({ traceRunId: 'r1', failure: new Error('run `r1` is running; stop it before changing settings') })
  assert.equal(rejected.close, false)
  assert.match(rejected.error, /stop it before changing settings/)
  assert.equal('reload' in rejected, false)
  assert.equal('select' in rejected, false)
  // The route's error object shape is tolerated too.
  assert.match(configOutcome({ traceRunId: 'r1', failure: { code: 'launch-failed', message: 'bad model' } }).error, /bad model/)
  assert.equal(configOutcome({ traceRunId: 'r1', failure: 'boom' }).error, 'boom')
})

test('config: the page wires the outcome into the dialog and the same-run reload', () => {
  // The decision itself is covered above; this pins the wiring, because a
  // config change that closes the dialog and forgets the reload is exactly the
  // stale-header bug this test exists to prevent.
  assert.match(clientSource, /configOutcome\(\{ traceRunId/)
  assert.match(clientSource, /loadTrace\(outcome\.reload/)
  assert.match(clientSource, /setConfigError\(/)
  assert.match(clientSource, /effectiveSessionId\(trace, sessionId\)/)
  // The configure request names the session whenever one can be resolved.
  assert.match(clientSource, /sessionId: dialogSessionId/)
})