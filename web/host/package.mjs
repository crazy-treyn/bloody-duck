// Maintainer tool. Builds the reproducible browser runtime ZIP and SHA256SUMS.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const build = join(root, 'build')
const output = join(build, 'web')
const name = 'bloody-duck-0.1.1-browser.zip'
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const revision = process.argv[2] || 'master'

function checkSource() {
  if (revision === 'master') return // Unpublished local build, including source archives.
  if (
    !/^[a-f0-9]{40}$/.test(revision) ||
    git('rev-parse', 'HEAD') !== revision ||
    git('status', '--porcelain', '--untracked-files=all')
  ) {
    throw Error('Expected a clean source checkout at ' + revision)
  }
}
checkSource()
await import('./build.mjs')
const work = await mkdtemp(join(output, 'stage-'))
const siteDir = join(work, 'site')
const files = new Map()
const date = new Date('1980-01-01T00:00:00Z')
async function add(path, bytes) {
  const dest = join(siteDir, path)
  if (!bytes.length || bytes.length >= 100 * 1024 ** 2 || files.has(path))
    throw Error('Invalid browser archive file: ' + path)
  files.set(path, sha(bytes))
  await mkdir(dirname(dest), { recursive: true })
  await writeFile(dest, bytes, { flag: 'wx' })
  await chmod(dest, 0o644)
  await utimes(dest, date, date)
}
const source = (path, dest = path) => readFile(join(root, path)).then((bytes) => add(dest, bytes))
const sums = () =>
  [...files.keys()]
    .sort()
    .map((path) => files.get(path) + '  ' + path + '\n')
    .join('')

try {
  for (const file of [
    'app.wasm',
    'index.html',
    'demo.js',
    'duck.svg',
    'style.css',
    'sales.wasm',
    'sales.js',
    'sales.html',
    'files.wasm',
    'files.js',
    'files.html',
    'files.css',
    'stream.wasm',
    'stream.html',
    'stream.js',
    'engine.js',
    'duckdb-browser-base.worker.js',
    'duckdb-private.worker.js',
    'duckdb-base.wasm',
    'NOTICE.txt',
    ...['json', 'parquet'].map((ext) => 'extensions/v2.0.1/wasm_eh/' + ext + '.duckdb_extension.wasm'),
  ])
    await source('build/web/site/' + file, file)
  await add('SHA256SUMS', sums())

  const entries = [...files.keys()].sort().join('\n') + '\n'
  const archive = join(work, name)
  execFileSync('zip', ['-q', '-X', archive, '-@'], {
    cwd: siteDir,
    input: entries,
    env: { ...process.env, TZ: 'UTC', ZIPOPT: '' },
  })
  const digest = sha(await readFile(archive)) + '  ' + name + '\n'
  checkSource()
  await rename(archive, join(build, name))
  await writeFile(join(build, name + '.sha256'), digest)
  console.log(digest.trim())
} finally {
  await rm(work, { recursive: true, force: true })
}
