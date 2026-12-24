import { stageExtensions } from '../extensions/fetch.mjs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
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
if (!compiler || !execFileSync(compiler, ['--version'], { encoding: 'utf8' }).startsWith('blood 0.0.22 ')) {
  throw Error('Expected Blood 0.0.22 on PATH')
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
for (const [pkg, dest] of [
  ['duckdb_demo', new URL('app.wasm', site)],
  ['sales_web', new URL('sales.wasm', site)],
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
  ['DuckDB for Blood', new URL('../LICENSE', root)],
  ['DuckDB', new URL('../pkg/duckdb/src/duckdb/LICENSE', root)],
  ['DuckDB components', new URL('../pkg/duckdb/DuckDB-THIRD-PARTY-NOTICES.txt', root)],
  ...['LICENSE', 'THIRD-PARTY-NOTICES.md', 'UNICODE-LICENSE.txt'].map((name) => [
    'Blood ' + name,
    join(dirname(compiler), name),
  ]),
  ...['README.md', 'JavaScript.txt', 'WebAssembly.txt'].map((name) => [
    'Browser ' + name,
    new URL('notices/' + name, root),
  ]),
]
let content = ''
for (const [name, path] of notices)
  content += name + '\n' + '='.repeat(60) + '\n' + (await readFile(path, 'utf8')) + '\n\n'
await writeFile(new URL('NOTICE.txt', site), content)
