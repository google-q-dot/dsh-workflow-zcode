// Read-only, journal-scoped transcript projection. No session activation occurs.
const MAX_ITEMS = 200
const MAX_LENGTH = 2000
const MAX_TOTAL_CHARS = 200000

export class WorkflowHistoryError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

export async function readWorkflowSessionHistory({ sessionQuery, journal, runId, childSessionId, sessionId }) {
  if (typeof runId !== 'string' || !runId || typeof childSessionId !== 'string' || !childSessionId) {
    throw new WorkflowHistoryError('bad-request', 'runId and childSessionId are required')
  }
  const run = journal.getRun(runId)
  if (!run || typeof run.parentSessionId !== 'string' || !run.parentSessionId ||
      !journal.listActors(runId).some((actor) => actor.sessionId === childSessionId)) {
    throw new WorkflowHistoryError('not-found', 'workflow actor history is unavailable')
  }
  // The caller must be the session that owns the run; the child belongs to
  // this run, never to a caller-chosen arbitrary session.
  if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId === '' || sessionId !== run.parentSessionId)) {
    throw new WorkflowHistoryError('not-found', 'workflow actor history is unavailable')
  }
  if (typeof sessionQuery?.readSurface !== 'function') {
    throw new WorkflowHistoryError('unavailable', 'session history is unavailable on this Host')
  }
  const snapshot = await sessionQuery.readSurface(childSessionId)
  const header = snapshot?.session
  // Older headers can omit origin; exact parent plus journal membership stay
  // mandatory, and an explicit conflicting origin is never accepted.
  if (header?.id !== childSessionId || header.parentSession !== run.parentSessionId ||
      (header.origin !== undefined && header.origin !== 'subagent')) {
    throw new WorkflowHistoryError('identity-mismatch', 'workflow actor session identity does not match the journal')
  }
  if (!Array.isArray(snapshot.events)) throw new WorkflowHistoryError('invalid-surface', 'session history surface is invalid')

  const items = []
  for (const event of snapshot.events) {
    const role = event.type === 'user/message' ? 'user'
      : event.type === 'assistant/message' ? 'assistant'
        : event.type === 'tool/result' ? 'tool' : undefined
    if (role === undefined) continue
    const message = role === 'user' ? event.data : event.data?.message
    const content = Array.isArray(message?.content) ? message.content : []
    const parts = []
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      else if (role === 'assistant' && block?.type === 'tool-call' && typeof block.name === 'string') {
        parts.push(`[工具调用] ${block.name}${typeof block.arguments === 'string' ? `\n${block.arguments}` : ''}`)
      }
    }
    if (parts.length === 0) continue
    const text = parts.join('\n')
    items.push({ role, text: text.slice(0, MAX_LENGTH), truncated: text.length > MAX_LENGTH })
  }

  // Keep the newest turns: the head of a long transcript is the least useful
  // part of a read-only review. Both the item count and the total text budget
  // are capped, and every cut is reported.
  const kept = []
  let chars = 0
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (kept.length >= MAX_ITEMS) break
    if (kept.length > 0 && chars + item.text.length > MAX_TOTAL_CHARS) break
    kept.unshift(item)
    chars += item.text.length
  }
  const omitted = items.length - kept.length
  return {
    items: kept,
    omitted,
    truncated: omitted > 0 || kept.some((item) => item.truncated),
    capturedThroughSeq: snapshot.capturedThroughSeq ?? null,
  }
}