import { chromium, firefox, webkit } from 'playwright'
import assert from 'node:assert/strict'
import { serve, traffic, rabbits } from './server.mjs'

export async function matrix(check, { live = false, types = [chromium, firefox, webkit] } = {}) {
  const site = await serve({ live, fixtures: true, root: process.env.DUCKDB_WEB_SITE })
  try {
    for (const type of types) {
      let browser
      try {
        site.requests.length = 0
        browser = await type.launch()
        console.log('Testing', type.name(), browser.version())
        const page = await browser.newPage({ serviceWorkers: 'block' })
        const issues = []
        const responses = []
        page.on('pageerror', (error) => issues.push(String(error)))
        page.on('console', (msg) => {
          if (/content.security.policy|Refused to (?:load|connect)|blocked by/i.test(msg.text()))
            issues.push(msg.text())
        })
        page.on('requestfailed', (req) => issues.push([req.url(), req.failure()]))
        page.on('request', (req) => {
          if (new URL(req.url()).origin !== site.origin && (!live || ![traffic, rabbits].includes(req.url())))
            issues.push(req.url())
        })
        page.on('response', (res) => {
          if (!res.ok()) issues.push([res.url(), res.status()])
          if (new URL(res.url()).origin === site.origin) return
          responses.push({
            url: res.url(),
            method: res.request().method(),
            range: res.request().headers().range,
            contentRange: res.headers()['content-range'],
            status: res.status(),
            length: Number(res.headers()['content-length']),
          })
        })
        await page.addInitScript(() => {
          globalThis.violations = []
          document.addEventListener('securitypolicyviolation', (e) =>
            violations.push([e.violatedDirective, e.blockedURI])
          )
        })
        await page.goto(site.origin)
        await page.waitForFunction(() => !document.getElementById('run').disabled)
        assert(!site.requests.some((name) => name.startsWith('duckdb-')), 'The worker should load on demand')
        assert.deepEqual(responses, [])
        const timeout = AbortSignal.timeout(120000)
        await Promise.race([
          check({ type, page, site, responses }),
          new Promise((_, reject) =>
            timeout.addEventListener('abort', () => reject(Error('Browser suite timed out')))
          ),
        ])
        assert.deepEqual(await page.evaluate(() => globalThis.violations), [])
        assert.deepEqual(issues, [])
        assert(site.requests.every((name) => site.files.has(name)))
        console.log(type.name(), 'PASS')
      } catch (error) {
        console.error(type.name(), error)
        process.exitCode = 1
      } finally {
        await browser?.close()
      }
    }
  } finally {
    site.close()
  }
}

export async function runDemo(page, mode, expectedRows, expectedTotal) {
  await page.locator('[data-mode="' + mode + '"]').click()
  await page.locator('#run').click()
  await page.waitForFunction(() => !document.getElementById('run').disabled, null, { timeout: 60000 })
  const result = await page.evaluate(() => {
    const value = (id) => document.getElementById(id).textContent
    const count = (id) => Number(value(id).replaceAll(',', ''))
    return {
      status: value('status'),
      rows: count('rows'),
      total: count('total'),
      batches: count('batches'),
      error: value('error'),
    }
  })
  assert.equal(result.status, 'Complete', result.error)
  assert.equal(result.rows, expectedRows)
  assert.equal(result.total, expectedTotal)
  assert(result.batches >= 1)
  return result
}
