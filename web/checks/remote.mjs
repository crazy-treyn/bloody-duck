// Explicit network test. The local server only serves static assets.
// Neither public Parquet object exists on the server or in the package.
import assert from 'node:assert/strict'
import { matrix, runDemo } from './matrix.mjs'
import { traffic, rabbits } from './server.mjs'

function verifyReads(responses, url, size, partial) {
  const reads = responses.filter((item) => item.url === url)
  const gets = reads.filter((item) => item.method === 'GET')
  assert(
    reads.some((item) => item.method === 'HEAD' && item.length === size),
    'Missing size probe for ' + url
  )
  assert(gets.length > 0, 'Expected a Parquet range read')
  for (const response of reads) {
    assert(['GET', 'HEAD'].includes(response.method))
    assert.equal(response.status, 206)
    assert.match(response.range, /^bytes=[0-9]+-[0-9]*$/)
    const [first, last] = response.range.slice(6).split('-')
    const end = last ? Math.min(Number(last), size - 1) : size - 1
    assert.equal(response.contentRange, 'bytes ' + first + '-' + end + '/' + size)
    assert.equal(response.length, end - Number(first) + 1)
  }
  const bytes = gets.reduce((total, response) => total + response.length, 0)
  assert(bytes > 0 && Number.isSafeInteger(bytes))
  if (partial) assert(bytes < size, 'Expected a partial read of the large file')
  console.log({ url, gets: gets.length, bytes, size, ranges: gets.map((response) => response.contentRange) })
}

await matrix(
  async ({ page, responses, site }) => {
    await page.locator('[data-mode="2"]').click()
    assert.deepEqual(responses, [], 'Selecting a tab should not start a download')
    const result = await runDemo(page, 2, 100000, 189055)
    console.log('S3 traffic', result)
    verifyReads(responses, traffic, 4432079, true)
    const before = responses.length
    const life = await page.evaluate(async (url) => {
      const { attach, loadApplication } = await import('./engine.js')
      const app = await loadApplication('./checks.wasm')
      const state = app.verify_open()
      let host
      try {
        host = await attach(app, state, {
          extensions: ['parquet'],
          remoteFiles: { 'breeds.parquet': url },
        })
        await host.drain()
        async function query(sql) {
          const bytes = new TextEncoder().encode('query' + sql)
          const ptr = app.blood_alloc(bytes.length, 16) >>> 0
          if (!ptr) throw Error('Allocation failed')
          try {
            new Uint8Array(app.memory.buffer, ptr, bytes.length).set(bytes)
            if (!app.verify_submit(state, ptr, 5, ptr + 5, bytes.length - 5))
              throw Error('Query submission failed')
          } finally {
            app.blood_free(ptr, bytes.length)
          }
          await host.drain()
          const out = app.blood_alloc(16384, 16) >>> 0
          if (!out) throw Error('Allocation failed')
          try {
            const n = app.verify_status(state, out, 16384)
            const status = new TextDecoder().decode(new Uint8Array(app.memory.buffer, out, n))
            if (status !== 'result') throw Error(status)
            return Number(app.verify_result(state))
          } finally {
            app.blood_free(out, 16384)
          }
        }
        const count = await query("SELECT count(*) FROM read_parquet('remote/breeds.parquet')")
        const sum = await query("SELECT sum(Lifespan)::BIGINT FROM read_parquet('remote/breeds.parquet')")
        let blocked = false
        try {
          await query("SELECT count(*) FROM read_parquet('remote/other.parquet')")
        } catch (error) {
          blocked = /disabled by configuration|Permission Error/.test(error.message)
        }
        return { count, sum, blocked }
      } finally {
        try {
          await host?.close()
        } finally {
          app.verify_close(state)
        }
      }
    }, rabbits)
    assert.deepEqual(life, { count: 21, sum: 161, blocked: true })
    console.log('S3 rabbit breeds', life)
    assert(responses.slice(before).every((item) => item.url === rabbits))
    verifyReads(responses, rabbits, 2147, false)
    assert(!site.requests.includes('duckdb-private.worker.js'), 'Public S3 loaded the private worker')
  },
  { live: true }
)
