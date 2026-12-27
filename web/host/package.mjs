// Maintainer tool. The published Git package and static zip need no install step.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const build = join(root, 'build')
const output = join(build, 'web')
const name = 'bloody-duck-0.1.0-browser.zip'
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
const tree = join(work, 'package')
const files = new Map()
const date = new Date('1980-01-01T00:00:00Z')
async function add(path, bytes) {
  const dest = join(tree, path)
  if (!bytes.length || bytes.length >= 100 * 1024 ** 2 || files.has(path))
    throw Error('Invalid package file: ' + path)
  files.set(path, sha(bytes))
  await mkdir(dirname(dest), { recursive: true })
  await writeFile(dest, bytes, { flag: 'wx' })
  await chmod(dest, 0o644)
  await utimes(dest, date, date)
}
const source = (path, dest = path) => readFile(join(root, path)).then((bytes) => add(dest, bytes))
const sums = (prefix) =>
  [...files.keys()]
    .filter((path) => path.startsWith(prefix))
    .sort()
    .map((path) => files.get(path) + '  ' + path.slice(prefix.length) + '\n')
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
    await source('build/web/site/' + file, 'duckdb.web/browser/' + file)
  await add('duckdb.web/browser/SHA256SUMS', sums('duckdb.web/browser/'))

  // Make the examples editable from a Git install. A mounted dependency
  // cannot contain nested package manifests.
  await add('.gitattributes', '* -text\n*.wasm binary\n')
  await source('LICENSE')
  await source('web/package.lock', 'package.lock')
  await add(
    'workspace.blood',
    'Workspace {\n    toolchain: "0.0.24"\n    members: ["duckdb.web", "example", "files", "stream"]\n}\n'
  )
  for (const [dir, starter, assets] of [
    ['example', 'app.blood', ['sales.html', 'sales.js']],
    ['files', 'files.blood', ['files.html', 'files.js', 'files.css']],
    ['stream', 'stream.blood', ['stream.html', 'stream.js']],
  ]) {
    for (const file of ['app.blood', 'package.blood', ...assets]) {
      await source('web/' + dir + '/' + file, dir + '/' + file)
    }
    await source('web/' + dir + '/app.blood', 'duckdb.web/starter/' + starter)
  }
  // Keep the browser guides available offline. Pin links to files outside
  // this package to the source revision used for this build.
  const docs = 'https://github.com/crazy-treyn/bloody-duck/blob/' + revision + '/docs/'
  const guides = ['browser.md', 'deployment.md', 'remote-data.md', 'errors.md', 'platforms.md']
  for (const file of guides) {
    const reference = (await readFile(join(root, 'docs', file), 'utf8')).replace(
      /\]\((?!#)([^:)\s]+)\)/g,
      (link, href) => (guides.includes(href.split('#')[0]) ? link : '](' + new URL(href, docs).href + ')')
    )
    await add('duckdb.web/docs/' + file, reference)
  }
  for (const name of ['SKILL.md', 'agents/openai.yaml']) {
    await source('pkg/duckdb/skills/bloody-duck/' + name, 'duckdb.web/skills/bloody-duck/' + name)
  }
  for (const file of [
    'package.blood',
    'LICENSE',
    'src/arrow.blood',
    'src/arrow_tests.blood',
    'src/client.blood',
    'src/client_tests.blood',
    'src/types.blood',
    'src/wire.blood',
  ])
    await source('web/duckdb.web/' + file, 'duckdb.web/' + file)
  const guide = (await readFile(join(root, 'web/duckdb.web/README.md'), 'utf8')).replaceAll(
    '/tree/master/',
    '/tree/' + revision + '/'
  )
  const localGuide = guide.replace('](../../docs/browser.md)', '](docs/browser.md)')
  await add('duckdb.web/README.md', localGuide)
  await add('README.md', localGuide.replace('](src/)', '](duckdb.web/src/)').replace('](docs/', '](duckdb.web/docs/'))
  await add('duckdb.web/SHA256SUMS', sums('duckdb.web/'))

  const site = 'duckdb.web/browser/'
  const entries =
    [...files.keys()]
      .filter((p) => p.startsWith(site))
      .sort()
      .map((p) => p.slice(site.length))
      .join('\n') + '\n'
  const archive = join(work, name)
  execFileSync('zip', ['-q', '-X', archive, '-@'], {
    cwd: join(tree, site),
    input: entries,
    env: { ...process.env, TZ: 'UTC', ZIPOPT: '' },
  })
  const digest = sha(await readFile(archive)) + '  ' + name + '\n'
  checkSource()
  await rm(join(output, 'package'), { recursive: true, force: true })
  await rename(tree, join(output, 'package'))
  await rename(archive, join(build, name))
  await writeFile(join(build, name + '.sha256'), digest)
  console.log(digest.trim())
} finally {
  await rm(work, { recursive: true, force: true })
}
