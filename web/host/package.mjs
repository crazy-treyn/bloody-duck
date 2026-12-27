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
    'engine.js',
    'duckdb-browser-base.worker.js',
    'duckdb-private.worker.js',
    'duckdb-base.wasm',
    'NOTICE.txt',
    ...['json', 'parquet'].map((ext) => 'extensions/v2.0.1/wasm_eh/' + ext + '.duckdb_extension.wasm'),
  ])
    await source('build/web/site/' + file, 'duckdb.web/browser/' + file)
  await add('duckdb.web/browser/SHA256SUMS', sums('duckdb.web/browser/'))

  // Make both examples editable from a Git install. A mounted dependency
  // cannot contain nested package manifests.
  await add('.gitattributes', '* -text\n*.wasm binary\n')
  await source('LICENSE')
  await source('web/package.lock', 'package.lock')
  await add(
    'workspace.blood',
    'Workspace {\n    toolchain: "0.0.24"\n    members: ["duckdb.web", "example", "files"]\n}\n'
  )
  for (const name of ['app.blood', 'package.blood', 'sales.html', 'sales.js']) {
    await source('web/example/' + name, 'example/' + name)
  }
  for (const name of ['app.blood', 'package.blood', 'files.html', 'files.js', 'files.css']) {
    await source('web/files/' + name, 'files/' + name)
  }
  await source('web/example/app.blood', 'duckdb.web/starter/app.blood')
  await source('web/files/app.blood', 'duckdb.web/starter/files.blood')
  // The installed guide should work offline. Further reading links to the
  // exact revision of the source tree rather than a moving branch.
  const docs = 'https://github.com/crazy-treyn/bloody-duck/blob/' + revision + '/docs/'
  const reference = (await readFile(join(root, 'docs/browser.md'), 'utf8')).replace(
    /\]\((?!#)([^:)\s]+)\)/g,
    (_, href) => '](' + new URL(href, docs).href + ')'
  )
  await add('duckdb.web/docs/browser.md', reference)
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
