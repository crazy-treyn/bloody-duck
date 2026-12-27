import assert from 'node:assert/strict'
import { testClient } from './through-blood.mjs'
import { testEngine } from './engine.mjs'
import { checkExtensions } from './extensions.mjs'
import { matrix, runDemo } from './matrix.mjs'
import { serve, traffic } from './server.mjs'
import { chromium } from 'playwright'

async function checkCsv(page, site) {
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto(site.origin + '/files.html')
  const status = page.locator('#status')
  const file = page.locator('#file')
  const rows = () => page.locator('#rows tr').evaluateAll((list) =>
    list.map((tr) => Array.from(tr.cells, (cell) => cell.textContent))
  )
  const finish = async (state) => {
    await page.locator('#file:enabled').waitFor({ state: 'attached' })
    assert.equal(await status.getAttribute('data-state'), state, await page.locator('#error').textContent())
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  const upload = async (text, message) => {
    await file.setInputFiles({ name: 'sales.csv', mimeType: 'text/csv', buffer: Buffer.from(text) })
    await finish(message ? 'error' : 'success')
    if (message) {
      assert.match(await page.locator('#error').textContent(), message)
      assert.deepEqual(await rows(), [], 'Rows from a previous upload remained visible')
    }
  }
  await page.locator('#run').click()
  await finish('success')
  assert.deepEqual(await rows(), [['Books', '950'], ['Coffee', '975']])
  const header = 'department,cents\n'
  await upload('\ufeffdepartment,cents\r\n"Café, 東京",1200\r\n"Café, 東京",-250\r\nBooks,9007199254740993\r\n')
  assert.deepEqual(await rows(), [['Books', '9007199254740993'], ['Café, 東京', '950']])
  await upload('category,cents\nBooks,10\n', /expected CSV header/i)
  await upload(header + 'Books,3.5\n', /integer/i)
  await upload(header + '"unclosed,50\n', /CSV|quote|dialect/i)
  await upload('', /empty/i)
  await upload(header)
  assert.deepEqual(await rows(), [])
  await upload(header + 'Books,-35\n')
  assert.deepEqual(await rows(), [['Books', '-35']])
  await page.reload()
  await page.getByText('Ready', { exact: true }).waitFor()
  assert.deepEqual(await rows(), [])
}

async function checkParquet(page, site) {
  await page.goto(site.origin + '/stream.html')
  await page.getByText('Ready', { exact: true }).waitFor()
  const finish = async (state) => {
    await page.locator('#file:enabled').waitFor({ state: 'attached' })
    const actual = await page.locator('#status').getAttribute('data-state')
    assert.equal(actual, state, await page.locator('#error').textContent())
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    return page.locator('dd').allTextContents()
  }
  await page.locator('#run').click()
  const [rows, mean, missing, batches] = await finish('success')
  assert.deepEqual([rows, mean, missing], ['1,200,000', '16.00 °C', '120,000'])
  assert(Number(batches) > 1)
  assert.match(await page.locator('#detail').textContent(), /2026-01-14T21:19:59\.000Z/)

  const file = page.locator('#file')
  await file.setInputFiles({
    name: 'broken.parquet',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('not parquet'),
  })
  assert.deepEqual(await finish('error'), ['—', '—', '—', '—'])
  assert.match(await page.locator('#error').textContent(), /parquet/i)

  // Create real uploads in a separate worker. Keep large bytes in the browser
  // so the test itself never needs to serialize a 16+ MiB array over RPC.
  async function upload(query) {
    return page.evaluate(async (query) => {
      const { openEngine } = await import(new URL('engine.js', location.href).href)
      const db = await openEngine({ files: true, extensions: ['parquet'], maxBytes: 64 * 1024 * 1024 })
      let data
      try {
        const conn = await db.connect()
        try {
          await db.registerFile('fixture.parquet', new Uint8Array(1))
          await conn.query(
            "COPY (" + query + ") TO 'files/fixture.parquet' (FORMAT PARQUET, COMPRESSION UNCOMPRESSED, USE_TMP_FILE false)"
          )
          data = await db.readFile('fixture.parquet')
        } finally {
          await conn.close()
        }
      } finally {
        await db.close()
      }
      const input = document.querySelector('#file')
      const transfer = new DataTransfer()
      transfer.items.add(new File([data], "today's readings.parquet"))
      input.files = transfer.files
      input.dispatchEvent(new Event('change'))
      return data.byteLength
    }, query)
  }
  const schema = 'SELECT NULL::TIMESTAMP AS observed_at, NULL::DOUBLE AS temperature_c'
  await upload(schema + ' WHERE false')
  assert.deepEqual((await finish('success')).slice(0, 3), ['0', '—', '0'])
  await upload(schema)
  assert.deepEqual((await finish('success')).slice(0, 3), ['1', '—', '1'])
  assert.match(await page.locator('#detail').textContent(), /No observation times/)
  // Empty files still need a valid schema. A decoding failure after several
  // batches must also leave no partial statistics on the page.
  for (const query of [
    "SELECT TIMESTAMP '2024-01-01' AS observed_at, 21::INTEGER AS temperature_c WHERE false",
    `SELECT NULL::TIMESTAMP AS observed_at, IF(i = 9000, 'NaN'::DOUBLE, 42.0) AS temperature_c
       FROM range(10000) t(i)`,
  ]) {
    await upload(query)
    assert.deepEqual(await finish('error'), ['—', '—', '—', '—'])
    assert.match(await page.locator('#error').textContent(), /temperature_c DOUBLE/)
  }

  const size = await upload(`SELECT TIMESTAMP '1969-12-31' + i * INTERVAL 1 MILLISECOND AS observed_at,
    i::DOUBLE / 1024 AS temperature_c FROM range(1100000) t(i)`)
  assert(size > 16 * 1024 * 1024, 'Expected a Parquet file larger than the Blood bridge limit')
  const [count, average, absent, parts] = await finish('success')
  assert.deepEqual([count, average, absent], ['1,100,000', '537.11 °C', '0'])
  assert(Number(parts) > 1)
  assert.match(await page.locator('#detail').textContent(), /1969-12-31T00:18:19\.999Z/)
  console.log('Parquet upload', size, 'bytes in', parts, 'batches')
}

await matrix(async ({ page, site, responses }) => {
  await page.setViewportSize({ width: 360, height: 800 })
  await runDemo(page, 0, 3, 750)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert(!site.requests.some((name) => name.startsWith('extensions/')))
  await page.setViewportSize({ width: 1280, height: 840 })
  const stream = await runDemo(page, 1, 1000000, 500000500000)
  assert(stream.batches > 1)
  assert(!site.requests.some((name) => name.startsWith('extensions/')))
  const result = await page.evaluate(async () => {
    const { attach, loadApplication } = await import('./engine.js')
    const app = await loadApplication('./sales.wasm')
    const ptr = app.blood_alloc(256, 16)
    const state = app.sales_open()
    app.blood_free(ptr, 256)
    let count = 0
    try {
      const host = await attach(app, state, {
        onEvent() {
          count++
        },
      })
      try {
        await host.drain()
        return { total: Number(app.sales_total(state)), count, engine: host.version, platform: host.platform }
      } finally {
        await host.close()
      }
    } finally {
      if (!app.sales_close(state)) throw Error('App close failed')
    }
  })
  assert.deepEqual(result, { total: 750, count: 3, engine: 'v2.0.1', platform: 'wasm_eh' })
  console.log('example', result, 'stream batches', stream.batches)
  console.log('files', await page.evaluate(checkExtensions))
  assert(site.requests.includes('duckdb-browser-base.worker.js'))
  assert(!site.requests.includes('duckdb-private.worker.js'), 'Local queries loaded the private worker')
  console.log('engine', await page.evaluate(testEngine))
  assert(site.requests.includes('duckdb-private.worker.js'), 'Private aliases did not load their worker')
  console.log('blood', await page.evaluate(testClient))
  assert.deepEqual(responses, [])
  const extensions = new Set(site.requests.filter((name) => name.startsWith('extensions/')))
  assert.deepEqual(
    [...extensions].sort(),
    ['json', 'parquet'].map((x) => 'extensions/v2.0.1/wasm_eh/' + x + '.duckdb_extension.wasm')
  )
  await page.goto(site.origin + '/sales.html')
  await page.getByText('Revenue: 750 cents', { exact: true }).waitFor()
  await checkCsv(page, site)
  await checkParquet(page, site)
})

// Simulate a stalled S3 size probe. Intercept the public URL before the
// browser can make a network request, even on a connected machine.
const server = await serve({ live: true, root: process.env.DUCKDB_WEB_SITE })
let browser
try {
  browser = await chromium.launch()
  const page = await browser.newPage({ serviceWorkers: 'block' })
  let release
  const stalled = new Promise((resolve) => {
    release = resolve
  })
  await page.route(traffic, async (route) => {
    await stalled
    await route.abort()
  })
  await page.goto(server.origin)
  await page.locator('[data-mode="2"]').click()
  const head = page.waitForRequest((req) => req.url() === traffic && req.method() === 'HEAD')
  await page.locator('#run').click()
  await head
  await page.locator('#stop').click()
  await page.getByText('Stopped', { exact: true }).waitFor({ timeout: 5000 })
  release()
  await runDemo(page, 0, 3, 750)
  console.log('Stopped a stalled S3 read and recovered')
} finally {
  await browser?.close()
  server.close()
}
