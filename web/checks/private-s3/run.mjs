// End-to-end private S3 check against the packaged browser site. The store,
// static site and browsers all run locally inside a network-disabled
// container. Secrets stay in memory and are never printed or written.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chromium, firefox, webkit } from 'playwright'
import { serveSite } from './server.mjs'
import {
  BUCKET,
  ENDPOINT,
  FIXTURE_SHA,
  FIXTURE_SIZE,
  KEY,
  OTHER_KEY,
  REGION,
  assumeReaderSession,
  prepareStore,
  presignGet,
  startStore,
} from './store.mjs'

const DATA_RANGES = [
  'bytes 4407296-4423679/4432079',
  'bytes 4423680-4432078/4432079',
  'bytes 4390912-4407295/4432079',
  'bytes 1081344-1097727/4432079',
  'bytes 1097728-1163263/4432079',
]
const PRESIGNED_RANGES = ['bytes 0-0/4432079', ...DATA_RANGES]
const SITE = process.env.DUCKDB_WEB_SITE ?? '/site'
const SILO = process.env.DUCKDB_PRIVATE_S3_SILO ?? '/tools/silo'
const CERTS = process.env.DUCKDB_PRIVATE_S3_CERTS ?? '/tmp/certs'
const DATA = process.env.DUCKDB_PRIVATE_S3_DATA ?? '/tmp/private-s3-data'
const FIXTURE = process.env.DUCKDB_PRIVATE_S3_FIXTURE ?? '/fixture/1e5.parquet'
const TYPES = { chromium, firefox, webkit }
const GRANT_TTL_MS = 300_000
const ADVANCE_MS = GRANT_TTL_MS + 1
const OBJECT_PATH = '/' + BUCKET + '/' + KEY
const OTHER_PATH = '/' + BUCKET + '/' + OTHER_KEY
const OBJECT_URI = 's3://' + BUCKET + '/' + KEY
const OTHER_URI = 's3://' + BUCKET + '/' + OTHER_KEY

function redact(text, secrets = []) {
  let value = String(text)
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) value = value.split(secret).join('[secret]')
  }
  return value
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/(?:X-Amz-|x-amz-)[A-Za-z0-9_-]+=[^&\s]+/g, '[signed]')
    .replace(/[A-Za-z0-9+/=_-]{24,}/g, '[token]')
    .slice(0, 300)
}

function multiset(actual, expected) {
  assert.equal(actual.length, expected.length, 'unexpected range count')
  assert.deepEqual([...actual].sort(), [...expected].sort())
}

function secretMarkers(extra = []) {
  return extra.filter((value) => typeof value === 'string' && value.length > 0)
}

function signature(url) {
  return new URL(url).searchParams.get('X-Amz-Signature')
}

function urlSecrets(urls) {
  return secretMarkers(urls.flatMap((url) => [signature(url), url]))
}

function sessionSecrets(sessions) {
  return secretMarkers(
    sessions.flatMap((session) => [session.secretAccessKey, session.sessionToken, session.accessKeyId])
  )
}

function assertExposesContentRange(read) {
  const exposed = (read.expose ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
  assert(exposed.includes('content-range'), 'Content-Range should be exposed')
}

function responseReads({ reads, expectedPath, origin }) {
  const unexpected = reads.filter((read) => read.path !== expectedPath)
  assert.deepEqual(
    unexpected.map((read) => read.path),
    [],
    'unexpected S3 object path'
  )
  const others = reads.filter((read) => !['GET', 'HEAD', 'OPTIONS'].includes(read.method))
  assert.deepEqual(
    others.map((read) => read.method),
    [],
    'unexpected S3 method'
  )
  for (const read of reads) {
    assert.equal(read.cors, origin, read.method + ' CORS origin should match the page origin')
    if (read.method === 'OPTIONS') {
      assert([200, 204].includes(read.status), 'unexpected preflight status ' + read.status)
    }
  }
  const payload = reads.filter((read) => read.method !== 'OPTIONS')
  for (const read of payload) {
    assert.notEqual(read.status, 200, 'unexpected full response')
    assert(![301, 302, 303, 307, 308].includes(read.status), 'unexpected redirect')
  }
  return payload
}

function verifyRangeResponse(read) {
  const match = /^bytes=(\d+)-(\d*)$/.exec(read.range ?? '')
  assert(match, 'GET range syntax')
  const first = Number(match[1])
  const last = match[2] === '' ? FIXTURE_SIZE - 1 : Number(match[2])
  assert(last < FIXTURE_SIZE, 'GET range stays in object')
  assert.equal(read.contentRange, 'bytes ' + first + '-' + last + '/' + FIXTURE_SIZE)
  assert.equal(read.contentLength, last - first + 1)
  assert(read.contentLength < FIXTURE_SIZE, 'GET must be partial')
}

function verifyPartialReads(reads, { presigned }) {
  const gets = reads.filter((read) => read.method === 'GET')
  const heads = reads.filter((read) => read.method === 'HEAD')
  for (const read of [...gets, ...heads]) {
    assert.equal(read.status, 206, read.method + ' should be partial')
    assert(read.range, read.method + ' should send Range')
    assertExposesContentRange(read)
  }
  for (const head of heads) {
    assert.match(head.range ?? '', /^bytes=0-$/, 'HEAD range probe')
    assert.equal(
      head.contentRange,
      'bytes 0-' + (FIXTURE_SIZE - 1) + '/' + FIXTURE_SIZE,
      'HEAD partial range'
    )
  }
  for (const read of gets) verifyRangeResponse(read)
  if (presigned) {
    assert.equal(heads.length, 0, 'presigned GET URL must not authorize or issue HEAD')
    assert.equal(gets.length, PRESIGNED_RANGES.length, 'presigned GET count')
    multiset(
      gets.map((read) => read.contentRange),
      PRESIGNED_RANGES
    )
    assert.equal(
      gets.reduce((sum, read) => sum + read.contentLength, 0),
      123088,
      'presigned GET payload'
    )
    for (const read of gets) {
      assert.equal(read.presigned, true, 'presigned query authorization')
      assert.equal(read.signed, false, 'no Authorization header on presigned read')
      assert.equal(read.token, false, 'no session token on presigned read')
    }
  } else {
    assert.equal(heads.length, 1, 'missed HEAD probe')
    assert.equal(gets.length, DATA_RANGES.length, 'STS GET count')
    multiset(
      gets.map((read) => read.contentRange),
      DATA_RANGES
    )
    assert.equal(
      gets.reduce((sum, read) => sum + read.contentLength, 0),
      123087,
      'STS GET payload'
    )
    for (const read of [...gets, ...heads]) {
      assert.equal(read.signed, true, 'SigV4 Authorization header')
      assert.equal(read.token, true, 'session token header')
      assert.equal(read.tokenMatches, true, 'session token header value')
      assert.equal(read.accessKeyMatches, true, 'temporary access key in credential scope')
      assert.equal(read.presigned, false, 'no presigned query on STS path')
    }
  }
  for (const get of gets) {
    assert(get.contentLength < FIXTURE_SIZE, 'GET must be partial')
  }
  const bytes = gets.reduce((sum, read) => sum + read.contentLength, 0)
  assert(bytes < FIXTURE_SIZE, 'total payload must be partial')
  return { gets: gets.length, heads: heads.length, bytes }
}

// A rotation phase must make fresh network reads with the refreshed grant,
// not serve bytes cached under the previous grant for the same alias.
function verifyRotationReads(reads, { presigned, expectedIndex }) {
  assert(reads.length > 0, 'renewed query made no requests')
  const gets = reads.filter((read) => read.method === 'GET')
  const heads = reads.filter((read) => read.method === 'HEAD')
  assert(gets.length > 0, 'renewed query made no ranged reads')
  for (const read of [...gets, ...heads]) {
    assert.equal(read.status, 206, 'renewal read must be partial')
    assertExposesContentRange(read)
  }
  for (const read of gets) {
    verifyRangeResponse(read)
    if (presigned) {
      assert.equal(read.presigned, true)
      assert.equal(read.signed, false)
      assert.equal(read.token, false)
      assert.equal(read.urlIndex, expectedIndex, 'expected the renewed presigned URL')
    } else {
      assert.equal(read.signed, true)
      assert.equal(read.token, true)
      assert.equal(read.sessionIndex, expectedIndex, 'expected the renewed STS session')
      assert.equal(read.presigned, false)
    }
  }
  for (const read of heads) {
    assert(!presigned, 'presigned renewal must not issue HEAD')
    assert.match(read.range ?? '', /^bytes=0-$/, 'renewal HEAD range')
    assert.equal(
      read.contentRange,
      'bytes 0-' + (FIXTURE_SIZE - 1) + '/' + FIXTURE_SIZE,
      'renewal HEAD range'
    )
    assert.equal(read.signed, true)
    assert.equal(read.token, true)
    assert.equal(read.sessionIndex, expectedIndex, 'renewal HEAD must use the renewed session')
  }
  const bytes = gets.reduce((sum, read) => sum + read.contentLength, 0)
  assert(bytes > 0 && bytes < FIXTURE_SIZE, 'renewal query must remain partial')
  return { bytes }
}

function verifyDeniedRotationReads(reads, { presigned, expectedIndex }) {
  assert(reads.length > 0, 'expected a request for the denied grant')
  const payload = reads.filter((read) => read.method !== 'OPTIONS')
  assert(
    payload.some((read) => read.status === 403),
    'expected 403 for the denied grant'
  )
  assert(!payload.some((read) => read.status === 200 || read.status === 206))
  for (const read of payload) {
    if (presigned) {
      assert.equal(read.method, 'GET', 'presigned path must only issue GET')
      assert.equal(read.presigned, true, 'denied read must carry the refreshed URL')
      assert.equal(read.signed, false)
      assert.equal(read.token, false)
      assert.equal(read.urlIndex, expectedIndex, 'denied read must use the refreshed URL')
    } else {
      assert.equal(read.presigned, false)
      assert.equal(read.signed, true)
      assert.equal(read.token, true)
      assert.equal(read.sessionIndex, expectedIndex, 'denied read must use the refreshed session')
    }
  }
}

// Install one sanitizer in the page so every failure result is safe to return
// to Node without provider errors, credentials or signed URLs.
function installPageHelpers() {
  window.__privateSafe = (error, secrets = [], extra = {}) => {
    const raw = String(error)
    let text = raw
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length >= 6) {
        text = text.split(secret).join('[secret]')
      }
    }
    return {
      ok: false,
      msg: text
        .split('\n')[0]
        .replace(/https?:\/\/\S+/g, '[url]')
        .replace(/[A-Za-z0-9+/=_-]{24,}/g, '[token]')
        .slice(0, 160),
      urlInError: /https?:\/\//.test(raw) || /x-amz-(?:signature|credential|security-token)/i.test(raw),
      leakedSecret: secrets.some((secret) => secret && raw.includes(secret)),
      ...extra,
    }
  }
}

async function evaluateTrial(page, { kind, config }) {
  return page.evaluate(
    async ({ kind, config }) => {
      const secrets = config.secrets ?? []
      let providerCalls = 0
      const next = (list) => list[Math.min(providerCalls++, list.length - 1)]
      const { attach, loadApplication } = await import('./engine.js')
      let app, handle, host
      try {
        app = await loadApplication('./app.wasm')
        handle = app.demo_open(2)
        if (!handle) throw Error('Could not open Blood demo')
        const options = { extensions: ['parquet'] }
        if (kind === 'remote') {
          options.remoteFiles = { 'traffic.parquet': config.url }
        } else if (kind === 'presigned') {
          options.presignedFiles = { 'traffic.parquet': config.url }
        } else if (kind === 'presignedAsync') {
          options.presignedFiles = {
            'traffic.parquet': async () => {
              const entry = next(config.entries)
              const expiration =
                entry.ttlMs !== undefined ? new Date(Date.now() + entry.ttlMs) : new Date(entry.expiration)
              return { url: entry.url, expiration }
            },
          }
        } else if (kind === 'sts') {
          options.remoteFiles = { 'traffic.parquet': config.remote }
          options.s3 = {
            region: config.region,
            endpoint: config.endpoint,
            credentials: async () => {
              const entry = next(config.entries)
              const expiration =
                entry.ttlMs !== undefined ? new Date(Date.now() + entry.ttlMs) : new Date(entry.expiration)
              return {
                accessKeyId: entry.accessKeyId,
                secretAccessKey: entry.secretAccessKey,
                sessionToken: entry.sessionToken,
                expiration,
              }
            },
          }
        } else {
          throw Error('Unknown trial kind')
        }
        host = await attach(app, handle, options)
        await host.drain()
        const ptr = app.blood_alloc(16384, 16) >>> 0
        if (!ptr) throw Error('Could not allocate error buffer')
        let error = ''
        try {
          const length = app.demo_error(handle, ptr, 16384)
          error = new TextDecoder().decode(new Uint8Array(app.memory.buffer, ptr, length))
        } finally {
          app.blood_free(ptr, 16384)
        }
        if (error) throw Error(error)
        const [rows, total, batches, arrowBytes] = [0, 1, 2, 3].map((n) => Number(app.demo_metric(handle, n)))
        return {
          ok: true,
          rows,
          total,
          batches,
          arrowBytes,
          version: host.version,
          platform: host.platform,
          providerCalls,
        }
      } catch (error) {
        return window.__privateSafe(error, secrets, { providerCalls })
      } finally {
        try {
          await host?.close()
        } catch {}
        if (app && handle) app.demo_close(handle)
      }
    },
    { kind, config }
  )
}

// Multi-phase trials use one engine. Main-thread time is synthetic so grant
// rotation is deterministic without sleeps; expirations stay far enough ahead
// of the worker's real clock to remain valid there. Open-stream scenarios add
// a second connection while the first connection keeps a cursor open.
async function startRotation(page, { kind, config }) {
  return page.evaluate(
    async ({ kind, config }) => {
      const realNow = Date.now()
      const clock = { now: realNow }
      Date.now = () => clock.now
      const secrets = config.secrets ?? []
      const state = { calls: 0 }
      const next = () => config.entries[Math.min(state.calls++, config.entries.length - 1)]
      const options = { extensions: ['parquet'] }
      if (kind === 'presigned') {
        options.presignedFiles = {
          'traffic.parquet': async () => {
            const entry = next()
            return { url: entry.url, expiration: new Date(clock.now + config.ttlMs) }
          },
        }
      } else {
        options.remoteFiles = { 'traffic.parquet': config.remote }
        options.s3 = {
          region: config.region,
          endpoint: config.endpoint,
          credentials: async () => {
            const entry = next()
            return {
              accessKeyId: entry.accessKeyId,
              secretAccessKey: entry.secretAccessKey,
              sessionToken: entry.sessionToken,
              expiration: new Date(clock.now + config.ttlMs),
            }
          },
        }
      }
      let db
      try {
        const { openEngine } = await import('./engine.js')
        db = await openEngine(options)
        const conn = await db.connect()
        const connB = config.openStream ? await db.connect() : undefined
        window.__privateScenario = { db, conn, connA: conn, connB, state, clock, realNow, secrets }
        return { ok: true, calls: state.calls }
      } catch (error) {
        Date.now = realNow
        try {
          await db?.close()
        } catch {}
        return window.__privateSafe(error, secrets, { calls: state.calls })
      }
    },
    { kind, config }
  )
}

async function runRotationPhase(
  page,
  { advanceMs, sql, action = 'query', connection = 'A', streamSql }
) {
  return page.evaluate(
    async ({ advanceMs, sql, action, connection, streamSql }) => {
      const state = window.__privateScenario
      if (!state) {
        return {
          ok: false,
          msg: 'No active private scenario',
          urlInError: false,
          leakedSecret: false,
          calls: 0,
        }
      }
      if (advanceMs) state.clock.now += advanceMs
      const calls = () => state.state.calls
      try {
        if (action === 'stream-open') {
          const cursor = await state.connA.stream(streamSql)
          state.cursor = cursor
          const first = await cursor.next()
          if (!first) {
            return {
              ok: false,
              msg: 'open stream ended before its first batch',
              urlInError: false,
              leakedSecret: false,
              calls: calls(),
            }
          }
          return { ok: true, firstBatchBytes: first.length, calls: calls() }
        }
        if (action === 'stream-next') {
          if (!state.cursor) {
            return {
              ok: false,
              msg: 'No open private stream',
              urlInError: false,
              leakedSecret: false,
              calls: calls(),
            }
          }
          try {
            const frame = await state.cursor.next()
            if (frame === null) return { ok: true, outcome: 'ended', calls: calls() }
            return {
              ok: true,
              outcome: 'batch',
              batchBytes: frame.length,
              calls: calls(),
            }
          } catch (error) {
            return {
              ok: true,
              outcome: 'rejected',
              error: window.__privateSafe(error, state.secrets, { calls: calls() }),
              calls: calls(),
            }
          }
        }
        if (action === 'stream-close') {
          if (state.cursor) {
            await state.cursor.close()
            state.cursor = null
          }
          return { ok: true, disposed: true, calls: calls() }
        }
        const target = connection === 'B' ? state.connB : state.connA ?? state.conn
        if (!target) throw Error('Missing private scenario connection')
        const result = await target.query(sql)
        return { ok: true, bytes: result?.length ?? 0, calls: calls() }
      } catch (error) {
        return window.__privateSafe(error, state.secrets, { calls: calls() })
      }
    },
    { advanceMs, sql, action, connection, streamSql }
  )
}

async function finishRotation(page) {
  return page.evaluate(async () => {
    const state = window.__privateScenario
    if (!state) return { ok: true, calls: 0 }
    let result
    try {
      await state.db.close()
      result = { ok: true, calls: state.state.calls }
    } catch (error) {
      result = window.__privateSafe(error, state.secrets, { calls: state.state.calls })
    } finally {
      Date.now = state.realNow
      delete window.__privateScenario
    }
    return result
  })
}

async function runRotation(page, reads, trial) {
  const config = { ...trial.rotation, secrets: trial.secrets }
  const started = await startRotation(page, { kind: trial.rotation.kind, config })
  const phaseResults = []
  const phaseReads = []
  let close = { ok: true, calls: started.calls ?? 0 }
  if (started.ok) {
    try {
      for (const phase of trial.rotation.phases) {
        const before = reads.length
        const outcome = await runRotationPhase(page, {
          advanceMs: phase.advanceMs ?? 0,
          sql: phase.sql ?? trial.rotation.sql,
          action: phase.action ?? 'query',
          connection: phase.connection ?? 'A',
          streamSql: trial.rotation.streamSql,
        })
        // Let Playwright deliver response events for the synchronous worker reads.
        await new Promise((resolve) => setTimeout(resolve, 25))
        phaseResults.push(outcome)
        phaseReads.push(reads.slice(before))
      }
    } finally {
      close = await finishRotation(page)
    }
  }
  return { started, phaseResults, phaseReads, close }
}

async function runTrial({ browser, site, trial }) {
  const { session, secrets } = trial
  const sessions = trial.sessions ?? (session ? [session] : [])
  const presignedSignatures = trial.presignedSignatures ?? []
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })
  const page = await context.newPage()
  await page.addInitScript(installPageHelpers)
  const reads = []
  const siteResponses = []
  const unexpectedOrigins = new Set()
  const requestFailures = []
  const pageErrors = []
  let consoleSecrets = 0
  let consoleSigned = 0
  const secretValues = secretMarkers(secrets)
  const recordLeaks = (text) => {
    if (secretValues.some((secret) => text.includes(secret))) consoleSecrets++
    if (/X-Amz-(?:Signature|Credential)|x-amz-security-token/i.test(text)) consoleSigned++
  }
  page.on('console', (message) => recordLeaks(message.text()))
  page.on('pageerror', (error) => {
    recordLeaks(String(error))
    pageErrors.push({ name: error?.name ?? 'Error' })
  })
  page.on('requestfailed', (request) => {
    const url = new URL(request.url())
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      requestFailures.push({ origin: url.origin, method: request.method() })
    }
  })
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return
    if (url.origin !== site.origin && url.origin !== ENDPOINT) unexpectedOrigins.add(url.origin)
  })
  page.on('response', (response) => {
    const url = new URL(response.url())
    if (url.origin === site.origin) {
      siteResponses.push({ path: url.pathname, status: response.status() })
      return
    }
    if (url.origin !== ENDPOINT) return
    const request = response.request()
    const requestHeaders = request.headers()
    const responseHeaders = response.headers()
    const authorization = requestHeaders.authorization ?? ''
    const tokenHeader = requestHeaders['x-amz-security-token']
    const urlSignature = url.searchParams.get('X-Amz-Signature')
    const credential = /Credential=([^/]+)\//.exec(authorization)?.[1]
    reads.push({
      method: request.method(),
      status: response.status(),
      path: url.pathname,
      range: requestHeaders.range,
      contentRange: responseHeaders['content-range'],
      contentLength:
        responseHeaders['content-length'] === undefined ? null : Number(responseHeaders['content-length']),
      signed: /^AWS4-HMAC-SHA256 /.test(authorization),
      token: tokenHeader !== undefined,
      tokenMatches: session ? tokenHeader === session.sessionToken : false,
      accessKeyMatches: session ? credential === session.accessKeyId : false,
      sessionIndex: sessions.findIndex(
        (entry) => tokenHeader === entry.sessionToken && credential === entry.accessKeyId
      ),
      urlIndex: urlSignature === null ? -1 : presignedSignatures.indexOf(urlSignature),
      presigned: url.searchParams.has('X-Amz-Signature') && url.searchParams.has('X-Amz-Credential'),
      cors: responseHeaders['access-control-allow-origin'] ?? null,
      expose: responseHeaders['access-control-expose-headers'] ?? '',
    })
  })
  await page.goto(site.origin + '/blank.html')
  let result
  let rotation = null
  try {
    if (trial.rotation) {
      rotation = await runRotation(page, reads, trial)
      result = {
        ...(rotation.phaseResults.at(-1) ?? rotation.started),
        providerCalls: rotation.close.calls ?? 0,
        firstProviderCalls: rotation.started.calls ?? 0,
      }
    } else {
      result = await evaluateTrial(page, trial.spec)
    }
  } finally {
    await context.close()
  }
  return {
    result,
    reads,
    rotation,
    siteResponses,
    unexpectedOrigins: [...unexpectedOrigins],
    requestFailures,
    pageErrors,
    consoleSecrets,
    consoleSigned,
  }
}

function assertPage(extra, site) {
  assert.equal(extra.pageErrors.length, 0, 'unexpected page errors')
  assert.deepEqual(extra.unexpectedOrigins, [], 'unexpected network origins')
  assert.deepEqual(extra.requestFailures, [], 'unexpected failed requests')
  assert.equal(extra.consoleSecrets, 0, 'credential leaked to console')
  assert.equal(extra.consoleSigned, 0, 'signed URL marker leaked to console')
  for (const response of extra.siteResponses) {
    assert.equal(response.status, 200, 'unexpected static response status')
    if (response.path !== '/blank.html') {
      assert(site.files.has(response.path.slice(1)), 'unexpected static path ' + response.path)
    }
  }
}

function assertCommon(result, extra, site, success) {
  assert.equal(result.ok, success, 'unexpected query outcome: ' + (result.msg ?? ''))
  assertPage(extra, site)
  if (result.ok) {
    if (result.rows !== undefined) {
      assert.equal(result.rows, 100000)
      assert.equal(result.total, 189055)
      assert.equal(result.batches, 1)
      assert.equal(result.version, 'v2.0.1')
      assert.equal(result.platform, 'wasm_eh')
      assert(result.arrowBytes > 0)
    }
  } else {
    assert.equal(result.leakedSecret, false, 'credential leaked in error')
    assert.equal(result.urlInError, false, 'signed URL leaked in error')
    assert(result.msg && result.msg.length > 0, 'missing error detail')
  }
}

function verifyRotation(extra, trial, site) {
  const { kind, entries, phases } = trial.rotation
  const presigned = kind === 'presigned'
  const origin = site.origin
  const { started, phaseResults, phaseReads, close } = extra.rotation
  assert.equal(started.ok, true, 'rotation setup failed: ' + (started.msg ?? ''))
  assert.equal(started.calls, 1, 'initial private grant provider call')
  assert.equal(close.ok, true, 'rotation close failed: ' + (close.msg ?? ''))
  assert.equal(entries.length, 1 + phases.filter((phase) => phase.advanceMs).length, 'rotation entries count')
  let calls = 1
  let entryIndex = 0
  let bytes = 0
  for (let i = 0; i < phases.length; i++) {
    const phase = phases[i]
    const outcome = phaseResults[i]
    const reads = responseReads({ reads: phaseReads[i] ?? [], expectedPath: OBJECT_PATH, origin })
    if (phase.advanceMs) {
      calls++
      entryIndex++
    }
    assert.equal(outcome.calls, calls, 'phase ' + i + ' provider calls')
    if (phase.expectSuccess) {
      assert.equal(outcome.ok, true, 'phase ' + i + ' failed: ' + (outcome.msg ?? ''))
      bytes += verifyRotationReads(reads, { presigned, expectedIndex: entryIndex }).bytes
    } else {
      assert.equal(outcome.ok, false, 'phase ' + i + ' expected denial')
      assert.equal(outcome.leakedSecret, false, 'credential leaked in error')
      assert.equal(outcome.urlInError, false, 'signed URL leaked in error')
      assert(outcome.msg && outcome.msg.length > 0, 'missing error detail')
      verifyDeniedRotationReads(reads, { presigned, expectedIndex: entryIndex })
    }
  }
  assert.equal(close.calls, calls, 'final provider calls')
  assert.equal(extra.result.providerCalls, calls, 'logged provider calls')
  return { bytes }
}

function verifyOpenStreamRotation(extra, trial, site) {
  const { kind, entries, phases } = trial.rotation
  const presigned = kind === 'presigned'
  const origin = site.origin
  const { started, phaseResults, phaseReads, close } = extra.rotation
  assert.equal(started.ok, true, 'rotation setup failed: ' + (started.msg ?? ''))
  assert.equal(started.calls, 1, 'initial private grant provider call')
  assert.equal(close.ok, true, 'rotation close failed: ' + (close.msg ?? ''))
  assert.equal(entries.length, 1 + phases.filter((phase) => phase.advanceMs).length, 'rotation entries count')
  let calls = 1
  let entryIndex = 0
  let bytes = 0
  let stream = ''
  for (let i = 0; i < phases.length; i++) {
    const phase = phases[i]
    const outcome = phaseResults[i]
    const reads = responseReads({ reads: phaseReads[i] ?? [], expectedPath: OBJECT_PATH, origin })
    if (phase.advanceMs) {
      calls++
      entryIndex++
    }
    assert.equal(outcome.calls, calls, 'phase ' + i + ' provider calls')
    const action = phase.action ?? 'query'
    if (action === 'stream-open') {
      assert.equal(outcome.ok, true, 'phase ' + i + ' open stream failed: ' + (outcome.msg ?? ''))
      assert(outcome.firstBatchBytes > 0, 'phase ' + i + ' open stream returned no data batch')
      bytes += verifyRotationReads(reads, { presigned, expectedIndex: entryIndex }).bytes
    } else if (action === 'stream-next') {
      assert.equal(outcome.ok, true, 'phase ' + i + ' stream next check failed: ' + (outcome.msg ?? ''))
      assert.notEqual(
        outcome.outcome,
        'batch',
        'phase ' + i + ' open stream delivered a further batch (' + (outcome.batchBytes ?? 0) + ' bytes)'
      )
      assert(
        outcome.outcome === 'ended' || outcome.outcome === 'rejected',
        'phase ' + i + ' unexpected open stream outcome ' + outcome.outcome
      )
      if (outcome.outcome === 'rejected') {
        const error = outcome.error ?? {}
        assert.equal(error.leakedSecret, false, 'credential leaked in stream error')
        assert.equal(error.urlInError, false, 'signed URL leaked in stream error')
        assert(error.msg && error.msg.length > 0, 'missing open stream error detail')
        stream = 'rejected: ' + error.msg
      } else {
        stream = 'ended'
      }
      if (reads.length > 0) {
        bytes += verifyRotationReads(reads, { presigned, expectedIndex: entryIndex }).bytes
      }
    } else if (action === 'stream-close') {
      assert.equal(outcome.ok, true, 'phase ' + i + ' stream close failed: ' + (outcome.msg ?? ''))
      if (reads.length > 0) {
        bytes += verifyRotationReads(reads, { presigned, expectedIndex: entryIndex }).bytes
      }
    } else if (phase.expectSuccess) {
      assert.equal(outcome.ok, true, 'phase ' + i + ' failed: ' + (outcome.msg ?? ''))
      if (phase.requireReads) {
        assert(reads.length > 0, 'phase ' + i + ' query made ' + reads.length + ' fresh requests')
        bytes += verifyRotationReads(reads, { presigned, expectedIndex: entryIndex }).bytes
      } else if (reads.length > 0) {
        bytes += verifyRotationReads(reads, { presigned, expectedIndex: entryIndex }).bytes
      }
    } else {
      assert.equal(
        outcome.ok,
        false,
        'phase ' + i + ' expected denial but query succeeded (resultBytes=' +
          (outcome.bytes ?? 0) +
          ', reads=' +
          reads.length +
          ', grant=' +
          entryIndex +
          ')'
      )
      assert.equal(outcome.leakedSecret, false, 'credential leaked in error')
      assert.equal(outcome.urlInError, false, 'signed URL leaked in error')
      assert(outcome.msg && outcome.msg.length > 0, 'missing error detail')
      verifyDeniedRotationReads(reads, { presigned, expectedIndex: entryIndex })
    }
  }
  assert(stream, 'open stream outcome was not observed')
  assert.equal(close.calls, calls, 'final provider calls')
  assert.equal(extra.result.providerCalls, calls, 'logged provider calls')
  return { bytes, stream }
}

function logTrial(browserName, trial, extra, summary) {
  const result = extra.result
  let outcome
  if (trial.rotation) {
    const phases = extra.rotation.phaseResults.map((phase) => (phase.ok ? 'ok' : 'denied'))
    outcome = 'phases=' + phases.join('/')
    if (summary?.stream) {
      outcome += ' stream=' + redact(summary.stream, trial.secrets ?? [])
    }
  } else if (result.ok) {
    outcome = JSON.stringify({
      rows: result.rows,
      total: result.total,
      batches: result.batches,
      version: result.version,
    })
  } else {
    outcome = 'denied ' + JSON.stringify(redact(result.msg, trial.secrets ?? []))
  }
  const calls = trial.rotation ? extra.rotation.close.calls : result.providerCalls
  const reads = extra.reads.filter((read) => read.method !== 'OPTIONS').length
  console.log(
    `${browserName} ${trial.name}: ${outcome} reads=${reads} bytes=${summary?.bytes ?? 0} providers=${calls ?? 0}`
  )
}

async function main() {
  const requested = process.argv.slice(2)
  const browserNames = requested.length ? requested : ['chromium', 'firefox', 'webkit']
  for (const name of browserNames) {
    if (!TYPES[name]) throw Error('Unknown browser: ' + name)
  }
  const fixture = readFileSync(FIXTURE)
  assert.equal(fixture.length, FIXTURE_SIZE)
  assert.equal(createHash('sha256').update(fixture).digest('hex'), FIXTURE_SHA)
  const site = await serveSite({ root: SITE, endpoint: ENDPOINT })
  let store
  let setup
  try {
    store = await startStore({ silo: SILO, certsDir: CERTS, dataDir: DATA })
    setup = await prepareStore(store.root, FIXTURE, site.origin)
    const { client, plainURL, presignedGetUrl, expiredGetUrl, session } = setup
    const presignedGetUrl2 = await presignGet(client, 301)
    const presignedGetUrl3 = await presignGet(client, 302)
    const session2 = await assumeReaderSession(store.root, 'BloodPrivateS3Renewal')
    const session3 = await assumeReaderSession(store.root, 'BloodPrivateS3Recovery')
    // A valid STS session scoped to the other key is denied on the target key.
    const deniedSession = await assumeReaderSession(store.root, 'BloodPrivateS3Denied', OTHER_KEY)
    const signatures = [
      signature(presignedGetUrl),
      signature(presignedGetUrl2),
      signature(presignedGetUrl3),
      signature(expiredGetUrl),
    ]
    assert.equal(new Set(signatures).size, signatures.length, 'presigned signatures must be distinct')
    assert.notEqual(session2.sessionToken, session.sessionToken)
    assert.notEqual(deniedSession.sessionToken, session.sessionToken)
    assert.notEqual(deniedSession.sessionToken, session2.sessionToken)
    assert.notEqual(deniedSession.accessKeyId, session.accessKeyId)
    assert.notEqual(session3.sessionToken, session.sessionToken)
    assert.notEqual(session3.sessionToken, session2.sessionToken)
    assert.notEqual(session3.sessionToken, deniedSession.sessionToken)

    const signedSecrets = sessionSecrets([session])
    const expiredSecrets = urlSecrets([expiredGetUrl])
    const presignedSecrets = urlSecrets([presignedGetUrl])

    // Node-side preflight: real store authorization, CORS and range behavior.
    const origin = site.origin
    const anonGet = await fetch(plainURL, {
      method: 'GET',
      headers: { Origin: origin, Range: 'bytes=0-0' },
    })
    await anonGet.body?.cancel()
    assert.equal(anonGet.status, 403)
    assert.equal(anonGet.headers.get('access-control-allow-origin'), origin)
    const anonHead = await fetch(plainURL, {
      method: 'HEAD',
      headers: { Origin: origin },
    })
    await anonHead.body?.cancel()
    assert.equal(anonHead.status, 403)
    assert.equal(anonHead.headers.get('access-control-allow-origin'), origin)
    const signedHead = await fetch(presignedGetUrl, {
      method: 'HEAD',
      headers: { Origin: origin, Range: 'bytes=0-0' },
    })
    await signedHead.body?.cancel()
    assert.equal(signedHead.status, 403, 'GET-only presigned URL must reject HEAD')
    assert.equal(signedHead.headers.get('access-control-allow-origin'), origin)
    const signedGet = await fetch(presignedGetUrl, {
      method: 'GET',
      headers: { Origin: origin, Range: 'bytes=0-0' },
    })
    assert.equal(signedGet.status, 206)
    assert.equal(signedGet.headers.get('content-range'), 'bytes 0-0/4432079')
    assert.equal(signedGet.headers.get('access-control-allow-origin'), origin)
    assert.match(signedGet.headers.get('access-control-expose-headers') ?? '', /content-range/i)
    await signedGet.body?.cancel()
    const expiredGet = await fetch(expiredGetUrl, {
      method: 'GET',
      headers: { Origin: origin, Range: 'bytes=0-0' },
    })
    await expiredGet.body?.cancel()
    assert.equal(expiredGet.status, 403)
    assert.equal(expiredGet.headers.get('access-control-allow-origin'), origin)
    const preflightGet = await fetch(presignedGetUrl, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'range',
      },
    })
    await preflightGet.body?.cancel()
    assert([200, 204].includes(preflightGet.status))
    assert.equal(preflightGet.headers.get('access-control-allow-origin'), origin)
    assert.match(preflightGet.headers.get('access-control-allow-headers') ?? '', /\brange\b/i)
    assert.match(preflightGet.headers.get('access-control-allow-methods') ?? '', /\bGET\b/)
    assert.match(preflightGet.headers.get('access-control-expose-headers') ?? '', /content-range/i)
    const preflightHead = await fetch(plainURL, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'HEAD',
        'Access-Control-Request-Headers':
          'range, authorization, x-amz-date, x-amz-content-sha256, x-amz-security-token',
      },
    })
    await preflightHead.body?.cancel()
    assert([200, 204].includes(preflightHead.status))
    assert.equal(preflightHead.headers.get('access-control-allow-origin'), origin)
    assert.match(preflightHead.headers.get('access-control-allow-methods') ?? '', /\bHEAD\b/)
    assert.match(preflightHead.headers.get('access-control-expose-headers') ?? '', /content-range/i)
    const deniedPreflight = await fetch(presignedGetUrl, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://127.0.0.1:1',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'range',
      },
    })
    await deniedPreflight.body?.cancel()
    assert.equal(
      deniedPreflight.headers.get('access-control-allow-origin'),
      null,
      'CORS must not allow an unconfigured origin'
    )
    console.log('Preflight: exact-origin CORS, minimal headers, anonymous/expired denied')

    const presignedSpec = {
      name: 'presigned',
      expectSuccess: true,
      auth: 'presigned',
      secrets: presignedSecrets,
      spec: { kind: 'presigned', config: { url: presignedGetUrl, secrets: presignedSecrets } },
    }
    const expiredSpec = {
      name: 'expired',
      expectSuccess: false,
      auth: 'presigned',
      secrets: expiredSecrets,
      spec: { kind: 'presigned', config: { url: expiredGetUrl, secrets: expiredSecrets } },
    }
    const presignedAsyncSpec = {
      name: 'presigned-async',
      expectSuccess: true,
      auth: 'presigned',
      secrets: presignedSecrets,
      spec: {
        kind: 'presignedAsync',
        config: {
          entries: [
            {
              url: presignedGetUrl,
              expiration: new Date(Date.now() + GRANT_TTL_MS).toISOString(),
            },
          ],
          secrets: presignedSecrets,
        },
      },
    }
    const anonymousSpec = {
      name: 'anonymous',
      expectSuccess: false,
      auth: 'presigned',
      secrets: [],
      spec: { kind: 'presigned', config: { url: plainURL, secrets: [] } },
    }
    const stsTargetSpec = {
      name: 'sts-target',
      expectSuccess: true,
      auth: 'sts',
      session,
      secrets: signedSecrets,
      spec: {
        kind: 'sts',
        config: {
          region: REGION,
          endpoint: ENDPOINT,
          remote: OBJECT_URI,
          entries: [{ ...session, expiration: session.expiration.toISOString() }],
          secrets: signedSecrets,
        },
      },
    }
    const stsOtherSpec = {
      name: 'sts-other',
      expectSuccess: false,
      auth: 'sts',
      session,
      secrets: signedSecrets,
      spec: {
        kind: 'sts',
        config: {
          region: REGION,
          endpoint: ENDPOINT,
          remote: OTHER_URI,
          entries: [{ ...session, expiration: session.expiration.toISOString() }],
          secrets: signedSecrets,
        },
      },
    }
    const renewalSql =
      'SELECT CASE WHEN count(*) = 100000 AND sum("Total Vehicles Involved")::BIGINT = 189055 ' +
      "THEN 1 ELSE error('unexpected renewal result') END " +
      "FROM read_parquet('remote/traffic.parquet')"
    // Stream the same column read by renewalSql so the first batch reads the
    // private file while the cursor keeps the query open for many batches.
    const streamSql =
      'SELECT "Total Vehicles Involved" FROM read_parquet(\'remote/traffic.parquet\')'
    // The first grant is deliberately stale: an expired URL or a mismatched
    // secret. Renewal before the query is required for the query to succeed.
    const staleSession = {
      ...session,
      secretAccessKey: session.secretAccessKey.split('').reverse().join(''),
    }
    const presignedRotationTrial = (name, urls, phases) => ({
      name,
      auth: 'presigned',
      secrets: urlSecrets(urls),
      presignedSignatures: urls.map(signature),
      rotation: {
        kind: 'presigned',
        ttlMs: GRANT_TTL_MS,
        sql: renewalSql,
        entries: urls.map((url) => ({ url })),
        phases,
      },
    })
    const stsRotationTrial = (name, sessions, phases) => ({
      name,
      auth: 'sts',
      sessions,
      secrets: sessionSecrets(sessions),
      rotation: {
        kind: 'sts',
        ttlMs: GRANT_TTL_MS,
        sql: renewalSql,
        region: REGION,
        endpoint: ENDPOINT,
        remote: OBJECT_URI,
        entries: sessions,
        phases,
      },
    })
    const presignedStreamRotationTrial = (name, urls, phases) => ({
      name,
      auth: 'presigned',
      secrets: urlSecrets(urls),
      presignedSignatures: urls.map(signature),
      rotation: {
        kind: 'presigned',
        ttlMs: GRANT_TTL_MS,
        sql: renewalSql,
        streamSql,
        openStream: true,
        entries: urls.map((url) => ({ url })),
        phases,
      },
    })
    const stsStreamRotationTrial = (name, sessions, phases) => ({
      name,
      auth: 'sts',
      sessions,
      secrets: sessionSecrets(sessions),
      rotation: {
        kind: 'sts',
        ttlMs: GRANT_TTL_MS,
        sql: renewalSql,
        streamSql,
        openStream: true,
        region: REGION,
        endpoint: ENDPOINT,
        remote: OBJECT_URI,
        entries: sessions,
        phases,
      },
    })
    const presignedRenewalSpec = presignedRotationTrial(
      'presigned-renewal',
      [expiredGetUrl, presignedGetUrl2],
      [{ advanceMs: ADVANCE_MS, expectSuccess: true }]
    )
    const stsRenewalSpec = stsRotationTrial(
      'sts-renewal',
      [staleSession, session2],
      [{ advanceMs: ADVANCE_MS, expectSuccess: true }]
    )
    // Two successful operations on the same engine and alias across a refresh:
    // the second query must hit the network with the renewed signature/keys.
    const presignedRefreshSpec = presignedRotationTrial(
      'presigned-refresh',
      [presignedGetUrl, presignedGetUrl2],
      [{ expectSuccess: true }, { advanceMs: ADVANCE_MS, expectSuccess: true }]
    )
    const stsRefreshSpec = stsRotationTrial(
      'sts-refresh',
      [session, session2],
      [{ expectSuccess: true }, { advanceMs: ADVANCE_MS, expectSuccess: true }]
    )
    // A denied refreshed grant must not serve bytes cached by the earlier
    // successful operation; recovery uses the next valid grant.
    const presignedRevokedSpec = presignedRotationTrial(
      'presigned-revoked',
      [presignedGetUrl, expiredGetUrl, presignedGetUrl3],
      [
        { expectSuccess: true },
        { advanceMs: ADVANCE_MS, expectSuccess: false },
        { advanceMs: ADVANCE_MS, expectSuccess: true },
      ]
    )
    const stsRevokedSpec = stsRotationTrial(
      'sts-revoked',
      [session, deniedSession, session2],
      [
        { expectSuccess: true },
        { advanceMs: ADVANCE_MS, expectSuccess: false },
        { advanceMs: ADVANCE_MS, expectSuccess: true },
      ]
    )
    // An open stream keeps a query in flight across grant rotation. The new
    // connection must still use the renewed grant, and the old stream must not
    // silently deliver further rows.
    const openStreamRenewalPhases = [
      { action: 'stream-open' },
      {
        action: 'query',
        connection: 'B',
        advanceMs: ADVANCE_MS,
        expectSuccess: true,
        requireReads: true,
      },
      { action: 'stream-next' },
      { action: 'stream-close' },
      { action: 'query', connection: 'A', expectSuccess: true },
    ]
    const presignedOpenStreamRenewalSpec = presignedStreamRotationTrial(
      'open-stream-presigned-renewal',
      [presignedGetUrl, presignedGetUrl2],
      openStreamRenewalPhases
    )
    const stsOpenStreamRenewalSpec = stsStreamRotationTrial(
      'open-stream-sts-renewal',
      [session, session2],
      openStreamRenewalPhases
    )
    // Revocation with an open stream must not serve cached rows to the new
    // connection, and both connections must recover after a valid grant returns.
    const openStreamRevokedPhases = [
      { action: 'stream-open' },
      { action: 'query', connection: 'B', advanceMs: ADVANCE_MS, expectSuccess: false },
      { action: 'stream-next' },
      { action: 'stream-close' },
      {
        action: 'query',
        connection: 'A',
        advanceMs: ADVANCE_MS,
        expectSuccess: true,
        requireReads: true,
      },
      {
        action: 'query',
        connection: 'B',
        advanceMs: ADVANCE_MS,
        expectSuccess: true,
        requireReads: true,
      },
    ]
    const presignedOpenStreamRevokedSpec = presignedStreamRotationTrial(
      'open-stream-presigned-revoked',
      [presignedGetUrl, expiredGetUrl, presignedGetUrl3, presignedGetUrl2],
      openStreamRevokedPhases
    )
    const stsOpenStreamRevokedSpec = stsStreamRotationTrial(
      'open-stream-sts-revoked',
      [session, deniedSession, session2, session3],
      openStreamRevokedPhases
    )
    const trials = [
      anonymousSpec,
      expiredSpec,
      presignedSpec,
      presignedAsyncSpec,
      stsTargetSpec,
      stsOtherSpec,
      presignedRenewalSpec,
      stsRenewalSpec,
      presignedRefreshSpec,
      stsRefreshSpec,
      presignedRevokedSpec,
      stsRevokedSpec,
      presignedOpenStreamRenewalSpec,
      stsOpenStreamRenewalSpec,
      presignedOpenStreamRevokedSpec,
      stsOpenStreamRevokedSpec,
    ]
    const filterTokens = (process.env.DUCKDB_PRIVATE_S3_TRIALS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
    for (const token of filterTokens) {
      const prefix = token.endsWith('*') ? token.slice(0, -1) : null
      const matched = trials.some((trial) =>
        prefix !== null ? trial.name.startsWith(prefix) : trial.name === token
      )
      if (!matched) throw Error('Unknown DUCKDB_PRIVATE_S3_TRIALS entry: ' + token)
    }
    const selectedTrials = filterTokens.length
      ? trials.filter((trial) =>
          filterTokens.some((token) =>
            token.endsWith('*') ? trial.name.startsWith(token.slice(0, -1)) : trial.name === token
          )
        )
      : trials
    assert(selectedTrials.length > 0, 'no private S3 trials selected')
    let passed = 0
    for (const browserName of browserNames) {
      const browser = await TYPES[browserName].launch()
      console.log('Testing', browserName, browser.version())
      try {
        for (const trial of selectedTrials) {
          try {
            const extra = await runTrial({ browser, site, trial })
            let summary = null
            if (trial.rotation) {
              summary = trial.rotation.openStream
                ? verifyOpenStreamRotation(extra, trial, site)
                : verifyRotation(extra, trial, site)
              assertPage(extra, site)
            } else {
              const { result } = extra
              assertCommon(result, extra, site, trial.expectSuccess)
              if (trial.expectSuccess) {
                const payload = responseReads({
                  reads: extra.reads,
                  expectedPath: OBJECT_PATH,
                  origin: site.origin,
                })
                summary = verifyPartialReads(payload, {
                  presigned: trial.auth === 'presigned',
                })
                assert(result.providerCalls >= 1 || trial.spec.kind === 'presigned')
              } else if (trial.name === 'sts-other') {
                const payload = responseReads({
                  reads: extra.reads,
                  expectedPath: OTHER_PATH,
                  origin: site.origin,
                })
                assert(payload.length >= 1, 'expected a signed request to the forbidden object')
                assert(
                  payload.some((read) => read.status === 403),
                  'expected 403 for forbidden object'
                )
                assert(!payload.some((read) => read.status === 200 || read.status === 206))
                for (const read of payload) {
                  assert.equal(read.signed, true)
                  assert.equal(read.token, true)
                  assert.equal(read.tokenMatches, true)
                  assert.equal(read.accessKeyMatches, true)
                  assert.equal(read.presigned, false)
                }
              } else {
                const payload = responseReads({
                  reads: extra.reads,
                  expectedPath: OBJECT_PATH,
                  origin: site.origin,
                })
                assert(
                  payload.some((read) => read.status === 403),
                  'expected denial from store'
                )
                assert(!payload.some((read) => read.status === 200 || read.status === 206))
                for (const read of payload) {
                  assert.equal(read.method, 'GET', 'presigned path must only issue GET')
                  assert.equal(read.signed, false)
                  assert.equal(read.token, false)
                  if (trial.name === 'expired') assert.equal(read.presigned, true)
                  else assert.equal(read.presigned, false)
                }
              }
            }
            logTrial(browserName, trial, extra, summary)
            passed++
          } catch (error) {
            const safe = redact(error?.message ?? String(error), trial.secrets ?? [])
            const wrapped = new Error(browserName + '/' + trial.name + ': ' + safe)
            wrapped.cause = error
            throw wrapped
          }
        }
      } finally {
        await browser.close()
      }
    }
    console.log(`PASS: ${passed} scenarios across ${browserNames.join(', ')}`)
  } finally {
    setup?.close()
    await store?.close()
    site.close()
  }
}

main().catch((error) => {
  console.error(redact(error?.stack ?? error?.message ?? error))
  process.exitCode = 1
})
