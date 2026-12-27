// Install a Git package into a clean, unrelated consumer. A fresh checkout
// must restore offline and build the replacement app without any bundler.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const branch = 'pkg/wasm32'
const name = 'duckdb.web'
const path = fileURLToPath(new URL('../../build/web/', import.meta.url))
const sha = async (file) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
// Blood's local Git fixtures require an unescaped file URL outside the project.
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
  let source, commit
  if (process.argv.length === 3 && /^[a-f0-9]{40}$/.test(process.argv[2])) {
    source = 'github:crazy-treyn/bloody-duck'
    commit = process.argv[2]
  } else {
    if (process.argv.length !== 2) throw Error('Expected no args or a full published package commit')
    const repo = join(work, 'fixture')
    await cp(join(path, 'package'), repo, { recursive: true })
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
    git('commit', '-qm', 'Browser package fixture')
    commit = git('rev-parse', 'HEAD')
    source = pathToFileURL(repo).href
    env.BLOOD_PKG_ALLOW_LOCAL = '1'
    blood(repo, 'pkg', 'fetch')
    testBlood(repo)
  }
  const starters = [
    { prefix: 'sales', file: 'app.blood', api: ['total'] },
    { prefix: 'files', file: 'files.blood', api: ['upload', 'count', 'department', 'cents', 'error'] },
    {
      prefix: 'stream',
      file: 'stream.blood',
      api: ['rows', 'missing', 'batches', 'mean', 'has_time', 'latest_ms', 'done', 'error'],
    },
  ]
  let mount
  for (const { prefix } of starters) {
    const project = prefix + '_web'
    const app = join(work, project)
    blood(work, 'new', '--lib', project)
    blood(app, 'toolchain', 'use', '0.0.24')
    assert.match(blood(app, '--version'), /^blood 0\.0\.24 /)
    console.time('blood pkg add (' + project + ')')
    blood(app, 'pkg', 'add', source, '--branch', branch, '--path', name)
    console.timeEnd('blood pkg add (' + project + ')')
    const installed = info(app)
    assert.equal(installed.source.commit, commit)
    assert.equal(installed.source.branch, branch)
    assert.equal(installed.source.path, name)
    assert.equal(installed.allow_ffi, false)
    assert.deepEqual(installed.caps, [])
    assert.deepEqual(installed.deps, ['arrow'])
    mount ??= resolve(app, installed.cache_path)
    assert.equal(dirname(mount), env.BLOOD_PKG_CACHE)
    assert.equal(resolve(app, installed.cache_path), mount)
  }
  assert.match(await readFile(join(mount, 'README.md'), 'utf8'), /\]\(docs\/browser\.md\)/)
  const guide = await readFile(join(mount, 'docs/browser.md'), 'utf8')
  for (const term of ['sales_web', 'files_web', 'stream_web', 'files_upload', 'maxUploadBytes'])
    assert(guide.includes(term))
  assert(guide.includes('](deployment.md#browser-files-to-serve-together)'))
  const deployment = await readFile(join(mount, 'docs/deployment.md'), 'utf8')
  for (const file of [
    'engine.js',
    'duckdb-base.wasm',
    'duckdb-browser-base.worker.js',
    'duckdb-private.worker.js',
    'NOTICE.txt',
  ]) {
    assert(deployment.includes(file))
    assert((await stat(join(mount, 'browser', file))).isFile())
  }
  for (const file of ['remote-data.md', 'errors.md', 'platforms.md']) {
    assert(guide.includes('](' + file + ')'))
    assert((await readFile(join(mount, 'docs', file), 'utf8')).startsWith('# '))
  }
  const skill = await readFile(join(mount, 'skills/bloody-duck/SKILL.md'), 'utf8')
  assert(skill.includes('Blood 0.0.24'))
  for (const { file } of starters) assert(skill.includes('starter/' + file))
  const checksums = join(path, 'package', name, 'SHA256SUMS')
  assert.equal(await sha(join(mount, 'SHA256SUMS')), await sha(checksums))
  for (const line of (await readFile(checksums, 'utf8')).trimEnd().split('\n')) {
    const [digest, file] = line.split('  ')
    assert.equal(await sha(join(mount, file)), digest, file)
  }
  env.BLOOD_OFFLINE = '1'
  const site = join(path, 'installed')
  await rm(site, { recursive: true, force: true })
  await cp(join(mount, 'browser'), site, { recursive: true })
  await rm(join(site, 'SHA256SUMS'))

  for (const { prefix, file, api } of starters) {
    const project = prefix + '_web'
    const app = join(work, project)
    const manifest = join(app, 'package.blood')
    const symbols = '    ffi: Ffi { symbols: ["' + prefix + '_*", "duckdb_next", "duckdb_receive"] }'
    await writeFile(manifest, (await readFile(manifest, 'utf8')).trimEnd().replace(/}$/, symbols + '\n}\n'))
    await copyFile(join(mount, 'starter', file), join(app, 'lib.blood'))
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

    // A prebuilt demo must never mask a missing compiler output.
    const output = join(site, prefix + '.wasm')
    await rm(output)
    console.time('blood build (' + project + ')')
    blood(fresh, 'build', project, '--target', 'wasm32-unknown-unknown', '--emit', 'cdylib', '--release', '-o', output)
    console.timeEnd('blood build (' + project + ')')
    const module = await WebAssembly.compile(await readFile(output))
    assert.deepEqual(WebAssembly.Module.imports(module), [])
    const names = WebAssembly.Module.exports(module).map((entry) => entry.name)
    const exports = ['open', 'close', ...api].map((name) => prefix + '_' + name)
    for (const symbol of ['duckdb_next', 'duckdb_receive', ...exports])
      assert(names.includes(symbol), 'Missing export ' + symbol)
    assert.equal(await sha(output), await sha(join(mount, 'browser', prefix + '.wasm')))
  }
  console.log(
    'Verified',
    name,
    commit,
    'and offline restore. Run the browser suite with DUCKDB_WEB_SITE=' + site
  )
} finally {
  await rm(work, { recursive: true, force: true })
}
