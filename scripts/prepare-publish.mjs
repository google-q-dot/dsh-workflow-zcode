#!/usr/bin/env node
/**
 * Build a publish-ready copy of the plugin for npm and the public GitHub repo.
 *
 * The working checkout must stay installable as the desktop profile's linked
 * `@local/dsh-workflow-zcode` row, so this script NEVER edits the checkout.
 * It copies the publishable files into `dist/publish/<name>` (or --out) and
 * rewrites all three places that carry the package identity: package.json,
 * the Cordis patch, and the Client ModuleLoader registration. The published
 * files are checked before the stage is reported ready.
 *
 * Usage:
 *   node scripts/prepare-publish.mjs --name dsh-workflow-zcode \
 *     --repository https://github.com/google-q-dot/dsh-workflow-zcode [--pack]
 */

import { cpSync, existsSync, globSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const args = {}
for (let index = 0; index < process.argv.length - 2; index += 1) {
  const arg = process.argv[index + 2]
  if (!arg.startsWith('--')) continue
  const key = arg.slice(2)
  const next = process.argv[index + 3]
  if (next === undefined || next.startsWith('--')) args[key] = true
  else {
    args[key] = next
    index += 1
  }
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const localName = pkg.name
const name = typeof args.name === 'string' ? args.name : 'dsh-workflow-zcode'
const repository = typeof args.repository === 'string'
  ? args.repository.replace(/\/$/, '')
  : 'https://github.com/google-q-dot/dsh-workflow-zcode'
const author = typeof args.author === 'string' ? args.author : 'qiaozhao'

if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`invalid npm name: ${name}`)
if (name.startsWith('@local/')) throw new Error('the publish name must be a public name, not the local link name')
if (typeof localName !== 'string' || localName.length === 0) throw new Error('package.json must have a non-empty local name')
if (!/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(repository)) throw new Error(`repository must be https://github.com/<owner>/<repo>: ${repository}`)

// Fail before modifying the staging directory when either source identity is
// absent or ambiguous. These literal registrations are the supported format.
const sourcePatch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const sourceClient = readFileSync(join(root, 'client.js'), 'utf8')
const patchIdentity = `name: '${localName}'`
const clientIdentity = `id: '${localName}'`
const hasExactlyOne = (text, expected) => text.split(expected).length === 2
if (!hasExactlyOne(sourcePatch, patchIdentity)) throw new Error(`cordis.patch.yml must contain exactly one ${patchIdentity}`)
if (!hasExactlyOne(sourceClient, clientIdentity)) throw new Error(`client.js loader must contain exactly one ${clientIdentity}`)

const out = resolve(root, typeof args.out === 'string' ? args.out : join('dist', 'publish', name))
const rootReal = realpathSync(root)
const sourceEntries = ['index.mjs', 'client.js', 'src', 'facade.d.ts', 'cordis.patch.yml', 'locale', 'icon.svg', 'README.md', 'LICENSE', '.gitignore', 'test', 'scripts', 'package.json']

function insideOrEqual(parent, target) {
  const child = relative(parent, target)
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

// Resolve existing symlinks, including a symlink in a not-yet-existing path.
// Never let a bad --out clear the checkout, one of its sources, or their parent.
function resolvedDestination(path) {
  let ancestor = path
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor)
    if (parent === ancestor) throw new Error(`cannot resolve output directory: ${path}`)
    ancestor = parent
  }
  return resolve(realpathSync(ancestor), relative(ancestor, path))
}

const outReal = resolvedDestination(out)
const sourcePaths = sourceEntries.map((entry) => resolvedDestination(join(root, entry)))
if (insideOrEqual(outReal, rootReal) || sourcePaths.some((path) => insideOrEqual(path, outReal) || insideOrEqual(outReal, path))) {
  throw new Error(`refusing to stage into or delete the checkout or a source path: ${out}`)
}
if (insideOrEqual(join(rootReal, '.git'), outReal)) throw new Error(`refusing to stage inside checkout .git: ${out}`)

// Never treat another repository's .git directory (or its descendants) as a
// disposable output. A .git directly IN the output is preserved below.
for (let ancestor = outReal; ; ancestor = dirname(ancestor)) {
  const git = join(ancestor, '.git')
  let hasGit = false
  try { lstatSync(git); hasGit = true } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (hasGit && insideOrEqual(git, outReal)) throw new Error(`refusing to stage inside a repository's .git: ${out}`)
  if (dirname(ancestor) === ancestor) break
}

// Preserve both normal repositories (.git directory) and worktrees (.git file).
// Never recursively scan, follow, or remove the existing .git entry.
let outStat
try {
  outStat = lstatSync(out)
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
if (outStat !== undefined) {
  if (!outStat.isDirectory()) throw new Error(`output must be a directory, not a file or symlink: ${out}`)
  for (const entry of readdirSync(out)) {
    if (entry === '.git') continue
    const target = join(out, entry)
    if (dirname(target) !== out || target === out) throw new Error(`unsafe output cleanup target: ${target}`)
    rmSync(target, { recursive: true, force: true })
  }
} else {
  mkdirSync(out, { recursive: true })
}

function copy(relative) {
  const source = join(root, relative)
  if (!existsSync(source)) throw new Error(`missing publish file: ${relative}`)
  cpSync(source, join(out, relative), { recursive: true })
}

// Everything the public repo needs. The npm tarball is narrowed by `files`.
for (const entry of ['index.mjs', 'client.js', 'src', 'facade.d.ts', 'cordis.patch.yml', 'locale', 'icon.svg', 'README.md', 'LICENSE', '.gitignore', 'test', 'scripts']) {
  copy(entry)
}

const published = {
  ...pkg,
  name,
  version: pkg.version,
  description: pkg.description,
  license: 'MIT',
  author,
  keywords: ['deepseek-harness', 'dsh', 'dsh-plugin', 'cordis', 'workflow', 'zcode'],
  repository: { type: 'git', url: `git+${repository}.git` },
  homepage: `${repository}#readme`,
  bugs: { url: `${repository}/issues` },
  engines: { node: '>=22', dsh: '>=0.2.1-rc.2 <0.3.0' },
  exports: {
    '.': './index.mjs',
    './client': './client.js',
    './locale/*.json': './locale/*.json',
    './icon': './icon.svg',
    './cordis.patch.yml': './cordis.patch.yml',
    './package.json': './package.json',
  },
  files: [
    'index.mjs',
    'client.js',
    'src/*.mjs',
    'src/engine/*.mjs',
    'facade.d.ts',
    'cordis.patch.yml',
    'locale/*.json',
    'icon.svg',
    'README.md',
    'LICENSE',
  ],
  publishConfig: { access: 'public' },
}
delete published.private
writeFileSync(join(out, 'package.json'), `${JSON.stringify(published, null, 2)}\n`)

const patchPath = join(out, 'cordis.patch.yml')
writeFileSync(patchPath, sourcePatch.replace(patchIdentity, `name: '${name}'`))
const clientPath = join(out, 'client.js')
writeFileSync(clientPath, sourceClient.replace(clientIdentity, `id: '${name}'`))

// Exercise the staged Client entry point without invoking its lazy factory.
// A matching string in a comment or dead branch cannot satisfy this gate.
const stagedClient = readFileSync(clientPath, 'utf8')
const registrations = []
try {
  runInNewContext(stagedClient, {
    window: { __ModuleLoader__: { load: (registration) => registrations.push(registration) } },
  }, { filename: clientPath, timeout: 5_000 })
} catch (error) {
  throw new Error(`client.js ModuleLoader registration could not be verified: ${error.message}`)
}
if (registrations.length !== 1 || registrations[0]?.id !== name || typeof registrations[0]?.factory !== 'function') {
  throw new Error(`client.js ModuleLoader must register exactly one factory with identity ${name}`)
}
if (!hasExactlyOne(readFileSync(patchPath, 'utf8'), `name: '${name}'`)) {
  throw new Error(`cordis.patch.yml must name exactly ${name}`)
}

// Check every actual runtime file selected by npm's files patterns. Include the
// npm-required manifest separately. Globs are expanded from the published
// manifest so adding a new pattern cannot silently bypass the identity gate.
const stagedManifest = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8'))
if (stagedManifest.name !== name || Object.hasOwn(stagedManifest, 'private')) {
  throw new Error(`package.json identity must be public and named ${name}`)
}
const runtimeFiles = new Set(['package.json'])
for (const pattern of stagedManifest.files) {
  if (typeof pattern !== 'string' || pattern.length === 0 || isAbsolute(pattern) || pattern.split('/').some((part) => part === '..')) {
    throw new Error(`invalid package files pattern: ${pattern}`)
  }
  for (const match of globSync(pattern, { cwd: out })) {
    const selected = join(out, match)
    if (!insideOrEqual(out, selected)) throw new Error(`package file escapes staging: ${match}`)
    const visit = (path) => {
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) throw new Error(`package identity scan refuses symlink: ${relative(out, path)}`)
      if (stat.isDirectory()) {
        for (const entry of readdirSync(path)) visit(join(path, entry))
      } else if (stat.isFile()) {
        runtimeFiles.add(relative(out, path))
      }
    }
    visit(selected)
  }
}
for (const file of runtimeFiles) {
  const bytes = readFileSync(join(out, file))
  if (bytes.includes(Buffer.from(localName))) throw new Error(`local package identity ${localName} remains in ${file}`)
}

const readmePath = join(out, 'README.md')
const readme = readFileSync(readmePath, 'utf8')
if (!readme.includes(name)) throw new Error(`README.md does not mention the published name ${name}`)
writeFileSync(readmePath, readme)

// A one-file market entry, ready to upload by hand if needed (dist/ is ignored).
const market = [
  `url: ${repository}`,
  `name: ${repository.split('/').slice(-2).join('/')}`,
  'category: workflow',
  'description:',
  "  en: 'A DeepSeek Harness plugin that runs ZCode .dwf.ts dynamic workflows: TypeScript orchestration, persistent named subagents, sandboxed workspace helpers, a resumable SQLite run journal, and a ZCode-style sidebar panel for live traces, subagent rosters, artifacts, configuration and resume.'",
  "  zh: '在 DeepSeek Harness 中运行 ZCode .dwf.ts 动态工作流：TypeScript 编排、可持续对话的具名子代理、沙箱工作区能力、可续跑的 SQLite 运行日志，以及 ZCode 风格的右侧栏面板（实时轨迹、子代理花名册、产物、配置与续跑）。'",
  '',
].join('\n')
// An explicit --out is self-contained: never create or overwrite checkout
// dist as a side effect of a temporary staging run. Preserve the historical
// market-entry location for the default publishing path.
const marketPath = typeof args.out === 'string'
  ? join(out, 'dsh-market-entry.yml')
  : join(root, 'dist', 'dsh-market-entry.yml')

// Privacy / cleanliness gate over the staged text files.
const banned = [/\/Users\/[A-Za-z0-9._-]+/u, /_authToken/iu, /NPM_TOKEN/u, /BEGIN [A-Z ]*PRIVATE KEY/u]
const offenders = []
const walk = (dir) => {
  for (const entry of readdirSync(dir)) {
    // An existing .git is user-owned (including a worktree's .git file).
    if (entry === '.git') continue
    const full = join(dir, entry)
    const stat = lstatSync(full)
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      // The staging script itself contains the scan patterns; never scan it.
      if (entry === 'scripts' || entry === 'node_modules') continue
      walk(full)
      continue
    }
    if (!/\.(?:mjs|js|json|yml|yaml|md|ts|svg|txt)$/u.test(entry)) continue
    const text = readFileSync(full, 'utf8')
    for (const pattern of banned) {
      if (pattern.test(text)) offenders.push(`${full} matches ${pattern}`)
    }
  }
}
walk(out)
if (offenders.length > 0) throw new Error(`privacy scan failed:\n${offenders.join('\n')}`)
writeFileSync(marketPath, market)

console.log(`publish stage: ${out}`)
console.log(`  name: ${name}`)
console.log(`  repository: ${repository}`)
console.log(`  files: ${readdirSync(out).sort().join(', ')}`)

if (args.pack === true) {
  const listing = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: out, encoding: 'utf8' })
  const [summary] = JSON.parse(listing)
  console.log(`  tarball: ${summary.filename}`)
  console.log(`  package size: ${summary.size} bytes, unpacked: ${summary.unpackedSize} bytes, ${summary.entryCount} files`)
  for (const file of summary.files) console.log(`    ${file.path}`)
}
