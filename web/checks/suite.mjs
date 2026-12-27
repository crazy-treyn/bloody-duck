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
