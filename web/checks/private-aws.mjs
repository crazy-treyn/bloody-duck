// Opt-in maintainer check for a private AWS S3 Parquet object, stdin JSON only:
// {"url":"https://...","expectedRows?":N,"origin?":"http://127.0.0.1:PORT"} or
// {"uri":"s3://bucket/key","region":"...","credentials":{accessKeyId,secretAccessKey,
//  sessionToken,expiration:ISO8601},"expectedRows?":N,"origin?"}. Default origin
// http://127.0.0.1:4173; DUCKDB_WEB_SITE overrides the site. Bucket CORS must allow
// that origin (or *) with GET/HEAD, Range and signed headers exposing Content-Range.
// Standard, China and AWS European Sovereign Cloud S3 endpoints are accepted. From
// web/: node checks/private-aws.mjs < input.json. Keep signed URLs and temporary
// credentials out of commands, logs and committed files.
import { chromium } from 'playwright'
import { fileURLToPath } from 'node:url'
import { privateFiles, privateS3Domain as s3Domain } from '../host/private.mjs'
import { serve } from './server.mjs'

export const DEFAULT_ORIGIN = 'http://127.0.0.1:4173'
const MAX_INPUT = 64 * 1024
const REGION = /^(?:[a-z]{2}|eusc)(?:-[a-z]+)+-[1-9]\d*$/
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const FORBIDDEN_BUCKET = [
  /\.\.|\.-|-\./,
  /^\d{1,3}(?:\.\d{1,3}){3}$/,
  /^(?:xn--|sthree-|amzn-s3-demo-)/,
  /(?:-s3alias|--ol-s3|--x-s3|--table-s3)$/,
]
const SAFE_PATH = /^\/[A-Za-z0-9._~!$&()*+=:@%/-]+$/
const UNSIGNED = /[\x00-\x20\x7f]/
const PRINTABLE = /^[\x21-\x7e]+$/
const HOST_DOMAINS = ['amazonaws.com.cn', 'amazonaws.eu', 'amazonaws.com']
const ALLOWED_INPUT_FIELDS = ['url', 'region', 'uri', 'credentials', 'expectedRows', 'origin']
const CREDENTIAL_FIELDS = ['accessKeyId', 'secretAccessKey', 'sessionToken', 'expiration']
const REQUIRED_PARAMS =
  'X-Amz-Algorithm X-Amz-Credential X-Amz-Date X-Amz-Expires X-Amz-SignedHeaders X-Amz-Signature'.split(' ')
const RESPONSE_PARAMS = new Set(
  'response-cache-control response-content-disposition response-content-encoding response-content-language response-content-type response-expires'.split(
    ' '
  )
)
const LOCAL_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/
const QUERY_CHECKS = {
  'X-Amz-Security-Token': (value) =>
    ensure(
      Boolean(value) && value.length <= 8192 && !UNSIGNED.test(value),
      'Invalid presigned URL security token'
    ),
  'X-Amz-Content-Sha256': (value) =>
    ensure(
      value === 'UNSIGNED-PAYLOAD' || /^[0-9a-f]{64}$/.test(value),
      'Invalid presigned URL content SHA-256'
    ),
  'x-id': (value) => ensure(value === 'GetObject', 'Presigned URL x-id must be GetObject'),
  'x-amz-checksum-mode': (value) => ensure(value === 'ENABLED', 'Invalid presigned URL checksum mode'),
  versionId: (value) => ensure(/^[\x21-\x7e]{1,1024}$/.test(value), 'Invalid presigned URL versionId'),
}
class SafeError extends Error {}
const fail = (message) => {
  throw new SafeError(message)
}
const ensure = (condition, message) => condition || fail(message)
const plain = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const tryUrl = (value) => (typeof value === 'string' && URL.canParse(value) ? new URL(value) : null)

function tryDecode(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

function validatePrivateFiles(options, message) {
  try {
    privateFiles(options)
  } catch {
    fail(message)
  }
}

function parseOrigin(value) {
  if (value === undefined) return { origin: DEFAULT_ORIGIN, port: 4173 }
  const url = tryUrl(value)
  ensure(
    url && value.length <= 100 && LOCAL_ORIGIN.test(value) && url.origin === value && Number(url.port) > 0,
    'Origin must be a canonical localhost HTTP origin with an explicit port'
  )
  return { origin: value, port: Number(url.port) }
}

function parseExpected(value) {
  if (value === undefined) return null
  ensure(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    'expectedRows must be a non-negative safe integer'
  )
  return value
}

function validBucket(value) {
  return (
    typeof value === 'string' &&
    BUCKET.test(value) &&
    !FORBIDDEN_BUCKET.some((pattern) => pattern.test(value))
  )
}

function validUrlPath(path) {
  if (!SAFE_PATH.test(path) || path.length < 2 || path.endsWith('/') || path.includes('//')) return false
  const decoded = tryDecode(path)
  if (decoded === null || /[\x00-\x1f\x7f\\]/.test(decoded)) return false
  return !decoded.split('/').some((part) => part === '.' || part === '..')
}

function validDateGroups(groups) {
  const [year, month, day, hour, minute, second] = groups
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  return date.toISOString() === `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`
}

function validAmzDate(value) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value ?? '')
  return Boolean(match && validDateGroups(match.slice(1)))
}

function parseExpiration(value) {
  if (typeof value !== 'string') return NaN
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value)
  if (!match || !validDateGroups(match.slice(1, 7))) return NaN
  if (match[7] !== 'Z' && (Number(match[9]) > 23 || Number(match[10]) > 59)) return NaN
  return Date.parse(value)
}

function parseCredentials(value) {
  ensure(
    plain(value) &&
      Object.keys(value).length === CREDENTIAL_FIELDS.length &&
      CREDENTIAL_FIELDS.every((field) => Object.hasOwn(value, field)),
    'Credentials need exactly accessKeyId, secretAccessKey, sessionToken and expiration'
  )
  const { accessKeyId, secretAccessKey, sessionToken, expiration } = value
  const printable = (text, max) =>
    typeof text === 'string' && text.length > 0 && text.length <= max && PRINTABLE.test(text)
  ensure(
    printable(accessKeyId, 128) && printable(secretAccessKey, 256) && printable(sessionToken, 8192),
    'Invalid S3 credential fields'
  )
  const time = parseExpiration(expiration)
  ensure(Number.isFinite(time), 'Invalid S3 credential expiration')
  ensure(time > Date.now(), 'S3 credentials are expired')
  return { accessKeyId, secretAccessKey, sessionToken, expiration }
}

function parseS3Host(host) {
  const domain = HOST_DOMAINS.find((candidate) => host.endsWith('.' + candidate))
  ensure(domain, 'Presigned URL must use an Amazon S3 endpoint')
  const match = /^(?:([^.]+)\.)?s3(?:[.-]([^.]+))?$/.exec(host.slice(0, -domain.length - 1))
  ensure(match, 'Invalid Amazon S3 presigned URL host')
  const [, bucket = null, hostRegion = null] = match
  ensure(
    (!hostRegion || REGION.test(hostRegion)) && (!bucket || validBucket(bucket)),
    'Invalid Amazon S3 presigned URL host'
  )
  ensure(
    s3Domain(hostRegion ?? 'us-east-1') === domain,
    'Presigned URL endpoint does not match its region partition'
  )
  return { pathStyle: !bucket, bucket, hostRegion, domain }
}

function validateObjectLocation(url, host) {
  ensure(validUrlPath(url.pathname), 'Invalid presigned URL object path')
  if (!host.pathStyle) return
  const slash = url.pathname.indexOf('/', 1)
  ensure(slash >= 0, 'Invalid presigned URL object path')
  ensure(validBucket(url.pathname.slice(1, slash)), 'Invalid presigned URL bucket')
}

function validateQueryParam(name, value) {
  if (REQUIRED_PARAMS.includes(name)) return
  if (RESPONSE_PARAMS.has(name)) {
    return ensure(
      Boolean(value) && value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value),
      'Invalid presigned URL response override'
    )
  }
  ensure(Object.hasOwn(QUERY_CHECKS, name), 'Presigned URL contains an unsupported query parameter')
  QUERY_CHECKS[name](value)
}

function parsePresignedQuery(searchParams) {
  const query = new Map()
  for (const [name, value] of searchParams) {
    ensure(!query.has(name), 'Presigned URL contains duplicate query parameters')
    query.set(name, value)
  }
  ensure(
    REQUIRED_PARAMS.every((name) => query.has(name)),
    'Presigned URL needs exactly one SigV4 signed query parameter set'
  )
  for (const [name, value] of query) validateQueryParam(name, value)
  return query
}

function validatePresignedSignature(query, host) {
  ensure(
    query.get('X-Amz-Algorithm') === 'AWS4-HMAC-SHA256',
    'Presigned URL must use AWS Signature Version 4'
  )
  const scope = /^([^/\s]{1,128})\/(\d{8})\/([a-z0-9-]+)\/s3\/aws4_request$/.exec(
    query.get('X-Amz-Credential') ?? ''
  )
  ensure(scope, 'Invalid presigned URL credential scope')
  const credentialRegion = scope[3]
  ensure(
    REGION.test(credentialRegion) && credentialRegion === (host.hostRegion ?? 'us-east-1'),
    'Presigned URL signing region does not match its endpoint'
  )
  const date = query.get('X-Amz-Date')
  ensure(validAmzDate(date) && date.slice(0, 8) === scope[2], 'Invalid presigned URL signing date')
  const expires = query.get('X-Amz-Expires')
  ensure(/^[1-9]\d{0,5}$/.test(expires ?? '') && Number(expires) <= 604800, 'Invalid presigned URL expiry')
  const signedHeaders = (query.get('X-Amz-SignedHeaders') ?? '').split(';')
  ensure(
    signedHeaders.includes('host') &&
      signedHeaders.every((header) => /^[a-z0-9-]+$/.test(header)) &&
      new Set(signedHeaders).size === signedHeaders.length,
    'Invalid presigned URL signed headers'
  )
  ensure(/^[0-9a-f]{64}$/.test(query.get('X-Amz-Signature') ?? ''), 'Invalid presigned URL signature')
}

function parsePresigned(raw, origin, expectedRows) {
  ensure(typeof raw === 'string' && raw.length <= 16384, 'Invalid presigned URL')
  validatePrivateFiles({ presignedFiles: { 'input.parquet': raw } }, 'Invalid presigned URL')
  const url = tryUrl(raw)
  ensure(url && raw === url.href && !url.port, 'Presigned URL must be a canonical direct HTTPS Amazon S3 URL')
  const host = parseS3Host(url.hostname.toLowerCase())
  validateObjectLocation(url, host)
  const query = parsePresignedQuery(url.searchParams)
  validatePresignedSignature(query, host)
  const versionId = query.get('versionId') ?? null
  const objectUrl = url.origin + url.pathname
  const anonymousUrl = new URL(objectUrl)
  if (versionId) anonymousUrl.searchParams.set('versionId', versionId)
  return {
    mode: 'presigned',
    origin,
    expectedRows,
    presignedUrl: url.href,
    anonymousUrl: anonymousUrl.href,
    versionId,
    objectUrls: [objectUrl],
    cspSources: [objectUrl],
    region: null,
    uri: null,
    credentials: null,
  }
}

function parseS3(value, origin, expectedRows) {
  const { region, uri } = value
  ensure(typeof region === 'string' && region.length <= 32 && REGION.test(region), 'Invalid AWS region')
  ensure(typeof uri === 'string' && uri.startsWith('s3://'), 'Invalid S3 URI')
  validatePrivateFiles(
    { remoteFiles: { 'input.parquet': uri }, s3: { region, credentials: async () => value.credentials } },
    'Invalid S3 URI or region'
  )
  const [bucket, ...parts] = uri.slice(5).split('/')
  const key = parts.join('/')
  const credentials = parseCredentials(value.credentials)
  const domain = s3Domain(region)
  const objectUrls = [
    `https://${bucket}.s3.${region}.${domain}/${key}`,
    `https://s3.${region}.${domain}/${bucket}/${key}`,
  ]
  return {
    mode: 's3',
    origin,
    expectedRows,
    presignedUrl: null,
    anonymousUrl: null,
    versionId: null,
    objectUrls,
    cspSources: objectUrls,
    region,
    uri: `s3://${bucket}/${key}`,
    credentials,
  }
}

export function parseInput(text) {
  if (typeof text !== 'string' || text.length > MAX_INPUT) fail('Input JSON must be a small string')
  let value
  try {
    value = JSON.parse(text)
  } catch {
    fail('Expected JSON input on stdin')
  }
  ensure(plain(value), 'Expected a JSON object on stdin')
  ensure(
    Object.keys(value).every((key) => ALLOWED_INPUT_FIELDS.includes(key)),
    'Input contains an unsupported field'
  )
  const { origin, port } = parseOrigin(value.origin)
  const expectedRows = parseExpected(value.expectedRows)
  const has = (key) => Object.hasOwn(value, key)
  if (has('url')) {
    ensure(!['region', 'uri', 'credentials'].some(has), 'Input must use exactly one S3 access method')
    return { ...parsePresigned(value.url, origin, expectedRows), port }
  }
  ensure(['region', 'uri', 'credentials'].every(has), 'Input needs url, or region, uri and credentials')
  return { ...parseS3(value, origin, expectedRows), port }
}

async function readStdin() {
  ensure(!process.stdin.isTTY, 'Pipe JSON input on stdin')
  let text = ''
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    ensure(bytes <= MAX_INPUT, 'Input JSON is too large')
    text += chunk.toString('utf8')
  }
  return text
}

function debugEnabled() {
  return Boolean(process.env.PWDEBUG || process.env.DEBUG || process.env.NODE_DEBUG)
}

function isStaticRequest(site, input, url, method) {
  if (url.origin !== input.origin || !['GET', 'HEAD'].includes(method) || url.search || url.hash) {
    return false
  }
  const name = tryDecode(url.pathname.slice(1))
  return name !== null && site.files.has(name)
}

function objectAllowed(input, url, method) {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) return false
  if (input.mode === 'presigned') return method !== 'HEAD' && url.href === input.presignedUrl
  return !url.search && input.objectUrls.includes(url.origin + url.pathname)
}

function allowedRequest(site, input, url, method) {
  return (
    url.protocol === 'data:' ||
    url.protocol === 'about:' ||
    isStaticRequest(site, input, url, method) ||
    objectAllowed(input, url, method)
  )
}

function parseRange(value) {
  const match = typeof value === 'string' ? /^bytes=(\d+)-(\d*)$/.exec(value.trim()) : null
  if (!match) return null
  const start = Number(match[1])
  const end = match[2] === '' ? null : Number(match[2])
  if (!Number.isSafeInteger(start) || (end !== null && (!Number.isSafeInteger(end) || end < start))) {
    return null
  }
  return { start, end }
}

function authorizedObjectRequest(input, url, headers) {
  if (input.mode === 'presigned') return url.href === input.presignedUrl
  const credential = 'AWS4-HMAC-SHA256 Credential=' + input.credentials.accessKeyId + '/'
  return (
    typeof headers.authorization === 'string' &&
    headers.authorization.startsWith(credential) &&
    headers['x-amz-security-token'] === input.credentials.sessionToken &&
    typeof headers['x-amz-date'] === 'string' &&
    /^\d{8}T\d{6}Z$/.test(headers['x-amz-date'])
  )
}

function validContentRange(headers, range) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range'] ?? '')
  if (!match) return false
  const [start, end, size] = match.slice(1).map(Number)
  const length = Number(headers['content-length'])
  if (![start, end, size, length].every(Number.isSafeInteger)) return false
  if (start !== range.start || end < start || end >= size) return false
  const expectedEnd = range.end === null ? size - 1 : Math.min(range.end, size - 1)
  return end === expectedEnd && length === end - start + 1
}

function classifyResponse(site, input, response) {
  const request = response.request()
  const url = tryUrl(request.url())
  if (!url) return null
  const method = request.method()
  const status = response.status()
  if (url.protocol === 'data:' || url.protocol === 'about:') return {}
  if (url.origin === input.origin) {
    return isStaticRequest(site, input, url, method) && status < 400 ? {} : null
  }
  if (!objectAllowed(input, url, method) || request.redirectedFrom()) return null
  const headers = response.headers()
  const cors = headers['access-control-allow-origin']
  if (cors !== input.origin && cors !== '*') return null
  if (method === 'OPTIONS') return [200, 204].includes(status) ? {} : null
  const requestHeaders = request.headers()
  const range = parseRange(requestHeaders.range)
  const fetchMode = requestHeaders['sec-fetch-mode']
  if (
    !authorizedObjectRequest(input, url, requestHeaders) ||
    (fetchMode && fetchMode !== 'cors') ||
    !range ||
    (method === 'GET' && range.end === null)
  ) {
    return null
  }
  if (method === 'HEAD' && status === 200) {
    return { method, objectUrl: url.origin + url.pathname }
  }
  if (status !== 206 || !validContentRange(headers, range)) return null
  return { method, objectUrl: url.origin + url.pathname }
}

async function checkAnonymous(objectUrl) {
  const url = tryUrl(objectUrl)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) {
    fail('Invalid observed object URL')
  }
  const params = [...url.searchParams]
  if (params.length > 1 || params.some(([name]) => name !== 'versionId')) {
    fail('Invalid observed object URL')
  }
  const response = await fetch(url, {
    headers: { Range: 'bytes=0-0' },
    redirect: 'manual',
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(20000),
  }).catch(() => fail('Anonymous ranged object check failed'))
  try {
    const { status } = response
    if (status >= 300 && status < 400) fail('Anonymous ranged object request was redirected')
    if (status >= 200 && status < 300) fail('Object is publicly readable (anonymous ranged GET succeeded)')
    if (status !== 403) fail('Anonymous ranged object request did not return HTTP 403')
  } finally {
    await response.body?.cancel().catch(() => {})
  }
}

async function browserQuery(input) {
  const { attach, loadApplication } = await import('./engine.js')
  const app = await loadApplication('./checks.wasm')
  const state = app.verify_open()
  if (!state) throw Error('fixture')
  const withBuffer = (size, run) => {
    const ptr = app.blood_alloc(size, 16) >>> 0
    if (!ptr) throw Error('fixture')
    try {
      return run(ptr)
    } finally {
      app.blood_free(ptr, size)
    }
  }
  const s3 = {
    region: input.region,
    credentials: async () => ({
      ...input.credentials,
      expiration: new Date(input.credentials.expiration),
    }),
  }
  const options =
    input.presignedUrl !== null
      ? { extensions: ['parquet'], presignedFiles: { 'input.parquet': input.presignedUrl } }
      : { extensions: ['parquet'], remoteFiles: { 'input.parquet': input.uri }, s3 }
  let host
  try {
    host = await attach(app, state, options)
    await host.drain()
    const sql = new TextEncoder().encode("querySELECT count(*) FROM read_parquet('remote/input.parquet')")
    withBuffer(sql.length, (ptr) => {
      new Uint8Array(app.memory.buffer, ptr, sql.length).set(sql)
      if (!app.verify_submit(state, ptr, 5, ptr + 5, sql.length - 5)) throw Error('fixture')
    })
    await host.drain()
    const status = withBuffer(16384, (out) => {
      const length = app.verify_status(state, out, 16384)
      return new TextDecoder().decode(new Uint8Array(app.memory.buffer, out, length))
    })
    if (status !== 'result') throw Error('query')
    const count = BigInt(app.verify_result(state))
    return count >= 0n && (input.expectedRows === null || count === BigInt(input.expectedRows))
  } finally {
    await host?.close().catch(() => {})
    app.verify_close(state)
  }
}

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('timeout')), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function verifyInBrowser(site, browser, input) {
  const contextOptions = { serviceWorkers: 'block', acceptDownloads: false, permissions: [] }
  const context = await browser.newContext(contextOptions)
  const unexpected = new Set()
  let responseError = false
  const reads = []
  let observedObjectUrl = null
  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = tryUrl(request.url())
    if (url && allowedRequest(site, input, url, request.method())) {
      await route.continue().catch(() => {})
      return
    }
    unexpected.add('route')
    await route.abort('blockedbyclient').catch(() => {})
  })
  const page = await context.newPage()
  page.on('request', (request) => {
    const url = tryUrl(request.url())
    if (!url || !allowedRequest(site, input, url, request.method())) unexpected.add('request')
  })
  page.on('requestfailed', () => unexpected.add('failed'))
  page.on('pageerror', () => unexpected.add('page'))
  page.on('console', (message) => message.type() === 'error' && unexpected.add('console'))
  page.on('response', (response) => {
    try {
      const read = classifyResponse(site, input, response)
      if (!read) {
        responseError = true
        return
      }
      if (!read.method) return
      reads.push(read.method)
      observedObjectUrl = read.objectUrl
    } catch {
      responseError = true
    }
  })
  await page.addInitScript(() => {
    globalThis.__privateS3CspViolations = 0
    document.addEventListener('securitypolicyviolation', () => globalThis.__privateS3CspViolations++)
  })
  await page.goto(input.origin + '/blank.html', { waitUntil: 'load' })
  let matched
  try {
    matched = await withTimeout(page.evaluate(browserQuery, input), 120000)
  } catch {
    fail('Browser Parquet read failed. Check grant expiry, the bucket region and CORS for ranged reads.')
  }
  if (matched !== true) fail('Parquet row count did not match expectedRows')
  const cspViolations = await page.evaluate(() => globalThis.__privateS3CspViolations)
  if (unexpected.size || cspViolations !== 0) fail('Browser made an unexpected, blocked or failed request')
  if (responseError || !reads.includes('GET') || !observedObjectUrl) {
    fail('Object did not return signed HTTP 206 CORS range reads in the browser')
  }
  const urlMatches =
    input.mode === 'presigned'
      ? observedObjectUrl === input.objectUrls[0]
      : input.objectUrls.includes(observedObjectUrl)
  ensure(urlMatches, 'Browser read a different object URL than validated')
  await checkAnonymous(input.mode === 'presigned' ? input.anonymousUrl : observedObjectUrl)
  console.log('PASS: private S3 ' + input.mode + ' read verified in Chromium')
}

async function main() {
  ensure(process.argv.length <= 2, 'No command-line arguments are accepted; pipe JSON input on stdin')
  ensure(!debugEnabled(), 'Disable Playwright debugging or tracing before verifying private S3 access')
  const input = parseInput(await readStdin())
  let site
  let browser
  try {
    const root = process.env.DUCKDB_WEB_SITE
    site = await serve({ fixtures: true, root, port: input.port, objects: input.cspSources })
    browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'] })
    await verifyInBrowser(site, browser, input)
  } finally {
    await browser?.close().catch(() => {})
    site?.close()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof SafeError ? error.message : 'Private AWS verification failed')
    process.exitCode = 1
  })
}
