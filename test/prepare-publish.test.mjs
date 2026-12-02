/**
 * Publication staging contracts, exercised against a temporary checkout copy.
 * No command runs the script from the real checkout and npm never publishes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourceScript = readFileSync(join(sourceRoot, 'scripts/prepare-publish.mjs'))
const publicName = 'dsh-workflow-zcode'
const packageFiles = ['package.json', 'index.mjs', 'client.js', 'src', 'facade.d.ts', 'cordis.patch.yml', 'locale', 'icon.svg', 'README.md', 'LICENSE', '.gitignore']
const tempParent = realpathSync(tmpdir())

function createFixture(t, { createDist = true, includeTests = false } = {}) {
  const temp = mkdtempSync(join(tempParent, 'dsh-publish-test-'))
  // Only remove the exact, real directory just returned by mkdtemp. Never
  // remove a checkout, a computed output argument, or a symlink destination.
  t.after(() => {
    assert.equal(dirname(temp), tempParent)
    assert.ok(basename(temp).startsWith('dsh-publish-test-'))
    assert.equal(lstatSync(temp).isDirectory(), true)
    assert.equal(realpathSync(temp), temp)
    rmSync(temp, { recursive: true, force: false })
  })
  const root = join(temp, 'checkout')
  const out = join(temp, 'stage')
  mkdirSync(root)
  for (const entry of packageFiles) cpSync(join(sourceRoot, entry), join(root, entry), { recursive: true })
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/prepare-publish.mjs'), sourceScript)
  // Most cases need no test sources. One faithful staging case copies the
  // entire suite so the actual privacy scan is exercised against it too.
  if (includeTests) cpSync(join(sourceRoot, 'test'), join(root, 'test'), { recursive: true })
  else mkdirSync(join(root, 'test'))
  if (createDist) {
    mkdirSync(join(root, 'dist'))
    writeFileSync(join(root, 'dist/untouched.txt'), 'checkout dist sentinel\n')
  }
  return { temp, root, out }
}

function stage(fixture, { name = publicName, out = fixture.out } = {}) {
  return spawnSync(process.execPath, [
    join(fixture.root, 'scripts/prepare-publish.mjs'),
    '--name', name,
    '--repository', 'https://github.com/google-q-dot/dsh-workflow-zcode',
    '--out', out,
  ], {
    cwd: fixture.root,
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function assertStaged(result) {
  assert.equal(result.status, 0, `staging failed (signal=${result.signal}):\n${result.stdout}\n${result.stderr}`)
}

function loaderId(path) {
  const calls = []
  const window = { __ModuleLoader__: { load: (registration) => calls.push(registration) } }
  runInNewContext(readFileSync(path, 'utf8'), { window }, { filename: path, timeout: 5_000 })
  assert.equal(calls.length, 1, 'client must call ModuleLoader.load exactly once')
  assert.equal(typeof calls[0].factory, 'function', 'client must register a factory')
  return calls[0].id
}

function packedFiles(fixture) {
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const result = spawnSync(command, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: fixture.out,
    env: { ...process.env, npm_config_cache: join(fixture.temp, 'npm-cache') },
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(result.status, 0, `npm pack --dry-run failed:\n${result.stdout}\n${result.stderr}`)
  return JSON.parse(result.stdout)[0].files.map((file) => file.path)
}

function assertRejected(result, explanation, expectedDiagnostic) {
  assert.equal(result.error, undefined, `${explanation}; failed to start staging`)
  assert.equal(typeof result.status, 'number', `${explanation}; staging did not exit normally`)
  assert.notEqual(result.status, 0, `${explanation}; staging unexpectedly succeeded:\n${result.stdout}`)
  assert.equal(result.signal, null, `${explanation}; staging was killed rather than rejecting the input`)
  assert.match(result.stderr, expectedDiagnostic, `${explanation}; rejection must identify the issue:\n${result.stderr}`)
}

test('published package and Cordis identity change without altering the local checkout', (t) => {
  const fixture = createFixture(t)
  const originalPackage = readFileSync(join(fixture.root, 'package.json'), 'utf8')
  const originalPatch = readFileSync(join(fixture.root, 'cordis.patch.yml'), 'utf8')
  const originalClient = readFileSync(join(fixture.root, 'client.js'), 'utf8')
  const local = JSON.parse(originalPackage)
  assert.equal(local.name, '@local/dsh-workflow-zcode')
  assert.equal(local.private, true)
  assert.equal(loaderId(join(fixture.root, 'client.js')), local.name)
  assertStaged(stage(fixture))
  const published = JSON.parse(readFileSync(join(fixture.out, 'package.json'), 'utf8'))
  assert.equal(published.name, publicName)
  assert.equal(Object.hasOwn(published, 'private'), false)
  assert.equal(published.version, local.version)
  const patch = readFileSync(join(fixture.out, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /name:\s*['"]?dsh-workflow-zcode['"]?(?:\s|$)/)
  assert.equal(patch.includes(local.name), false)
  assert.equal(readFileSync(join(fixture.root, 'package.json'), 'utf8'), originalPackage)
  assert.equal(readFileSync(join(fixture.root, 'cordis.patch.yml'), 'utf8'), originalPatch)
  assert.equal(readFileSync(join(fixture.root, 'client.js'), 'utf8'), originalClient)
})

test('staging succeeds with the full checkout test suite copied', (t) => {
  const fixture = createFixture(t, { includeTests: true })
  assertStaged(stage(fixture))
  assert.equal(loaderId(join(fixture.out, 'client.js')), publicName)
})

test('executing the staged client registers the actual public package ID', (t) => {
  const fixture = createFixture(t)
  assertStaged(stage(fixture))
  assert.equal(loaderId(join(fixture.out, 'client.js')), publicName)
})

test('an explicit scoped public name is used consistently by package, patch, and client', (t) => {
  const fixture = createFixture(t)
  const name = '@example/zcode-public'
  const readme = join(fixture.root, 'README.md')
  writeFileSync(readme, `${readFileSync(readme, 'utf8')}\n${name}\n`)
  assertStaged(stage(fixture, { name }))
  assert.equal(JSON.parse(readFileSync(join(fixture.out, 'package.json'), 'utf8')).name, name)
  assert.ok(readFileSync(join(fixture.out, 'cordis.patch.yml'), 'utf8').includes(name))
  assert.equal(loaderId(join(fixture.out, 'client.js')), name)
})

test('npm files include runtime modules and none contain the local package ID', (t) => {
  const fixture = createFixture(t)
  assertStaged(stage(fixture))
  const localName = JSON.parse(readFileSync(join(fixture.root, 'package.json'), 'utf8')).name
  const files = packedFiles(fixture)
  for (const required of ['index.mjs', 'client.js', 'package.json', 'cordis.patch.yml', 'src/engine/child-entry.mjs']) {
    assert.ok(files.includes(required), `npm pack omitted runtime file ${required}`)
  }
  assert.ok(files.some((file) => file.startsWith('locale/') && file.endsWith('.json')), 'npm pack omitted locales')
  for (const file of files.filter((name) => /\.(?:mjs|js|json|ya?ml|ts)$/.test(name))) {
    assert.equal(readFileSync(join(fixture.out, file), 'utf8').includes(localName), false, `${file} leaks the local package identity`)
  }
})

test('the npm-included host and client entry points can actually be imported', (t) => {
  const fixture = createFixture(t)
  assertStaged(stage(fixture))
  const files = packedFiles(fixture)
  const installed = join(fixture.temp, 'installed-package')
  mkdirSync(installed)
  for (const file of files) {
    const destination = join(installed, file)
    mkdirSync(dirname(destination), { recursive: true })
    cpSync(join(fixture.out, file), destination)
  }
  // Model installation of the already-present dependency without networking or
  // modifying its files; child resolution still starts at the packed copy.
  const dependency = dirname(createRequire(import.meta.url).resolve('typescript/package.json'))
  mkdirSync(join(installed, 'node_modules'))
  symlinkSync(dependency, join(installed, 'node_modules/typescript'), process.platform === 'win32' ? 'junction' : 'dir')
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { name, apply } from './index.mjs';
    if (name !== 'dsh-workflow-zcode' || typeof apply !== 'function') process.exit(2);
    const registrations = [];
    globalThis.window = { __ModuleLoader__: { load: (entry) => registrations.push(entry) } };
    await import('./client.js');
    if (registrations.length !== 1 || registrations[0].id !== 'dsh-workflow-zcode') process.exit(3);
  `], { cwd: installed, encoding: 'utf8', timeout: 30_000 })
  assert.equal(result.status, 0, `packed runtime import failed:\n${result.stdout}\n${result.stderr}`)
})

test('a commented-out loader registration cannot satisfy the identity gate', (t) => {
  const fixture = createFixture(t)
  const client = join(fixture.root, 'client.js')
  const original = readFileSync(client, 'utf8')
  assert.ok(original.startsWith('window.__ModuleLoader__.load({'))
  const localName = JSON.parse(readFileSync(join(fixture.root, 'package.json'), 'utf8')).name
  writeFileSync(client, `// window.__ModuleLoader__.load({ id: '${localName}', factory() {} })\n`)
  assertRejected(stage(fixture), 'a client that never registers must fail closed', /client|loader/i)
})

for (const kind of ['directory', 'file']) {
  test(`an existing output .git ${kind} is preserved while stale non-git files are removed`, (t) => {
    const fixture = createFixture(t)
    mkdirSync(fixture.out)
    const dotgit = join(fixture.out, '.git')
    const externalPath = `/${'Users'}/example`
    if (kind === 'directory') {
      mkdirSync(dotgit)
      writeFileSync(join(dotgit, 'sentinel'), 'keep git directory\n')
      writeFileSync(join(dotgit, 'private.txt'), `${externalPath}/private/path\n`)
    } else {
      writeFileSync(dotgit, `gitdir: ${externalPath}/worktree\n`)
    }
    writeFileSync(join(fixture.out, 'obsolete.txt'), 'remove this stale file\n')
    mkdirSync(join(fixture.out, 'obsolete-dir'))
    writeFileSync(join(fixture.out, 'obsolete-dir/nested.txt'), 'remove this stale directory\n')
    assertStaged(stage(fixture))
    assert.equal(lstatSync(dotgit).isDirectory(), kind === 'directory')
    assert.equal(readFileSync(kind === 'directory' ? join(dotgit, 'sentinel') : dotgit, 'utf8'), kind === 'directory' ? 'keep git directory\n' : `gitdir: ${externalPath}/worktree\n`)
    if (kind === 'directory') assert.equal(readFileSync(join(dotgit, 'private.txt'), 'utf8'), `${externalPath}/private/path\n`)
    assert.equal(existsSync(join(fixture.out, 'obsolete.txt')), false)
    assert.equal(existsSync(join(fixture.out, 'obsolete-dir')), false)
  })
}

test('explicit --out does not create a checkout dist directory', (t) => {
  const fixture = createFixture(t, { createDist: false })
  assertStaged(stage(fixture))
  assert.equal(existsSync(join(fixture.root, 'dist')), false)
})

test('explicit --out does not touch an existing checkout dist directory', (t) => {
  const fixture = createFixture(t)
  const dist = join(fixture.root, 'dist')
  const before = readdirSync(dist).sort()
  const sentinel = readFileSync(join(dist, 'untouched.txt'), 'utf8')
  assertStaged(stage(fixture))
  assert.deepEqual(readdirSync(dist).sort(), before)
  assert.equal(readFileSync(join(dist, 'untouched.txt'), 'utf8'), sentinel)
})

for (const unsafe of ['checkout', 'source directory', 'directory above checkout', 'checkout .git']) {
  test(`dangerous --out pointing at the ${unsafe} is rejected without modifying it`, (t) => {
    const fixture = createFixture(t)
    const git = join(fixture.root, '.git')
    mkdirSync(git)
    writeFileSync(join(git, 'sentinel'), 'checkout git must survive\n')
    const sourceSentinel = join(fixture.root, 'src', 'sentinel.txt')
    writeFileSync(sourceSentinel, 'source must survive\n')
    const target = {
      checkout: fixture.root,
      'source directory': join(fixture.root, 'src'),
      'directory above checkout': fixture.temp,
      'checkout .git': git,
    }[unsafe]
    const packageBefore = readFileSync(join(fixture.root, 'package.json'), 'utf8')
    assertRejected(stage(fixture, { out: target }), `dangerous output ${unsafe}`, /refus|unsafe|checkout|source/i)
    assert.equal(readFileSync(join(git, 'sentinel'), 'utf8'), 'checkout git must survive\n')
    assert.equal(readFileSync(sourceSentinel, 'utf8'), 'source must survive\n')
    assert.equal(readFileSync(join(fixture.root, 'package.json'), 'utf8'), packageBefore)
  })
}

for (const suffix of ['.git', '.git/objects']) {
  test(`an external repository ${suffix} is never used as output`, (t) => {
    const fixture = createFixture(t)
    const repo = join(fixture.temp, 'other-repository')
    const objects = join(repo, '.git', 'objects')
    mkdirSync(objects, { recursive: true })
    writeFileSync(join(objects, 'sentinel'), 'other repo must survive\n')
    assertRejected(stage(fixture, { out: join(repo, suffix) }), 'external .git output', /refus|unsafe|checkout|source/i)
    assert.equal(readFileSync(join(objects, 'sentinel'), 'utf8'), 'other repo must survive\n')
  })
}

test('a symlinked output inside a source directory is rejected', (t) => {
  const fixture = createFixture(t)
  const alias = join(fixture.temp, 'source-alias')
  symlinkSync(join(fixture.root, 'src'), alias, process.platform === 'win32' ? 'junction' : 'dir')
  const sentinel = join(fixture.root, 'src', 'sentinel.txt')
  writeFileSync(sentinel, 'source must survive\n')
  assertRejected(stage(fixture, { out: join(alias, 'new-output') }), 'symlinked source output', /refus|unsafe|checkout|source/i)
  assert.equal(readFileSync(sentinel, 'utf8'), 'source must survive\n')
  assert.equal(existsSync(join(alias, 'new-output')), false)
})

test('missing expected local client registration is rejected', (t) => {
  const fixture = createFixture(t)
  const client = join(fixture.root, 'client.js')
  const original = readFileSync(client, 'utf8')
  const localName = JSON.parse(readFileSync(join(fixture.root, 'package.json'), 'utf8')).name
  assert.ok(original.includes(localName), 'fixture must initially contain the local client ID')
  writeFileSync(client, original.replace(localName, 'different-client-id'))
  assertRejected(stage(fixture), 'an unexpected client loader ID must fail closed', /client|loader/i)
})

test('a local package identity in a packaged engine module is rejected', (t) => {
  const fixture = createFixture(t)
  const localName = JSON.parse(readFileSync(join(fixture.root, 'package.json'), 'utf8')).name
  writeFileSync(join(fixture.root, 'src/engine/identity-fixture.mjs'), `export const leakedIdentity = ${JSON.stringify(localName)}\n`)
  const result = stage(fixture)
  assertRejected(result, 'a local identity in an npm runtime module must fail closed', /local|identity/i)
  assert.match(result.stderr, /identity-fixture\.mjs/)
  assert.match(result.stderr, /(?:src[\\/])?engine[\\/]/)
})

test('a local package identity in a packaged locale is rejected', (t) => {
  const fixture = createFixture(t)
  const localName = JSON.parse(readFileSync(join(fixture.root, 'package.json'), 'utf8')).name
  writeFileSync(join(fixture.root, 'locale/identity-fixture.json'), `${JSON.stringify({ leakedIdentity: localName })}\n`)
  const result = stage(fixture)
  assertRejected(result, 'a local identity in an npm locale must fail closed', /local|identity/i)
  assert.match(result.stderr, /identity-fixture\.json/)
  assert.match(result.stderr, /locale[\\/]/)
})
