// Static site server for the private S3 check. It serves the packaged site
// unmodified and only adds a blank document for the in-page harness. There
// are no proxy routes or data endpoints.
import { createServer } from 'node:http'
import { createReadStream, lstatSync, readdirSync } from 'node:fs'
import { join, extname, sep } from 'node:path'
import { once } from 'node:events'

const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
}

const blank =
  '<!doctype html><meta charset="utf-8"><title>private S3 check</title>' + '<link rel="icon" href="data:,">'

export async function serveSite({ root, endpoint }) {
  const files = new Map()
  for (const name of readdirSync(root, { recursive: true })) {
    const path = join(root, name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) throw Error('No symbolic links in test site')
    if (stat.isFile() && types[extname(name)]) files.set(name.split(sep).join('/'), path)
  }
  for (const required of ['engine.js', 'app.wasm']) {
    if (!files.has(required)) throw Error('Packaged site is missing ' + required)
  }
  for (const name of [
    'duckdb-browser-base.worker.js',
    'duckdb-private.worker.js',
    'duckdb-base.wasm',
    'extensions/v2.0.1/wasm_eh/parquet.duckdb_extension.wasm',
  ]) {
    if (!files.has(name)) throw Error('Packaged site is missing ' + name)
  }
  const objects = endpoint ? ' ' + endpoint : ''
  const policy =
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; " +
    "style-src 'self'; connect-src 'self'" +
    objects +
    "; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'"
  const server = createServer((req, res) => {
    const name = req.url === '/' ? 'index.html' : req.url.slice(1)
    if (req.method !== 'GET') {
      res.writeHead(404, { 'Content-Security-Policy': policy })
      res.end()
      return
    }
    if (name === 'blank.html') {
      res.writeHead(200, {
        'Content-Type': types['.html'],
        'Content-Length': Buffer.byteLength(blank),
        'Content-Security-Policy': policy,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      })
      res.end(blank)
      return
    }
    const path = files.get(name)
    if (!path) {
      res.writeHead(404, { 'Content-Security-Policy': policy })
      res.end()
      return
    }
    res.writeHead(200, {
      'Content-Type': types[extname(name)],
      'Content-Length': lstatSync(path).size,
      'Content-Security-Policy': policy,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    })
    createReadStream(path).pipe(res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    files,
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}
