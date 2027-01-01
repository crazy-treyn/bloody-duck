import { stageExtensions } from '../extensions/fetch.mjs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = new URL('../', import.meta.url)
const output = new URL('../build/web/', root)
const site = new URL('site/', output)
const checks = new URL('checks/', output)
const windows = process.platform === 'win32'
const binary = windows ? 'blood.exe' : 'blood'
let compiler
for (const dir of process.env.PATH.split(delimiter)) {
  if (!dir) continue
  try {
    compiler = await realpath(join(dir, binary))
    break
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}
if (!compiler) throw Error('Expected Blood 0.0.30 on PATH')
// A workspace pin can hide a different default compiler. Ship notices from
// the same distribution as the compiler used to build the Wasm modules.
const version = execFileSync(compiler, ['--version'], { cwd: dirname(compiler), encoding: 'utf8' })
const compilerRoot = windows ? dirname(dirname(compiler)) : dirname(compiler)
const compilerNotices = ['LICENSE', 'THIRD-PARTY-NOTICES.md', 'UNICODE-LICENSE.txt']
if (!version.startsWith('blood 0.0.30 ') || !compilerNotices.every((name) => existsSync(join(compilerRoot, name)))) {
  throw Error('Found ' + compiler + '. Put the unpacked Blood 0.0.30 compiler with its license and notices first on PATH.')
}
const blood = (...args) => execFileSync(compiler, args, { cwd: root, stdio: 'inherit' })
blood('pkg', 'fetch')
await mkdir(site, { recursive: true })
await mkdir(checks, { recursive: true })
await stageExtensions(site)

for (const [name, sha256] of Object.entries({
  'duckdb-base.wasm': 'a09f306e600ed5ef708b9c41983735d914fbaec26e9d38959239b99678cbdca5',
  'duckdb-browser-base.worker.js': '5ecb7b199c69d6c4fcfd72fb8052ac44433d344aee2f7cdae2ff1df76a352429',
})) {
  const bytes = await readFile(new URL(import.meta.resolve('@duckdb/duckdb-wasm/dist/' + name)))
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw Error('Checksum mismatch for ' + name)
  }
  await writeFile(new URL(name, site), bytes)
}
const blocking = new URL(
  'duckdb-browser-blocking.mjs',
  import.meta.resolve('@duckdb/duckdb-wasm/dist/duckdb-base.wasm')
)
if (
  createHash('sha256')
    .update(await readFile(blocking))
    .digest('hex') !== '65eff8aa71d0a7ad58b91417d27d5e7b8e6a93795e8f9b6316379f49a281a2c7'
) {
  throw Error('Checksum mismatch for duckdb-browser-blocking.mjs')
}
let blockingMap
try {
  blockingMap = JSON.parse(await readFile(new URL(blocking.href + '.map'), 'utf8'))
} catch {
  throw Error('Missing or invalid duckdb-browser-blocking.mjs.map')
}
if (
  !blockingMap ||
  typeof blockingMap !== 'object' ||
  !Array.isArray(blockingMap.sources) ||
  !Array.isArray(blockingMap.sourcesContent) ||
  blockingMap.sources.length !== blockingMap.sourcesContent.length
) {
  throw Error('Invalid duckdb-browser-blocking.mjs.map')
}
const s3HelperPath = '../src/utils/s3_helper.ts'
const sha256Path = '../../js-sha256/src/sha256.js'
const privateS3Sources = new Map()
for (const [path, sha256] of [
  [s3HelperPath, 'b876e0c9aa2565fcb8100d70f7ae2596a025d057384c36f265909eb865c7c967'],
  [sha256Path, '2db6c8e554fbee14672368a0d7551a8ddd841ee96c91526eb7987a0179cfc717'],
]) {
  const index = blockingMap.sources.indexOf(path)
  if (index === -1 || typeof blockingMap.sourcesContent[index] !== 'string') {
    throw Error('Missing upstream source ' + path + ' in duckdb-browser-blocking.mjs.map')
  }
  if (blockingMap.sources.indexOf(path, index + 1) !== -1) {
    throw Error('Duplicate upstream source ' + path + ' in duckdb-browser-blocking.mjs.map')
  }
  const content = blockingMap.sourcesContent[index]
  if (createHash('sha256').update(content).digest('hex') !== sha256) {
    throw Error('Checksum mismatch for upstream source ' + path)
  }
  privateS3Sources.set(path, content)
}
const privateS3Plugin = {
  name: 'duckdb-private-s3-upstream',
  setup(build) {
    build.onResolve({ filter: /^duckdb-wasm:s3$/ }, () => ({
      path: s3HelperPath,
      namespace: 'duckdb-upstream',
    }))
    build.onResolve({ filter: /^js-sha256$/ }, (args) => {
      if (args.namespace !== 'duckdb-upstream' || args.importer !== s3HelperPath) return
      return { path: sha256Path, namespace: 'duckdb-upstream' }
    })
    build.onResolve({ filter: /^(crypto|buffer)$/ }, (args) => {
      if (args.namespace !== 'duckdb-upstream' || args.importer !== sha256Path) return
      return { path: args.path, external: true }
    })
    build.onLoad({ filter: /.*/, namespace: 'duckdb-upstream' }, (args) => {
      const contents = privateS3Sources.get(args.path)
      if (contents === undefined) {
        return { errors: [{ text: 'Unexpected private S3 upstream source ' + args.path }] }
      }
      return { contents, loader: args.path === s3HelperPath ? 'ts' : 'js' }
    })
  },
}

const settings = {
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'eof',
}
await build({
  ...settings,
  entryPoints: [fileURLToPath(new URL('index.mjs', import.meta.url))],
  outfile: fileURLToPath(new URL('engine.js', site)),
})
await build({
  ...settings,
  format: 'iife',
  alias: { '@duckdb/duckdb-wasm/blocking': fileURLToPath(blocking) },
  plugins: [privateS3Plugin],
  entryPoints: [fileURLToPath(new URL('private-worker.mjs', import.meta.url))],
  outfile: fileURLToPath(new URL('duckdb-private.worker.js', site)),
})
await build({
  ...settings,
  entryPoints: [fileURLToPath(new URL('checks/reference.mjs', root))],
  outfile: fileURLToPath(new URL('reference.js', checks)),
})
await writeFile(
  new URL('blank.html', checks),
  '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">'
)

for (const file of ['style.css', 'index.html', 'duck.svg', 'demo.js']) {
  await copyFile(new URL('demo/' + file, root), new URL(file, site))
}
for (const file of ['sales.js', 'sales.html']) {
  await copyFile(new URL('example/' + file, root), new URL(file, site))
}
for (const file of ['files.js', 'files.html', 'files.css']) {
  await copyFile(new URL('files/' + file, root), new URL(file, site))
}
for (const file of ['stream.js', 'stream.html']) {
  await copyFile(new URL('stream/' + file, root), new URL(file, site))
}
for (const [pkg, dest] of [
  ['duckdb_demo', new URL('app.wasm', site)],
  ['sales_web', new URL('sales.wasm', site)],
  ['files_web', new URL('files.wasm', site)],
  ['stream_web', new URL('stream.wasm', site)],
  ['web_checks', new URL('checks.wasm', checks)],
]) {
  blood(
    'build',
    pkg,
    '--target',
    'wasm32-unknown-unknown',
    '--emit',
    'cdylib',
    '--release',
    '-o',
    fileURLToPath(dest)
  )
  await chmod(dest, 0o644)
  const module = await WebAssembly.compile(await readFile(dest))
  if (WebAssembly.Module.imports(module).length) throw Error('Unexpected Wasm imports in ' + pkg)
}

const notices = [
  ['Bloody Duck', new URL('../LICENSE', root)],
  ['DuckDB', new URL('../pkg/duckdb/src/duckdb/LICENSE', root)],
  ['DuckDB components', new URL('../pkg/duckdb/DuckDB-THIRD-PARTY-NOTICES.txt', root)],
  ...compilerNotices.map((name) => ['Blood ' + name, join(compilerRoot, name)]),
  ...['README.md', 'JavaScript.txt', 'WebAssembly.txt'].map((name) => [
    'Browser ' + name,
    new URL('notices/' + name, root),
  ]),
]
let content = ''
for (const [name, path] of notices)
  content += name + '\n' + '='.repeat(60) + '\n' + (await readFile(path, 'utf8')) + '\n\n'
await writeFile(new URL('NOTICE.txt', site), content)
