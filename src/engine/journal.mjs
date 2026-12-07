/**
 * The run journal: ZCode's `dwf_*` tables on `node:sqlite`.
 *
 * Why a real database instead of JSON files: the journal is the only thing
 * that makes a run inspectable after the fact and resumable without spending
 * tokens twice. `(run_id, site_id, ordinal)` is the natural key of one call,
 * `input_hash` is the determinism guard carried beside it, and every row is
 * scoped by the owning Session and workspace so one Session's runs never leak
 * into another's list.
 *
 * The table shapes follow `.recon/db/schema.sql` column for column for the four
 * `dwf_*` tables the origin has. `dwf_artifact` is ours: the origin keeps
 * artifacts as `kind='artifact'` nodes plus a pointer, which cannot express
 * versions, a `primary` flag or a preview, so a run's deliverables get their
 * own table here.
 *
 * @module dsh-workflow-zcode/engine/journal
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/** Run lifecycle, matching the origin's `dwf_run.status` CHECK list. */
export const RUN_STATUS = Object.freeze({
  pending: 'pending',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
})

/** Node lifecycle. The origin has no 'queued': a node row appears when it dispatches. */
export const NODE_STATUS = Object.freeze({
  running: 'running',
  completed: 'completed',
  failed: 'failed',
})

/** Node kinds, matching the origin's `dwf_node.kind` CHECK list. */
export const NODE_KIND = Object.freeze({
  ask: 'ask',
  worldRead: 'world-read',
  worldRun: 'world-run',
  report: 'report',
  artifact: 'artifact',
})

/** Artifact kinds. Content artifacts preview from stored text; preset ones render from `report()` items. */
export const ARTIFACT_KIND = Object.freeze({
  file: 'file',
  markdown: 'markdown',
  table: 'table',
  metrics: 'metrics',
  board: 'board',
  chart: 'chart',
})

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dwf_run (
  id text primary key,
  parent_session_id text,
  cwd text,
  name text,
  script_text text,
  script_hash text,
  plan_json text,
  args_json text,
  tool_call_id text,
  resumed_from text,
  caps_max_concurrency integer not null,
  spent_tokens integer not null default 0,
  resume_count integer not null default 0,
  time_last_resumed integer,
  status text not null check(status in ('pending','running','completed','failed','cancelled')),
  result_json text,
  failure_json text,
  time_created integer not null,
  time_updated integer not null
);
CREATE INDEX IF NOT EXISTS dwf_run_session ON dwf_run(parent_session_id, time_updated);
CREATE INDEX IF NOT EXISTS dwf_run_cwd ON dwf_run(cwd, time_updated);

CREATE TABLE IF NOT EXISTS dwf_actor (
  id integer primary key autoincrement,
  run_id text not null references dwf_run(id) on delete cascade,
  site_id text not null,
  ordinal integer not null,
  name text,
  persona_json text,
  resolved_model text,
  session_id text,
  tokens integer not null default 0,
  time_created integer not null,
  time_updated integer not null,
  unique(run_id, site_id, ordinal)
);

CREATE TABLE IF NOT EXISTS dwf_node (
  id integer primary key autoincrement,
  run_id text not null references dwf_run(id) on delete cascade,
  site_id text not null,
  ordinal integer not null,
  kind text not null check(kind in ('ask','world-read','world-run','report','artifact')),
  actor_site_id text,
  actor_ordinal integer,
  actor_seq integer,
  input_hash text not null,
  input_json text,
  status text not null check(status in ('running','completed','failed')),
  result_json text,
  error_json text,
  stats_json text,
  message_boundary integer,
  artifact_id text,
  time_created integer not null,
  time_updated integer not null,
  unique(run_id, site_id, ordinal)
);
CREATE INDEX IF NOT EXISTS dwf_node_run ON dwf_node(run_id);
CREATE INDEX IF NOT EXISTS dwf_node_artifact ON dwf_node(run_id, artifact_id);

CREATE TABLE IF NOT EXISTS dwf_artifact (
  id integer primary key autoincrement,
  run_id text not null references dwf_run(id) on delete cascade,
  artifact_id text not null,
  kind text not null check(kind in ('file','markdown','table','metrics','board','chart')),
  title text,
  description text,
  content_type text,
  source_path text,
  spec_json text,
  version integer not null default 1,
  primary_flag integer not null default 0,
  item_count integer,
  body text,
  time_created integer not null,
  time_updated integer not null,
  unique(run_id, artifact_id)
);

CREATE TABLE IF NOT EXISTS dwf_artifact_version (
  id integer primary key autoincrement,
  run_id text not null references dwf_run(id) on delete cascade,
  artifact_id text not null,
  version integer not null,
  kind text not null,
  title text,
  description text,
  content_type text,
  source_path text,
  spec_json text,
  item_count integer,
  body text,
  content_hash text,
  time_created integer not null,
  unique(run_id, artifact_id, version)
);

CREATE TABLE IF NOT EXISTS dwf_event (
  id integer primary key autoincrement,
  run_id text not null references dwf_run(id) on delete cascade,
  sequence integer not null,
  type text not null,
  payload_json text not null,
  time_created integer not null,
  unique(run_id, sequence)
);
CREATE INDEX IF NOT EXISTS dwf_event_run ON dwf_event(run_id, sequence);

CREATE TABLE IF NOT EXISTS dwf_session_policy (
  session_id text primary key,
  auto_approve integer not null default 0,
  time_updated integer not null
);
CREATE TABLE IF NOT EXISTS dwf_actor_lease (
  session_id text primary key,
  owner_token text not null,
  run_id text,
  actor_site_id text,
  actor_ordinal integer,
  time_claimed integer not null
);
CREATE UNIQUE INDEX IF NOT EXISTS dwf_actor_lease_owner ON dwf_actor_lease(owner_token);
CREATE TABLE IF NOT EXISTS dwf_run_lease (
  run_id text primary key,
  owner_token text not null,
  time_claimed integer not null
);
CREATE UNIQUE INDEX IF NOT EXISTS dwf_run_lease_owner ON dwf_run_lease(owner_token);
`

const now = () => Date.now()

/**
 * Statuses a prune may remove. Everything else is somebody's live work.
 *
 * The set is deliberately explicit rather than "not pending and not running":
 * a new status added to `RUN_STATUS` later must not silently become
 * prunable. It has to be added here on purpose.
 */
const PRUNABLE_STATUS = new Set([
  RUN_STATUS.completed,
  RUN_STATUS.failed,
  RUN_STATUS.cancelled,
])

/**
 * Validate a `statuses` filter for a prune.
 *
 * A non-terminal status is rejected instead of being silently dropped: a
 * caller that asks to prune `running` runs must get an error, never a quiet
 * widening of the scope we chose ourselves.
 *
 * @param {unknown} value
 * @returns {Set<string>}
 */
function normalisePruneStatuses(value) {
  const list = Array.isArray(value) ? value : [value]
  const wanted = new Set()
  for (const entry of list) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new TypeError('pruneRuns: statuses must be a non-empty list of status names')
    }
    const status = entry.trim()
    if (!PRUNABLE_STATUS.has(status)) {
      throw new RangeError(
        `pruneRuns: status "${status}" is not a finished status; only ${[...PRUNABLE_STATUS].join(', ')} can be pruned`,
      )
    }
    wanted.add(status)
  }
  if (wanted.size === 0) throw new TypeError('pruneRuns: statuses must name at least one status')
  return wanted
}

/**
 * Validate an `olderThanMs` age filter.
 *
 * @param {unknown} value
 * @returns {number} an absolute timestamp cutoff.
 */
function normalisePruneAge(value) {
  const age = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof age !== 'number' || !Number.isFinite(age) || age < 0) {
    throw new TypeError('pruneRuns: olderThanMs must be a non-negative number of milliseconds')
  }
  return now() - age
}

/**
 * Validate a `maxDelete` cap.
 *
 * @param {unknown} value
 * @returns {number}
 */
function normalisePruneLimit(value) {
  const limit = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
    throw new TypeError('pruneRuns: maxDelete must be a positive integer')
  }
  return Math.trunc(limit)
}

/** Add a column when an older database does not have it yet. */
function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all()
  if (columns.some((entry) => entry.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}
/** Whether a lease token's owning process still exists. */
function leaseOwnerAlive(token) {
  const pid = Number.parseInt(String(token).split(':')[0], 10)
  if (!Number.isSafeInteger(pid) || pid <= 0) return true // unknown owner: never steal
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

const json = (value) => (value === undefined ? null : JSON.stringify(value))
const parse = (text) => {
  if (text === null || text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Open (and migrate) the journal.
 *
 * @param {object} [options]
 * @param {string} [options.file] database path, or `:memory:` for tests
 * @param {{ measure: Function, remove: Function }} [options.artifactStore]
 *   the run's artifact snapshots on disk, so a prune can reclaim them.
 * @returns {Journal}
 */
export function openJournal({ file = ':memory:', artifactStore } = {}) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(SCHEMA)
  // A journal written by an earlier build lacks the resume/version columns; add
  // them in place so an upgrade never requires deleting a user's run history.
  ensureColumn(db, 'dwf_run', 'resume_count', 'integer not null default 0')
  ensureColumn(db, 'dwf_run', 'time_last_resumed', 'integer')
  ensureColumn(db, 'dwf_artifact_version', 'content_hash', 'text')
  // Everything needed to re-run a settled run: resume must not depend on the
  // original file still existing, or on the caller re-sending the script.
  ensureColumn(db, 'dwf_run', 'plan_json', 'text')
  // Actor token usage accumulates over turns; a dedicated column keeps the
  // panel's roster honest without recomputing from events.
  ensureColumn(db, 'dwf_actor', 'tokens', 'integer not null default 0')

  let closed = false

  // The run's artifact snapshots on disk. A prune reclaims them together with
  // the journal rows, so the journal has to know where they live.
  const journalArtifactStore = artifactStore

  const statements = {
    insertRun: db.prepare(`INSERT INTO dwf_run
      (id, parent_session_id, cwd, name, script_text, script_hash, plan_json, args_json, tool_call_id,
       resumed_from, caps_max_concurrency, spent_tokens, status, time_created, time_updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?,?)`),
    selectRun: db.prepare('SELECT * FROM dwf_run WHERE id = ?'),
    listRunsAll: db.prepare('SELECT * FROM dwf_run ORDER BY time_updated DESC LIMIT ?'),
    listRunsBySession: db.prepare(
      'SELECT * FROM dwf_run WHERE parent_session_id = ? ORDER BY time_updated DESC LIMIT ?',
    ),
    listRunsByCwd: db.prepare('SELECT * FROM dwf_run WHERE cwd = ? ORDER BY time_updated DESC LIMIT ?'),
    listRunsForPruning: db.prepare('SELECT * FROM dwf_run ORDER BY time_updated ASC'),
    listRunsForPruningBySession: db.prepare(
      'SELECT * FROM dwf_run WHERE parent_session_id = ? ORDER BY time_updated ASC',
    ),
    listLiveRuns: db.prepare("SELECT * FROM dwf_run WHERE status IN ('pending','running') ORDER BY time_created"),
    failRunningNodes: db.prepare(
      "UPDATE dwf_node SET status = 'failed', error_json = ?, time_updated = ? WHERE run_id = ? AND status = 'running'",
    ),
    setRunStatus: db.prepare(`UPDATE dwf_run
      SET status = ?, result_json = ?, failure_json = ?, spent_tokens = ?, time_updated = ?
      WHERE id = ?`),
    upsertActor: db.prepare(`INSERT INTO dwf_actor
      (run_id, site_id, ordinal, name, persona_json, resolved_model, session_id, tokens, time_created, time_updated)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(run_id, site_id, ordinal) DO UPDATE SET
        name = excluded.name, persona_json = excluded.persona_json,
        resolved_model = excluded.resolved_model, session_id = excluded.session_id,
        tokens = excluded.tokens, time_updated = excluded.time_updated`),
    listActors: db.prepare('SELECT * FROM dwf_actor WHERE run_id = ? ORDER BY id'),
    upsertNode: db.prepare(`INSERT INTO dwf_node
      (run_id, site_id, ordinal, kind, actor_site_id, actor_ordinal, actor_seq, input_hash, input_json,
       status, result_json, error_json, stats_json, message_boundary, artifact_id,
       time_created, time_updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(run_id, site_id, ordinal) DO UPDATE SET
        status = excluded.status, result_json = excluded.result_json,
        error_json = excluded.error_json, stats_json = excluded.stats_json,
        message_boundary = excluded.message_boundary, artifact_id = excluded.artifact_id,
        time_updated = excluded.time_updated`),
    listNodes: db.prepare('SELECT * FROM dwf_node WHERE run_id = ? ORDER BY id'),
    findNode: db.prepare('SELECT * FROM dwf_node WHERE run_id = ? AND site_id = ? AND ordinal = ?'),
    upsertArtifact: db.prepare(`INSERT INTO dwf_artifact
      (run_id, artifact_id, kind, title, description, content_type, source_path, spec_json,
       version, primary_flag, item_count, body, time_created, time_updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(run_id, artifact_id) DO UPDATE SET
        kind = excluded.kind, title = excluded.title, description = excluded.description,
        content_type = excluded.content_type, source_path = excluded.source_path,
        spec_json = excluded.spec_json, version = excluded.version,
        -- A later version that does not claim primary must NOT clear the flag a
        -- previous version set: primary names the run's deliverable, not the
        -- newest write.
        primary_flag = max(excluded.primary_flag, dwf_artifact.primary_flag),
        item_count = excluded.item_count,
        body = excluded.body, time_updated = excluded.time_updated`),
    insertArtifactVersion: db.prepare(`INSERT INTO dwf_artifact_version
      (run_id, artifact_id, version, kind, title, description, content_type, source_path,
       spec_json, item_count, body, content_hash, time_created)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(run_id, artifact_id, version) DO UPDATE SET
        kind = excluded.kind, title = excluded.title, description = excluded.description,
        content_type = excluded.content_type, source_path = excluded.source_path,
        spec_json = excluded.spec_json, item_count = excluded.item_count,
        body = excluded.body, content_hash = excluded.content_hash`),
    listArtifactVersions: db.prepare(
      'SELECT * FROM dwf_artifact_version WHERE run_id = ? AND artifact_id = ? ORDER BY version',
    ),
    listArtifacts: db.prepare('SELECT * FROM dwf_artifact WHERE run_id = ? ORDER BY id'),
    nextSequence: db.prepare(
      'SELECT coalesce(max(sequence) + 1, 0) AS next FROM dwf_event WHERE run_id = ?',
    ),
    insertEvent: db.prepare(
      'INSERT INTO dwf_event (run_id, sequence, type, payload_json, time_created) VALUES (?,?,?,?,?)',
    ),
    listEvents: db.prepare(
      'SELECT * FROM dwf_event WHERE run_id = ? AND sequence >= ? ORDER BY sequence LIMIT ?',
    ),
    selectSessionPolicy: db.prepare(
      'SELECT auto_approve FROM dwf_session_policy WHERE session_id = ?',
    ),
    upsertSessionPolicy: db.prepare(`INSERT INTO dwf_session_policy
      (session_id, auto_approve, time_updated) VALUES (?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET
        auto_approve = excluded.auto_approve, time_updated = excluded.time_updated`),
    findActorBySession: db.prepare(
      'SELECT * FROM dwf_actor WHERE session_id = ? ORDER BY id DESC LIMIT 1',
    ),
    findActorByRunId: db.prepare(
      'SELECT * FROM dwf_actor WHERE run_id = ? AND session_id = ? ORDER BY id LIMIT 1',
    ),
    findActorRunBySession: db.prepare(`SELECT r.* FROM dwf_run r
      WHERE r.id = (SELECT a.run_id FROM dwf_actor a WHERE a.session_id = ? ORDER BY a.id LIMIT 1)`),
    insertSessionLease: db.prepare(`INSERT INTO dwf_actor_lease
      (session_id, owner_token, run_id, actor_site_id, actor_ordinal, time_claimed)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(session_id) DO NOTHING`),
    selectSessionLease: db.prepare('SELECT * FROM dwf_actor_lease WHERE session_id = ?'),
    selectSessionLeaseByOwner: db.prepare('SELECT * FROM dwf_actor_lease WHERE owner_token = ?'),
    deleteSessionLease: db.prepare('DELETE FROM dwf_actor_lease WHERE owner_token = ?'),
    listSessionLeases: db.prepare('SELECT * FROM dwf_actor_lease ORDER BY session_id'),
    insertRunLease: db.prepare(`INSERT INTO dwf_run_lease
      (run_id, owner_token, time_claimed) VALUES (?,?,?)
      ON CONFLICT(run_id) DO NOTHING`),
    selectRunLease: db.prepare('SELECT * FROM dwf_run_lease WHERE run_id = ?'),
    deleteRunLease: db.prepare('DELETE FROM dwf_run_lease WHERE owner_token = ?'),
    listRunLeases: db.prepare('SELECT * FROM dwf_run_lease ORDER BY run_id'),
    deleteRunIfSettled: db.prepare(
      "DELETE FROM dwf_run WHERE id = ? AND status IN ('completed','failed','cancelled')",
    ),
  }

  const mapRun = (row) => (row === undefined ? undefined : {
    id: row.id,
    parentSessionId: row.parent_session_id,
    cwd: row.cwd,
    name: row.name,
    scriptText: row.script_text,
    scriptHash: row.script_hash,
    plan: parse(row.plan_json),
    args: parse(row.args_json),
    toolCallId: row.tool_call_id,
    resumedFrom: row.resumed_from,
    capsMaxConcurrency: row.caps_max_concurrency,
    spentTokens: row.spent_tokens,
    resumeCount: row.resume_count ?? 0,
    timeLastResumed: row.time_last_resumed ?? undefined,
    status: row.status,
    result: parse(row.result_json),
    failure: parse(row.failure_json),
    timeCreated: row.time_created,
    timeUpdated: row.time_updated,
  })

  const mapActor = (row) => ({
    siteId: row.site_id,
    ordinal: row.ordinal,
    name: row.name,
    persona: parse(row.persona_json),
    resolvedModel: row.resolved_model,
    sessionId: row.session_id,
    tokens: row.tokens ?? 0,
  })

  const mapLease = (row) => ({
    sessionId: row.session_id,
    token: row.owner_token,
    runId: row.run_id,
    siteId: row.actor_site_id,
    ordinal: row.actor_ordinal,
    claimedAt: row.time_claimed,
  })

  const mapNode = (row) => ({
    siteId: row.site_id,
    ordinal: row.ordinal,
    kind: row.kind,
    actorSiteId: row.actor_site_id,
    actorOrdinal: row.actor_ordinal,
    actorSeq: row.actor_seq,
    inputHash: row.input_hash,
    input: parse(row.input_json),
    status: row.status,
    result: parse(row.result_json),
    error: parse(row.error_json),
    stats: parse(row.stats_json),
    messageBoundary: row.message_boundary,
    artifactId: row.artifact_id,
    timeCreated: row.time_created,
    timeUpdated: row.time_updated,
  })

  const mapArtifact = (row) => ({
    artifactId: row.artifact_id,
    kind: row.kind,
    title: row.title,
    description: row.description,
    contentType: row.content_type,
    sourcePath: row.source_path,
    spec: parse(row.spec_json),
    version: row.version,
    primary: row.primary_flag === 1,
    itemCount: row.item_count,
    body: row.body,
  })

  const api = {
    file,
    // Where this journal's runs keep their artifact snapshots. The publisher
    // must be pointed at exactly this directory, so that a prune removes the
    // bytes the publisher wrote.
    artifactRoot: artifactStore?.artifactRoot,

    /** Insert one run row. A duplicate id throws rather than silently reusing. */
    createRun({ id, parentSessionId, cwd, name, scriptText, scriptHash, plan, args, toolCallId, resumedFrom, capsMaxConcurrency = 0 }) {
      const at = now()
      statements.insertRun.run(
        id, parentSessionId ?? null, cwd ?? null, name ?? null, scriptText ?? null,
        scriptHash ?? null, json(plan), json(args), toolCallId ?? null, resumedFrom ?? null,
        capsMaxConcurrency, RUN_STATUS.pending, at, at,
      )
      return this.getRun(id)
    },

    getRun(id) {
      return mapRun(statements.selectRun.get(id))
    },

    /**
     * List runs. Scope wins over breadth: a caller that knows its Session or
     * workspace gets only those runs, never the whole machine's.
     */
    listRuns({ parentSessionId, cwd, limit = 64 } = {}) {
      const bounded = Math.max(1, Math.min(256, Math.floor(limit)))
      const rows = parentSessionId === undefined
        ? (cwd === undefined
          ? statements.listRunsAll.all(bounded)
          : statements.listRunsByCwd.all(cwd, bounded))
        : statements.listRunsBySession.all(parentSessionId, bounded)
      return rows.map(mapRun)
    },

    /**
     * Mark a new attempt as actually executing.
     *
     * `createRun` inserts `pending` (the row exists before the sandbox starts),
     * and nothing else used to move it: a live run stayed "queued" forever in
     * the panel even while nodes and phases were being written. A settled row
     * is never reopened here; only pending/running rows transition.
     */
    markRunning(id) {
      db.prepare(`UPDATE dwf_run SET status = ?, time_updated = ?
        WHERE id = ? AND status IN (?, ?)`)
        .run(RUN_STATUS.running, now(), id, RUN_STATUS.pending, RUN_STATUS.running)
      return this.getRun(id)
    },

    /**
     * Reopen a settled run for resume.
     *
     * The previous failure is cleared because this attempt has not failed yet;
     * the count is what the panel shows as "第 N 次续跑".
     */
    markResumed(id) {
      db.prepare(`UPDATE dwf_run SET status = ?, result_json = NULL, failure_json = NULL,
        resume_count = resume_count + 1, time_last_resumed = ?, time_updated = ? WHERE id = ?`)
        .run(RUN_STATUS.running, now(), now(), id)
      return this.getRun(id)
    },

    settleRun(id, { status, result, failure, spentTokens = 0 }) {
      statements.setRunStatus.run(status, json(result), json(failure), spentTokens, now(), id)
      return this.getRun(id)
    },

    /** Replace the stored plan (used when the UI applies new settings). */
    updatePlan(id, plan) {
      db.prepare('UPDATE dwf_run SET plan_json = ?, time_updated = ? WHERE id = ?').run(json(plan), now(), id)
      return this.getRun(id)
    },

    /** Change the run's recorded concurrency window. */
    setRunCaps(id, capsMaxConcurrency) {
      db.prepare('UPDATE dwf_run SET caps_max_concurrency = ?, time_updated = ? WHERE id = ?')
        .run(Number(capsMaxConcurrency), now(), id)
      return this.getRun(id)
    },

    /** Delete one run and everything hanging off it (FKs cascade). */
    deleteRun(id) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = db.prepare('DELETE FROM dwf_run WHERE id = ?').run(id)
        const deleted = Number(result?.changes ?? 0) > 0
        if (deleted) {
          db.prepare('DELETE FROM dwf_actor_lease WHERE run_id = ?').run(id)
          db.prepare('DELETE FROM dwf_run_lease WHERE run_id = ?').run(id)
        }
        db.exec('COMMIT')
        return deleted
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* rollback is best effort */ }
        throw error
      }
    },

    /**
     * Remove old finished runs — the journal rows, their children, and their
     * artifact snapshots on disk.
     *
     * A workflow journal only grows: every run keeps its script, its node
     * rows, its trace and its published artifacts, forever. On a machine that
     * runs workflows daily that becomes gigabytes under `~/.dsh/zcode-workflow`
     * with no way to reclaim them. This is the reclaim.
     *
     * The safety rules, in order of importance:
     *
     * 1. **Only finished runs are ever removed.** A run that is `pending` or
     *    `running` is skipped and counted in `skippedActiveCount` — it is
     *    somebody's work in progress, and deleting it would break a live
     *    controller. A run id that the host currently holds open is skipped
     *    for the same reason, even if its row somehow says `completed`.
     * 2. **Nothing is deleted by accident.** `dryRun` defaults to `true`: the
     *    default call reports what *would* go and touches nothing.
     * 3. **A caller cannot smuggle an active status past the filter.** A
     *    `statuses` list naming a non-terminal status is rejected outright
     *    rather than silently ignored, because a caller that believes it
     *    scoped the prune must never have it widened by us.
     * 4. **Deletion is bounded.** `maxDelete` caps how many runs one call may
     *    remove, and `olderThanMs` keeps recent runs out of scope.
     *
     * Disk cleanup happens BEFORE the row is deleted. If the snapshot
     * directory cannot be removed we keep the journal row, so the run stays
     * visible and can be retried, instead of leaving orphaned bytes that no
     * run points at any more.
     *
     * @param {object} [options]
     * @param {boolean} [options.dryRun=true] report only; delete nothing.
     * @param {number} [options.olderThanMs] only runs settled longer ago than this.
     * @param {string[]} [options.statuses] only these terminal statuses.
     * @param {number} [options.maxDelete] cap on how many runs to remove.
     * @param {string} [options.sessionId] only runs owned by this session.
     * @param {object} [options.artifactStore] `{ measure, remove }` for snapshots.
     *   Defaults to the store the journal was opened with.
     * @param {Iterable<string>} [options.protectedRunIds] run ids to keep.
     * @returns {{ dryRun: boolean, matchedCount: number, deletedCount: number,
     *   skippedActiveCount: number, runs: object[] }}
     */
    pruneRuns({
      dryRun = true,
      olderThanMs,
      statuses,
      maxDelete,
      sessionId,
      artifactStore: artifactStoreOverride,
      protectedRunIds,
    } = {}) {
      if (closed) {
        return { dryRun: true, matchedCount: 0, deletedCount: 0, skippedActiveCount: 0, runs: [] }
      }
      const artifactStore = artifactStoreOverride ?? journalArtifactStore
      if (typeof dryRun !== 'boolean') throw new TypeError('pruneRuns: dryRun must be a boolean')
      const wanted = statuses === undefined ? null : normalisePruneStatuses(statuses)
      const cutoff = olderThanMs === undefined ? null : normalisePruneAge(olderThanMs)
      const limit = maxDelete === undefined ? null : normalisePruneLimit(maxDelete)
      const scope = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : null
      const protectedIds = new Set(protectedRunIds ?? [])

      const rows = scope === null
        ? statements.listRunsForPruning.all()
        : statements.listRunsForPruningBySession.all(scope)

      const matched = []
      const skipped = []
      for (const row of rows) {
        const run = mapRun(row)
        if (run === undefined) continue
        // A live run is never a candidate, whatever the caller asked for.
        if (!PRUNABLE_STATUS.has(run.status)) {
          skipped.push(run)
          continue
        }
        if (protectedIds.has(run.id)) {
          skipped.push(run)
          continue
        }
        if (wanted !== null && !wanted.has(run.status)) continue
        if (cutoff !== null && !(run.timeUpdated <= cutoff)) continue
        matched.push(run)
      }

      // Oldest first, so a cap keeps the runs that have been around longest.
      matched.sort((a, b) => (a.timeUpdated - b.timeUpdated) || a.id.localeCompare(b.id))

      const selected = limit === null ? matched : matched.slice(0, limit)
      const runs = []
      let deletedCount = 0
      let freedBytes = 0

      for (const run of selected) {
        const summary = {
          runId: run.id,
          status: run.status,
          sessionId: run.parentSessionId ?? null,
          updatedAt: run.timeUpdated,
          createdAt: run.timeCreated,
          spentTokens: run.spentTokens ?? 0,
          artifactBytes: 0,
        }
        if (artifactStore !== undefined && artifactStore !== null && typeof artifactStore.measure === 'function') {
          try {
            summary.artifactBytes = Number(artifactStore.measure(run.id)) || 0
          } catch {
            summary.artifactBytes = 0
          }
        }
        if (dryRun) {
          runs.push(summary)
          continue
        }
        // Disk first: if the snapshots cannot go, the journal row must stay,
        // so the run is still visible and the cleanup can be retried.
        let removedBytes = null
        if (artifactStore !== undefined && artifactStore !== null && typeof artifactStore.remove === 'function') {
          try {
            const removed = artifactStore.remove(run.id)
            if (removed?.removed === true) removedBytes = Number(removed.bytes) || 0
          } catch {
            runs.push({ ...summary, deleted: false, error: 'artifact cleanup failed; the journal row was kept' })
            continue
          }
        }
          // Delete only while the row is STILL terminal. A resume can reopen it
        // during artifact cleanup, and deleting it then would destroy live work.
        const deleted = Number(statements.deleteRunIfSettled.run(run.id)?.changes ?? 0) > 0
        if (!deleted) {
          runs.push({ ...summary, deleted: false, error: 'the run became live again; its journal row was kept' })
          continue
        } else {
          deletedCount += 1
          // The store reports what it actually removed; the measured size is
          // only a fallback for a journal without an artifact store.
          freedBytes += removedBytes ?? summary.artifactBytes
        }
        runs.push({ ...summary, deleted })
      }

      return {
        dryRun,
        matchedCount: matched.length,
        deletedCount,
        skippedActiveCount: skipped.length,
        runs,
        skippedRuns: skipped.map((run) => ({
          runId: run.id,
          status: run.status,
          sessionId: run.parentSessionId ?? null,
          updatedAt: run.timeUpdated,
        })),
        freedBytes,
      }
    },

    /**
     * Close out runs a previous host process left behind.
     *
     * SQLite survives a crash; the controllers driving those runs do not. A run
     * stuck in `pending`/`running` would spin in the panel forever and could
     * never be resumed, so on startup every such run (and its running nodes) is
     * settled as `failed` with `code: 'host_restart'`. A `run-settled` event is
     * appended for the same reason a normal failure records one.
     */
    reconcileInterruptedRuns({ code = 'host_restart', reason = 'the host stopped before this run finished; it can be resumed' } = {}) {
      if (closed) return { runs: 0, nodes: 0 }
      const live = statements.listLiveRuns.all()
      const leases = new Map(statements.listRunLeases.all().map((lease) => [lease.run_id, lease.owner_token]))
      let nodes = 0
      for (const row of live) {
        const ownerToken = leases.get(row.id)
        if (ownerToken !== undefined) {
          const pid = Number.parseInt(String(ownerToken).split(':')[0], 10)
          // A run owned by another LIVE host process keeps running; only this
          // process's own lost runs, dead owners, or unowned rows are settled.
          if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && leaseOwnerAlive(ownerToken)) continue
        }
        const at = now()
        const failure = json({ code, message: reason })
        const changed = statements.failRunningNodes.run(failure, at, row.id)
        nodes += Number(changed?.changes ?? 0)
        statements.setRunStatus.run('failed', null, failure, 0, at, row.id)
        this.appendEvent(row.id, 'run-settled', { status: 'failed', error: reason, code, reconciled: true })
      }
      return { runs: live.length, nodes }
    },

    putActor({ runId, siteId, ordinal, name, persona, resolvedModel, sessionId, tokens = 0 }) {
      const at = now()
      statements.upsertActor.run(
        runId, siteId, ordinal, name ?? null, json(persona), resolvedModel ?? null,
        sessionId ?? null, Number.isFinite(tokens) ? tokens : 0, at, at,
      )
      return this.listActors(runId).find((actor) => actor.siteId === siteId && actor.ordinal === ordinal)
    },

    listActors(runId) {
      return statements.listActors.all(runId).map(mapActor)
    },

    /** Every pending/running run row, oldest first. */
    listLiveRuns() {
      return statements.listLiveRuns.all().map(mapRun)
    },

    /** The actor row that owns one subagent session, newest first. */
    findActorBySessionId(sessionId) {
      const row = statements.findActorBySession.get(sessionId)
      return row === undefined ? undefined : { ...mapActor(row), runId: row.run_id }
    },

    /** The actor row for one run and session, or undefined when it is foreign. */
    findActor(runId, sessionId) {
      const row = statements.findActorByRunId.get(runId, sessionId)
      return row === undefined ? undefined : { ...mapActor(row), runId: row.run_id }
    },

    /** The run that recorded one actor session, when it still exists. */
    findActorRun(sessionId) {
      const row = statements.findActorRunBySession.get(sessionId)
      return row === undefined ? undefined : mapRun(row)
    },

    /** Atomically claim a session for one actor, or report the current holder. */
    claimActorSession({ sessionId, runId = null, siteId = null, ordinal = null, token }) {
      statements.insertSessionLease.run(sessionId, token, runId, siteId, ordinal, now())
      const row = statements.selectSessionLease.get(sessionId)
      return row === undefined ? undefined : mapLease(row)
    },

    /** Release a claim, but only when the token still holds it. */
    releaseActorSession(token) {
      return Number(statements.deleteSessionLease.run(token)?.changes ?? 0) > 0
    },

    /** The current claim on one session, or undefined when it is free. */
    getActorSessionLease(sessionId) {
      const row = statements.selectSessionLease.get(sessionId)
      return row === undefined ? undefined : mapLease(row)
    },

    listActorSessionLeases() {
      return statements.listSessionLeases.all().map(mapLease)
    },

    /** Atomically mark a run as owned by this host process. */
    claimRun(runId, token) {
      statements.insertRunLease.run(runId, token, now())
      return statements.selectRunLease.get(runId) !== undefined
    },

    /** Release a run claim when this process still holds it. */
    releaseRun(runId, token) {
      const row = statements.selectRunLease.get(runId)
      if (row === undefined || row.owner_token !== token) return false
      return Number(statements.deleteRunLease.run(token)?.changes ?? 0) > 0
    },

    /**
     * Take the run lease, replacing a lease left by a settled attempt. A live
     * non-terminal run held by another token is never stolen.
     */
    takeRunLease(runId, token) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const row = statements.selectRunLease.get(runId)
        if (row !== undefined && row.owner_token === token) {
          db.exec('COMMIT')
          return true
        }
        if (row !== undefined) {
          const run = statements.selectRun.get(runId)
          const settled = run !== undefined && PRUNABLE_STATUS.has(run.status)
          // A lease whose owning process is gone is stale even if its row was
          // left saying `running` (a crashed host). A live owner is never
          // pre-empted, whatever the row says.
          if (!settled && leaseOwnerAlive(row.owner_token)) {
            db.exec('ROLLBACK')
            return false
          }
          db.prepare('DELETE FROM dwf_run_lease WHERE run_id = ?').run(runId)
        }
        statements.insertRunLease.run(runId, token, now())
        db.exec('COMMIT')
        return true
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* rollback is best effort */ }
        throw error
      }
    },

    getRunLease(runId) {
      const row = statements.selectRunLease.get(runId)
      return row === undefined ? undefined : { runId: row.run_id, token: row.owner_token, claimedAt: row.time_claimed }
    },

    listRunLeases() {
      return statements.listRunLeases.all().map((row) => ({
        runId: row.run_id,
        token: row.owner_token,
        claimedAt: row.time_claimed,
      }))
    },

    /** Release every session claim a run's actors still hold. */
    releaseActorSessionLeasesForRun(runId) {
      return Number(db.prepare('DELETE FROM dwf_actor_lease WHERE run_id = ?').run(runId)?.changes ?? 0)
    },

    /**
     * Release claims whose run is already terminal or no longer exists. A
     * crashed host or a delete interrupted between its two statements leaves
     * these behind; a live resume marks its run `running` before claiming.
     */
    releaseSettledActorSessionLeases() {
      return Number(db.prepare(`DELETE FROM dwf_actor_lease
        WHERE run_id IS NULL
          OR NOT EXISTS (SELECT 1 FROM dwf_run r WHERE r.id = dwf_actor_lease.run_id)
          OR run_id IN (SELECT id FROM dwf_run WHERE status IN ('completed','failed','cancelled'))`)
        .run()?.changes ?? 0)
    },

    /** Release run-ownership rows whose run is terminal or no longer exists. */
    releaseSettledRunLeases() {
      return Number(db.prepare(`DELETE FROM dwf_run_lease
        WHERE NOT EXISTS (SELECT 1 FROM dwf_run r WHERE r.id = dwf_run_lease.run_id)
          OR run_id IN (SELECT id FROM dwf_run WHERE status IN ('completed','failed','cancelled'))`)
        .run()?.changes ?? 0)
    },

    /** Delete one run only while it is still terminal (atomic). */
    deleteRunIfSettled(id) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const deleted = Number(statements.deleteRunIfSettled.run(id)?.changes ?? 0) > 0
        if (deleted) {
          db.prepare('DELETE FROM dwf_actor_lease WHERE run_id = ?').run(id)
          db.prepare('DELETE FROM dwf_run_lease WHERE run_id = ?').run(id)
        }
        db.exec('COMMIT')
        return deleted
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* rollback is best effort */ }
        throw error
      }
    },

    putNode({ runId, siteId, ordinal, kind, actorSiteId, actorOrdinal, actorSeq, inputHash, input, status, result, error, stats, messageBoundary, artifactId }) {
      const at = now()
      statements.upsertNode.run(
        runId, siteId, ordinal, kind, actorSiteId ?? null, actorOrdinal ?? null, actorSeq ?? null,
        inputHash, input ?? null, status, json(result), json(error), json(stats),
        messageBoundary ?? null, artifactId ?? null, at, at,
      )
      const row = statements.findNode.get(runId, siteId, ordinal)
      return row === undefined ? undefined : mapNode(row)
    },

    listNodes(runId) {
      return statements.listNodes.all(runId).map(mapNode)
    },

    findNode(runId, siteId, ordinal) {
      const row = statements.findNode.get(runId, siteId, ordinal)
      return row === undefined ? undefined : mapNode(row)
    },

    putArtifact({ runId, artifactId, kind, title, description, contentType, sourcePath, spec, version = 1, primary = false, itemCount, body, contentHash }) {
      const at = now()
      // Every publish keeps its own version, so republishing an id cannot erase
      // what an earlier version said.
      statements.insertArtifactVersion.run(
        runId, artifactId, version, kind, title ?? null, description ?? null,
        contentType ?? null, sourcePath ?? null, json(spec), itemCount ?? null,
        body ?? null, contentHash ?? null, at,
      )
      statements.upsertArtifact.run(
        runId, artifactId, kind, title ?? null, description ?? null, contentType ?? null,
        sourcePath ?? null, json(spec), version, primary ? 1 : 0,
        itemCount ?? null, body ?? null, at, at,
      )
      return this.listArtifacts(runId).find((artifact) => artifact.artifactId === artifactId)
    },

    listArtifacts(runId) {
      return statements.listArtifacts.all(runId).map(mapArtifact)
    },

    /** Every published version of one artifact, oldest first. */
    listArtifactVersions(runId, artifactId) {
      return statements.listArtifactVersions.all(runId, artifactId).map((row) => ({
        artifactId: row.artifact_id,
        version: row.version,
        kind: row.kind,
        title: row.title,
        description: row.description,
        contentType: row.content_type,
        sourcePath: row.source_path,
        spec: parse(row.spec_json),
        itemCount: row.item_count,
        body: row.body,
        contentHash: row.content_hash ?? null,
      }))
    },

    /** Events of one type, so durable state can be rebuilt after a restart. */
    listEventsOfType(runId, type, { limit = 500 } = {}) {
      return this.listEvents(runId, { limit }).filter((event) => event.type === type)
    },

    /** Append one event; the sequence is per run and starts at 0. */
    appendEvent(runId, type, payload) {
      const { next } = statements.nextSequence.get(runId)
      const sequence = Number(next ?? 0)
      statements.insertEvent.run(runId, sequence, type, JSON.stringify(payload ?? null), now())
      return sequence
    },

    listEvents(runId, { afterSequence = 0, limit = 500 } = {}) {
      const bounded = Math.max(1, Math.min(500, Math.floor(limit)))
      return statements.listEvents.all(runId, afterSequence, bounded).map((row) => ({
        sequence: row.sequence,
        type: row.type,
        payload: parse(row.payload_json),
        time: row.time_created,
      }))
    },

    /** Whether automatic workflow execution was approved for a session. */
    isSessionAutoApproved(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') return false
      const row = statements.selectSessionPolicy.get(sessionId.trim())
      return Number(row?.auto_approve ?? 0) === 1
    },

    /** Record or revoke session-wide automatic workflow execution approval. */
    setSessionAutoApprove(sessionId, enabled) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') return false
      const normalized = sessionId.trim()
      const approved = enabled ? 1 : 0
      statements.upsertSessionPolicy.run(normalized, approved, now())
      return approved === 1
    },

    close() {
      if (closed) return
      closed = true
      try {
        db.close()
      } catch {
        // an already-closed handle is not an error during unload
      }
    },
  }

  // Methods that readers expect as a list. After `close()` they answer with an
  // empty result instead of touching a finalized statement, which is what a
  // late async callback would otherwise do.
  const LIST_METHODS = new Set([
    'listRuns', 'listActors', 'listNodes', 'listArtifacts', 'listArtifactVersions',
    'listEvents', 'listEventsOfType', 'listLiveRuns',
  ])

  return new Proxy(api, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (typeof value !== 'function') return value
      if (property === 'close') return value
      return (...args) => {
        if (closed) {
          if (property === 'reconcileInterruptedRuns') return { runs: 0, nodes: 0 }
          if (property === 'isSessionAutoApproved') return false
          if (property === 'pruneRuns') {
            return { dryRun: true, matchedCount: 0, deletedCount: 0, skippedActiveCount: 0, runs: [] }
          }
          return LIST_METHODS.has(property) ? [] : undefined
        }
        return value.apply(target, args)
      }
    },
  })
}

/**
 * @typedef {ReturnType<typeof openJournal>} Journal
 */
