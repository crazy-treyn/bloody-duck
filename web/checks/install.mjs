// Install web/duckdb.web directly from the master source layout into clean
// consumer projects, restore offline, and rebuild all three starters into an
// unpacked browser runtime ZIP.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const branch = 'master'
const pkgPath = 'web/duckdb.web'
const name = 'duckdb.web'
const buildDir = fileURLToPath(new URL('../../build/', import.meta.url))
const webBuild = join(buildDir, 'web')
const zipPath = join(buildDir, 'bloody-duck-0.1.0-browser.zip')
const sha = async (file) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
const checkout = fileURLToPath(new URL('../../', import.meta.url))
let base = await realpath(tmpdir())
if (!/^\/[a-zA-Z0-9._/-]+$/.test(base) || (base + '/').startsWith(checkout)) {
  if (process.platform === 'win32') throw Error('Run the browser release checks on Linux')
  base = '/tmp'
}
const work = await mkdtemp(join(base, 'blood-web-'))
const env = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  BLOOD_PKG_CACHE: join(work, 'cache'),
  BLOOD_OBJ_CACHE: join(work, 'objects'),
  BLOOD_NO_VERDICT_CACHE: '1',
}
for (const key of [
  'BLOOD_DB',
  'BLOOD_DAEMON',
  'BLOOD_CC',
  'BLOOD_PKG_ALLOW_LOCAL',
  'BLOOD_OFFLINE',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
])
  delete env[key]
const run = (cwd, cmd, ...args) =>
  execFileSync(cmd, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
const blood = (cwd, ...args) => run(cwd, 'blood', ...args)
const info = (app) => JSON.parse(blood(app, 'pkg', 'info', name, '--json'))
function testBlood(cwd) {
  const result = spawnSync('blood', ['test', '--release'], { cwd, env, encoding: 'utf8' })
  if (result.error) throw result.error
  const output = result.stdout + result.stderr
  assert.equal(result.status, 0, output)
  assert.match(output, /picked=([1-9][0-9]*) executed=\1 passed=\1 failed=0 skipped=0 refused=0/)
  console.log(output.trim())
}

try {
  // Build a clean local Git fixture containing the master web/duckdb.web package.
  const repo = join(work, 'fixture')
  await mkdir(join(repo, 'web'), { recursive: true })
  await copyFile(join(checkout, 'LICENSE'), join(repo, 'LICENSE'))
  await copyFile(join(checkout, 'workspace.blood'), join(repo, 'workspace.blood'))
  await copyFile(join(checkout, 'package.lock'), join(repo, 'package.lock'))
  await cp(join(checkout, 'web/duckdb.web'), join(repo, 'web/duckdb.web'), { recursive: true })
  const git = (...args) =>
    run(
      repo,
      'git',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args
    )
  git('init', '-q', '--template=', '--object-format=sha1', '--initial-branch=' + branch)
  git('add', '-f', '--', '.')
  git('commit', '-qm', 'Master browser package fixture')
  const commit = git('rev-parse', 'HEAD')
  const source = pathToFileURL(repo).href
  env.BLOOD_PKG_ALLOW_LOCAL = '1'

  const starters = [
    { prefix: 'sales', dir: 'web/example', api: ['total'] },
    { prefix: 'files', dir: 'web/files', api: ['upload', 'count', 'department', 'cents', 'error'] },
    {
      prefix: 'stream',
      dir: 'web/stream',
      api: ['rows', 'missing', 'batches', 'mean', 'has_time', 'latest_ms', 'done', 'error'],
    },
  ]
  let mount
  for (const { prefix } of starters) {
    const project = prefix + '_web'
    const app = join(work, project)
    blood(work, 'new', '--lib', project)
    blood(app, 'toolchain', 'use', '0.0.25')
    assert.match(blood(app, '--version'), /^blood 0\.0\.25 /)
    blood(app, 'pkg', 'add', source, '--branch', branch, '--path', pkgPath)
    const installed = info(app)
    assert.equal(installed.source.commit, commit)
    assert.equal(installed.source.branch, branch)
    assert.equal(installed.source.path, pkgPath)
    assert.equal(installed.allow_ffi, false)
    assert.deepEqual(installed.caps, [])
    assert.deepEqual(installed.deps, ['arrow'])
    mount ??= resolve(app, installed.cache_path)
    assert.equal(dirname(mount), env.BLOOD_PKG_CACHE)
    assert.equal(resolve(app, installed.cache_path), mount)
  }

  // Unpack the release browser ZIP and verify its SHA256SUMS.
  env.BLOOD_OFFLINE = '1'
  const site = join(webBuild, 'installed')
  await rm(site, { recursive: true, force: true })
  await mkdir(site, { recursive: true })
  run(site, 'unzip', '-q', zipPath)
  for (const file of [
    'engine.js',
    'duckdb-base.wasm',
    'duckdb-browser-base.worker.js',
    'duckdb-private.worker.js',
    'NOTICE.txt',
    'SHA256SUMS',
  ]) {
    assert((await stat(join(site, file))).isFile(), 'Missing runtime file ' + file)
  }
  const sums = (await readFile(join(site, 'SHA256SUMS'), 'utf8')).trimEnd().split('\n')
  const expectedHashes = new Map()
  for (const line of sums) {
    const [digest, file] = line.split('  ')
    expectedHashes.set(file, digest)
    assert.equal(await sha(join(site, file)), digest, file)
  }
  await rm(join(site, 'SHA256SUMS'))

  for (const { prefix, dir, api } of starters) {
    const project = prefix + '_web'
    const app = join(work, project)
    const manifest = join(app, 'package.blood')
    const symbols = '    ffi: Ffi { symbols: ["' + prefix + '_*", "duckdb_next", "duckdb_receive"] }'
    await writeFile(manifest, (await readFile(manifest, 'utf8')).trimEnd().replace(/}$/, symbols + '\n}\n'))
    await copyFile(join(checkout, dir, 'app.blood'), join(app, 'lib.blood'))
    blood(app, 'check')
    blood(app, 'lint')
    const fresh = join(work, 'clean restore', project)
    await mkdir(fresh, { recursive: true })
    for (const input of ['lib.blood', 'package.blood', 'package.lock'])
      await copyFile(join(app, input), join(fresh, input))
    blood(fresh, 'pkg', 'fetch', '--offline')
    const cached = info(fresh)
    assert.equal(cached.source.commit, commit)
    assert.equal(resolve(fresh, cached.cache_path), mount)
    testBlood(fresh)

    // Remove the prebuilt demo Wasm and rebuild from Blood source.
    const output = join(site, prefix + '.wasm')
    await rm(output)
    blood(fresh, 'build', project, '--target', 'wasm32-unknown-unknown', '--emit', 'cdylib', '--release', '-o', output)
    const module = await WebAssembly.compile(await readFile(output))
    assert.deepEqual(WebAssembly.Module.imports(module), [])
    const names = WebAssembly.Module.exports(module).map((entry) => entry.name)
    const exports = ['open', 'close', ...api].map((item) => prefix + '_' + item)
    for (const symbol of ['duckdb_next', 'duckdb_receive', ...exports])
      assert(names.includes(symbol), 'Missing export ' + symbol)
    assert.equal(await sha(output), expectedHashes.get(prefix + '.wasm'))
  }
  console.log('Verified', pkgPath, commit, 'and offline restore. Run browser suite with DUCKDB_WEB_SITE=' + site)
} finally {
  await rm(work, { recursive: true, force: true })
}
