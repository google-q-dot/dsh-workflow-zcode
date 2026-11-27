/**
 * On-disk layout of a workflow run: where its artifact snapshots live, and
 * how a path is proved to be inside the artifact root before it is deleted.
 *
 * Why this lives in its own module: pruning deletes bytes, and a deletion bug
 * here is unrecoverable. The publisher writes artifacts and the pruner removes
 * them, so both must agree on the exact directory a run owns — a publisher
 * that writes `a/b` and a pruner that deletes `a` will eventually delete the
 * wrong thing. Hence one module, one sanitiser, one containment check, and
 * `artifacts.mjs` imports its sanitiser from here rather than keeping a copy.
 *
 * The safety rule, stated once:
 *
 * > Nothing is ever removed unless its **real** path (symlinks resolved) is
 * > strictly inside the artifact root's **real** path.
 *
 * A run id that sanitises to `..`, a run directory that is a symlink pointing
 * out of the root, and a root that does not exist all fail that test and are
 * therefore never deleted.
 *
 * @module dsh-workflow-zcode/engine/storage
 */

import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Default workflow data root: `~/.dsh/zcode-workflow`. */
export const DEFAULT_STORAGE_ROOT = join(homedir(), '.dsh', 'zcode-workflow')

/** Default artifact root: `<storage root>/artifacts`. */
export const DEFAULT_ARTIFACT_ROOT = join(DEFAULT_STORAGE_ROOT, 'artifacts')

/**
 * Path-safe segment for a file or directory name.
 *
 * Deliberately keeps `.` and `-` (run ids look like `dwfrun-<uuid>`) and
 * replaces everything else with `_`. This is NOT a containment check: `..`
 * survives it, which is exactly why the containment check below is separate
 * and mandatory.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function sanitiseSegment(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]/gu, '_')
}

/**
 * Is `target` inside `root` at the path level? Equality counts as inside.
 *
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
export function isInsideRoot(root, target) {
  const rel = relative(resolve(root), resolve(target))
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${sep}`)
}

/**
 * Resolve a path to its real location, following the symlinks of every
 * existing ancestor. A path that does not exist yet resolves through its
 * deepest existing ancestor, so a symlinked parent cannot smuggle a target
 * out of the root.
 *
 * @param {string} path
 * @returns {string}
 */
export function realpathDeepest(path) {
  const absolute = resolve(path)
  const missing = []
  let current = absolute
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    missing.push(basename(current))
    current = parent
  }
  let real
  try {
    real = realpathSync(current)
  } catch {
    real = current
  }
  for (const segment of missing.reverse()) real = join(real, segment)
  return real
}

/**
 * Is `target` inside `root` once symlinks are resolved? Equality counts as
 * inside.
 *
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
export function isWithin(root, target) {
  const realRoot = realpathDeepest(root)
  const realTarget = realpathDeepest(target)
  return realRoot === realTarget || isInsideRoot(realRoot, realTarget)
}

/**
 * Is `target` **strictly** inside `root` once symlinks are resolved?
 *
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
export function isContained(root, target) {
  if (!isWithin(root, target)) return false
  return realpathDeepest(root) !== realpathDeepest(target)
}

/**
 * Total size of the regular files under a path (symlinks are not followed).
 *
 * @param {string} path
 * @returns {number} bytes, 0 when the path does not exist.
 */
export function measurePathBytes(path) {
  if (!existsSync(path)) return 0
  let total = 0
  const stack = [path]
  const seen = new Set()
  while (stack.length > 0) {
    const current = stack.pop()
    if (seen.has(current)) continue
    seen.add(current)
    let stats
    try {
      stats = lstatSync(current)
    } catch {
      continue
    }
    if (stats.isDirectory()) {
      let entries = []
      try {
        entries = readdirSync(current)
      } catch {
        entries = []
      }
      for (const entry of entries) stack.push(join(current, entry))
    } else {
      total += stats.size
    }
  }
  return total
}

/**
 * The directory one run owns inside the artifact root.
 *
 * @param {object} input
 * @param {string} input.artifactRoot
 * @param {string} input.runId
 * @returns {{ segment: string, target: string }}
 * @throws {Error} when the run id does not name a directory inside the root.
 */
export function resolveRunArtifactDirectory({ artifactRoot, runId }) {
  const segment = sanitiseSegment(runId)
  if (segment === '' || segment === '.' || segment === '..') {
    throw new Error(`run id ${JSON.stringify(String(runId))} does not name an artifact directory inside the artifact root`)
  }
  const target = join(artifactRoot, segment)
  if (!isContained(artifactRoot, target)) {
    throw new Error(`the artifact directory ${target} is outside the artifact root ${artifactRoot}`)
  }
  return { segment, target }
}

/**
 * The artifact store of one journal: where runs keep their snapshots, and how
 * to measure and remove exactly one run's snapshots.
 *
 * The artifact root is the **deletion boundary**: nothing outside it is ever
 * removed. It defaults to `<storage root>/artifacts`, where the storage root
 * is the directory holding the journal file.
 *
 * @param {object} [input]
 * @param {string} [input.journalFile] the journal's database path.
 * @param {string} [input.artifactRoot] an explicit artifact root.
 * @returns {{ storageRoot: string, artifactRoot: string, measure: Function, remove: Function }}
 */
export function createArtifactStore({ journalFile, artifactRoot } = {}) {
  const file = typeof journalFile === 'string' && journalFile.trim() !== '' && journalFile.trim() !== ':memory:'
    ? resolve(journalFile)
    : ''
  const storageRoot = file === '' ? DEFAULT_STORAGE_ROOT : dirname(file)
  const root = typeof artifactRoot === 'string' && artifactRoot.trim() !== ''
    ? resolve(artifactRoot)
    : join(storageRoot, 'artifacts')

  /**
   * Bytes one run occupies on disk. 0 when the run owns no directory.
   *
   * @param {string} runId
   * @returns {number}
   */
  const measure = (runId) => {
    try {
      const { target } = resolveRunArtifactDirectory({ artifactRoot: root, runId })
      return measurePathBytes(target)
    } catch {
      // An id that cannot be mapped to a safe directory owns nothing we could
      // measure; report zero rather than aborting the whole prune.
      return 0
    }
  }

  /**
   * Remove one run's snapshots.
   *
   * @param {string} runId
   * @returns {{ removed: boolean, bytes: number }}
   * @throws {Error} when the target cannot be proved to be inside the root.
   */
  const remove = (runId) => {
    const { target } = resolveRunArtifactDirectory({ artifactRoot: root, runId })
    if (!existsSync(target)) return { removed: false, bytes: 0 }
    const bytes = measurePathBytes(target)
    rmSync(target, { recursive: true, force: true })
    return { removed: true, bytes }
  }

  return { storageRoot, artifactRoot: root, measure, remove }
}
