// Manual opt-in browser check for Blood presignedFiles against a live public Cloudflare R2 object
// (S3-compatible, not Amazon S3). Node requests the fixed public Figshare redirect and passes short-lived
// signed URLs only to the browser's private grant channel. URLs and secrets are never printed, persisted
// or included in errors; output is only sanitized aggregate stats. From web/: node checks/presigned.mjs
// (needs Playwright browsers and network; DUCKDB_WEB_SITE may set the site).
import { chromium, firefox, webkit } from 'playwright'
import { serve } from './server.mjs'
const FIGSHARE = 'https://ndownloader.figshare.com/files/72390871',
  R2_SUFFIX = '.r2.cloudflarestorage.com'
const SIZE = 2836467,
  ROWS = 28637,
  SUM_FID = 410053203,
  SAFE = /^[A-Za-z0-9 /-]+$/
class SafeError extends Error {}
const fail = (label) => {
    throw new SafeError(label)
  },
  check = (ok, label) => {
    if (!ok) fail(label)
  }
const note = (s, label) => {
  if (!s.issues.includes(label)) s.issues.push(label)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const parse = (raw) => {
  try {
    return new URL(raw)
  } catch {
    return null
  }
}
const quiesce = async (item) => {
  try {
    await item?.close()
  } catch {}
}
let lastApi = 0,
  expectedOrigin = null,
  expectedPath = null,
  active = null
const issued = new Map(),
  secrets = new Set(['X-Amz-Signature=', 'X-Amz-Credential='])
function validSignedQuery(url) {
  const p = url.searchParams,
    expires = p.get('X-Amz-Expires') ?? ''
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    !url.hash &&
    /^[0-9a-f]{64}$/i.test(p.get('X-Amz-Signature') ?? '') &&
    Boolean(p.get('X-Amz-Credential')) &&
    p.get('X-Amz-Algorithm') === 'AWS4-HMAC-SHA256' &&
    /^[1-9]\d{0,5}$/.test(expires) &&
    Number(expires) <= 60 &&
    Boolean(p.get('X-Amz-SignedHeaders')) &&
    /^\d{8}T\d{6}Z$/.test(p.get('X-Amz-Date') ?? '')
  )
}
async function fetchLink(owner) {
  const wait = lastApi ? lastApi + 1100 - Date.now() : 1100
  if (wait > 0) await sleep(wait)
  lastApi = Date.now()
  let response
  try {
    response = await fetch(FIGSHARE, { redirect: 'manual', headers: { accept: '*/*' } })
  } catch {
    fail('figshare redirect request failed')
  }
  const location = response.headers.get('location')
  await response.body?.cancel().catch(() => {})
  check([301, 302, 303, 307, 308].includes(response.status) && location, 'figshare redirect form')
  const url = parse(location)
  check(url, 'figshare redirect target invalid')
  const pathOk =
    /^\/[A-Za-z0-9._~!$&()*+=:@%/-]+$/.test(url.pathname) &&
    url.pathname.length > 1 &&
    !url.pathname.endsWith('/') &&
    !url.pathname.includes('//') &&
    !url.pathname.split('/').some((p) => p === '.' || p === '..')
  check(
    url.hostname.endsWith(R2_SUFFIX) &&
      url.hostname.length > R2_SUFFIX.length &&
      pathOk &&
      validSignedQuery(url),
    'figshare signed target form'
  )
  if (!expectedOrigin) {
    expectedOrigin = url.origin
    expectedPath = url.pathname
  }
  check(
    url.origin === expectedOrigin && url.pathname === expectedPath,
    'signed target changed origin or path'
  )
  const signature = url.searchParams.get('X-Amz-Signature')
  check(!issued.has(signature), 'reused signature')
  const expires = Number(url.searchParams.get('X-Amz-Expires'))
  const link = {
    url: location,
    parsed: url,
    signature,
    expires,
    expiration: Date.now() + expires * 1000,
    index: issued.size,
  }
  issued.set(signature, link.index)
  owner.apiCalls++
  for (const value of [
    location,
    url.search.slice(1),
    signature,
    url.searchParams.get('X-Amz-Credential'),
    url.origin + url.pathname,
  ])
    secrets.add(value)
  return link
}
async function unsignedProbe(link) {
  const target = link.parsed.origin + link.parsed.pathname
  secrets.add(target)
  let response
  try {
    response = await fetch(target, { redirect: 'manual', headers: { range: 'bytes=0-0' } })
  } catch {
    fail('unsigned R2 probe failed')
  }
  try {
    check(response.status === 400 || response.status === 403, 'unsigned R2 range GET not denied')
    return response.status
  } finally {
    await response.body?.cancel().catch(() => {})
  }
}
async function acquire() {
  const s = active
  if (!s) fail('provider called outside browser check')
  s.providerCalls++
  let link = s.pending
  s.pending = null
  if (!link) {
    try {
      link = await fetchLink(s)
    } catch (e) {
      throw e instanceof SafeError ? e : new SafeError('link acquisition failed')
    }
  }
  s.served.push(link)
  return { url: link.url, expiration: new Date(link.expiration).toISOString() }
}
const newScenario = (name) => ({
  name,
  stage: 'new',
  pending: null,
  providerCalls: 0,
  apiCalls: 0,
  served: [],
  issues: [],
  observed: [],
  usedLinks: new Set(),
  r2Gets: 0,
  payloadBytes: 0,
  consoleErrors: 0,
  pageErrors: 0,
  requestFailures: 0,
  cspViolations: 0,
})
async function runBrowser(type, s, site, discovery) {
  let browser, context
  active = s
  s.pending = discovery ?? null
  try {
    s.stage = 'launch'
    browser = await type.launch()
    s.version = browser.version()
    s.stage = 'context'
    context = await browser.newContext({ serviceWorkers: 'block' })
    const page = await context.newPage()
    page.on('console', (m) => {
      s.observed.push(m.text())
      if (m.type() === 'error') s.consoleErrors++
    })
    page.on('pageerror', (e) => {
      s.pageErrors++
      s.observed.push(String(e?.message ?? e), String(e?.stack ?? ''))
    })
    page.on('requestfailed', (r) => {
      s.requestFailures++
      s.observed.push(String(r.failure()?.errorText ?? ''))
    })
    page.on('request', (req) => {
      const url = parse(req.url())
      if (!url) return note(s, 'unparseable browser request')
      if (url.origin === site.origin)
        return req.method() !== 'GET' || url.search || url.hash || !site.files.has(url.pathname.slice(1))
          ? note(s, 'unexpected local request')
          : undefined
      if (url.origin !== expectedOrigin || url.pathname !== expectedPath)
        return note(s, 'request outside allowed origins or path')
      if (
        req.method() !== 'GET' ||
        !validSignedQuery(url) ||
        !issued.has(url.searchParams.get('X-Amz-Signature') ?? '')
      )
        note(s, 'invalid R2 request')
    })
    page.on('response', (res) => {
      const req = res.request(),
        url = parse(res.url())
      if (!url) return note(s, 'unparseable browser response')
      if (url.origin === site.origin)
        return req.method() === 'GET' && res.status() === 200 ? undefined : note(s, 'local asset response')
      if (url.origin !== expectedOrigin || url.pathname !== expectedPath)
        return note(s, 'response outside allowed origins or path')
      s.r2Gets++
      if (req.method() !== 'GET' || res.status() !== 206) note(s, 'R2 response not GET 206')
      const sig = url.searchParams.get('X-Amz-Signature') ?? ''
      if (issued.has(sig)) s.usedLinks.add(issued.get(sig))
      else note(s, 'R2 response signature unknown')
      const h = res.headers(),
        m = /^bytes=([0-9]+)-([0-9]+)$/.exec(req.headers().range ?? '')
      if (!m) return note(s, 'R2 request range header')
      const first = Number(m[1]),
        last = Number(m[2])
      if (first > last || last >= SIZE) return note(s, 'R2 request range bounds')
      if (h['content-range'] !== `bytes ${first}-${last}/${SIZE}`) note(s, 'R2 Content-Range')
      const length = Number(h['content-length'])
      if (!Number.isSafeInteger(length) || length !== last - first + 1) note(s, 'R2 Content-Length')
      else s.payloadBytes += length
    })
    await page.exposeFunction('__r2Acquire', acquire)
    await page.addInitScript(() => {
      globalThis.__r2Violations = []
      document.addEventListener('securitypolicyviolation', (e) =>
        globalThis.__r2Violations.push([e.violatedDirective, e.blockedURI])
      )
    })
    s.stage = 'goto'
    await page.goto(site.origin + '/blank.html', { waitUntil: 'load', timeout: 60_000 })
    s.stage = 'attach'
    const attached = await page.evaluate(async () => {
      const { attach, loadApplication } = await import('./engine.js')
      const e = await loadApplication('./checks.wasm'),
        state = e.verify_open()
      if (!state) throw Error('open failed')
      const enc = new TextEncoder(),
        dec = new TextDecoder('utf-8', { fatal: true })
      const host = await attach(e, state, {
        extensions: ['parquet'],
        presignedFiles: {
          'private.parquet': async () => {
            const link = await window.__r2Acquire()
            return { url: link.url, expiration: new Date(link.expiration) }
          },
        },
      })
      await host.drain()
      const alloc = (n, fn) => {
        const p = e.blood_alloc(n, 16) >>> 0
        if (!p) throw Error('alloc failed')
        try {
          return fn(p)
        } finally {
          e.blood_free(p, n)
        }
      }
      async function query(sql) {
        const key = enc.encode('query'),
          body = enc.encode(sql)
        alloc(key.length + body.length, (p) => {
          const m = new Uint8Array(e.memory.buffer)
          m.set(key, p)
          m.set(body, p + key.length)
          if (!e.verify_submit(state, p, key.length, p + key.length, body.length))
            throw Error('submit failed')
        })
        await host.drain()
        const status = alloc(16384, (p) =>
          dec.decode(new Uint8Array(e.memory.buffer, p, e.verify_status(state, p, 16384)))
        )
        if (status !== 'result') throw Error('query failed')
        return Number(e.verify_result(state))
      }
      globalThis.__r2Check = {
        query,
        close: async () => {
          try {
            await host.close()
          } finally {
            e.verify_close(state)
          }
        },
      }
      return { version: host.version, platform: host.platform }
    })
    check(attached.version === 'v2.0.1' && attached.platform === 'wasm_eh', 'runtime version check')
    s.runtime = attached.version + ' ' + attached.platform
    s.stage = 'count query'
    s.rows = await page.evaluate(() =>
      globalThis.__r2Check.query("SELECT count(*) FROM read_parquet('remote/private.parquet')")
    )
    check(s.rows === ROWS, 'count result mismatch')
    const first = s.served[0]
    check(first && s.providerCalls >= 1, 'missing first signed link')
    s.stage = 'expiry wait'
    const waitMs = first.expiration + 1200 - Date.now()
    if (waitMs > 0) await sleep(waitMs)
    check(Date.now() > first.expiration, 'did not wait past signed URL expiry')
    s.waitedPastExpiry = true
    s.stage = 'sum query'
    s.sumFid = await page.evaluate(() =>
      globalThis.__r2Check.query("SELECT sum(fid)::BIGINT FROM read_parquet('remote/private.parquet')")
    )
    check(s.sumFid === SUM_FID, 'sum result mismatch')
    check(s.served[1], 'missing renewed signed link')
    s.stage = 'csp'
    for (const [directive, blockedURI] of await page.evaluate(() => globalThis.__r2Violations)) {
      s.cspViolations++
      s.observed.push(String(directive), String(blockedURI))
      note(s, 'CSP violation')
    }
    s.stage = 'close'
    await page.evaluate(() => globalThis.__r2Check.close())
  } catch (error) {
    s.observed.push(String(error?.message ?? ''), String(error?.stack ?? ''))
    if (error instanceof SafeError) throw error
    fail(type.name() + ' failed at ' + s.stage)
  } finally {
    await quiesce(context)
    await quiesce(browser)
    if (active === s) active = null
  }
}
function summarize(s) {
  let leaked = false
  for (const text of s.observed)
    for (const marker of secrets) if (marker && String(text ?? '').includes(marker)) leaked = true
  if (leaked) note(s, 'secret marker in observed output')
  if (s.providerCalls !== 2) note(s, 'provider call count')
  if (s.apiCalls !== 2) note(s, 'Figshare API call count')
  if (s.served.length !== 2) note(s, 'served link count')
  if (s.pageErrors) note(s, 'page error')
  if (s.consoleErrors) note(s, 'console error')
  if (s.requestFailures) note(s, 'request failure')
  if (s.cspViolations) note(s, 'CSP violation')
  if (s.r2Gets === 0) note(s, 'no R2 reads')
  if (s.payloadBytes <= 0 || s.payloadBytes >= SIZE) note(s, 'unexpected payload size')
  const first = s.served[0],
    second = s.served[1]
  const sameOrigin = second.parsed.origin === first.parsed.origin,
    samePath = second.parsed.pathname === first.parsed.pathname
  const freshSignature = second.signature !== first.signature,
    secondUsed = s.usedLinks.has(second.index)
  if (!sameOrigin || !samePath) note(s, 'renewed URL changed origin or path')
  if (!freshSignature) note(s, 'renewed signature not fresh')
  if (!s.usedLinks.has(first.index) || !secondUsed) note(s, 'issued signature not observed on wire')
  return {
    browser: s.name,
    version: s.version,
    runtime: s.runtime,
    providerCalls: s.providerCalls,
    figshareApiCalls: s.apiCalls,
    rows: s.rows,
    sumFid: s.sumFid,
    signedUrlSeconds: first.expires,
    waitedPastExpiry: s.waitedPastExpiry === true,
    renewal: { sameOrigin, samePath, freshSignature, secondSignatureUsed: secondUsed },
    r2Requests: s.r2Gets,
    payloadBytes: s.payloadBytes,
    consoleErrors: s.consoleErrors,
    pageErrors: s.pageErrors,
    requestFailures: s.requestFailures,
    cspViolations: s.cspViolations,
    secretMarkersObserved: leaked,
    issues: s.issues,
  }
}
async function main() {
  if (process.argv.length > 2) fail('unexpected arguments')
  if (process.env.PWDEBUG || process.env.DEBUG || process.env.NODE_DEBUG) {
    fail('disable debug logging before using signed URLs')
  }
  const timeout = setTimeout(() => {
    console.error('R2 browser test timed out')
    process.exit(1)
  }, 240_000)
  timeout.unref()
  const chromiumScenario = newScenario('chromium')
  const discovery = await fetchLink(chromiumScenario),
    unsignedStatus = await unsignedProbe(discovery)
  let site
  const results = [],
    issues = []
  try {
    site = await serve({ fixtures: true, root: process.env.DUCKDB_WEB_SITE, objects: [expectedOrigin] })
    for (const [type, s, link] of [
      [chromium, chromiumScenario, discovery],
      [firefox, newScenario('firefox'), null],
      [webkit, newScenario('webkit'), null],
    ]) {
      await runBrowser(type, s, site, link)
      const result = summarize(s)
      results.push(result)
      for (const issue of result.issues) issues.push(s.name + ' ' + issue)
    }
    for (const name of site.requests) if (!site.files.has(name)) issues.push('unexpected static request')
    console.log(
      JSON.stringify(
        {
          test: 'Cloudflare R2 presignedFiles browser check (manual opt-in)',
          figshareFile: 72390871,
          objectSize: SIZE,
          unsignedRangeStatus: unsignedStatus,
          browsers: results,
          issues,
        },
        null,
        2
      )
    )
    if (issues.length) {
      console.error('R2 browser test FAILED (sanitized)')
      process.exitCode = 1
    } else console.log('R2 browser test PASS: Cloudflare R2')
  } finally {
    site?.close()
  }
}
try {
  await main()
} catch (error) {
  const message =
    error instanceof SafeError && SAFE.test(error.message) ? error.message : 'internal failure (sanitized)'
  console.error('R2 browser test FAILED: ' + message)
  process.exitCode = 1
}
