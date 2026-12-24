import assert from 'node:assert/strict'
import { testClient } from './through-blood.mjs'
import { testEngine } from './engine.mjs'
import { checkExtensions } from './extensions.mjs'
import { matrix, runDemo } from './matrix.mjs'
import { serve, traffic } from './server.mjs'
import { chromium } from 'playwright'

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
