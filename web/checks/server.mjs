// Local test server. No proxy routes or data endpoints.
import { createServer } from 'node:http'
import { createReadStream, lstatSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, extname, sep } from 'node:path'
import { once } from 'node:events'

const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
}
export const traffic = 'https://duckdb-wasm-test.s3.amazonaws.com/1e5.parquet'
export const rabbits = 'https://hyperparam-public.s3.amazonaws.com/bunnies.parquet'

export async function serve({ live = false, fixtures = false, root, port = 0, objects = [] } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw TypeError('port must be an integer between 0 and 65535')
  }
  if (
    !Array.isArray(objects) ||
    objects.some((url) => typeof url !== 'string' || !/^https:\/\/[A-Za-z0-9._~!$&()*+=:@%/-]+$/.test(url))
  ) {
    throw TypeError('objects must be exact HTTPS object URLs')
  }
  const site = root ?? fileURLToPath(new URL('../../build/web/site/', import.meta.url))
  const allow = [...(live ? [traffic, rabbits] : []), ...objects]
  const policy =
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; " +
    "style-src 'self'; connect-src 'self'" +
    (allow.length ? ' ' + allow.join(' ') : '') +
    "; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'"
  const files = new Map()
  for (const name of readdirSync(site, { recursive: true })) {
    const path = join(site, name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) throw Error('No symbolic links in test site')
    if (stat.isFile() && types[extname(name)]) files.set(name.split(sep).join('/'), path)
  }
  if (fixtures) {
    for (const name of ['checks.wasm', 'reference.js', 'blank.html']) {
      files.set(name, fileURLToPath(new URL('../../build/web/checks/' + name, import.meta.url)))
    }
  }
  const requests = []
  const server = createServer((req, res) => {
    const name = req.url === '/' ? 'index.html' : req.url.slice(1)
    requests.push(name)
    const path = files.get(name)
    if (req.method !== 'GET' || !path) {
      res.writeHead(404)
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
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    files,
    requests,
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log((await serve({ live: process.argv.includes('--remote') })).origin)
}
