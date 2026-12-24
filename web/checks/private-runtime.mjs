import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PRIVATE_URL_PREFIX as GRANT_URL_PREFIX } from '../host/grants.mjs'
import { privateFiles } from '../host/private.mjs'
import { PRIVATE_URL_PREFIX, installPrivateRuntime } from '../host/private-runtime.mjs'

const FileFlags = {
  FILE_FLAGS_READ: 1,
  FILE_FLAGS_WRITE: 2,
  FILE_FLAGS_DIRECT_IO: 4,
  FILE_FLAGS_FILE_CREATE: 8,
  FILE_FLAGS_FILE_CREATE_NEW: 16,
  FILE_FLAGS_APPEND: 32,
  FILE_FLAGS_PRIVATE: 64,
  FILE_FLAGS_NULL_IF_NOT_EXISTS: 128,
  FILE_FLAGS_PARALLEL_ACCESS: 256,
  FILE_FLAGS_EXCLUSIVE_CREATE: 512,
  FILE_FLAGS_NULL_IF_EXISTS: 1024,
}
const P1 = 'remote/a.parquet'
const P2 = 'remote/b.parquet'
const URL1 = 'https://store.test/private/a.parquet?X-Amz-Signature=AAA111'
const URL2 = 'https://store.test/private/a.parquet?X-Amz-Signature=BBB222'
const S3_URL = 's3://bucket/private/b.parquet'
const S3_PATH_URL = 'https://127.0.0.1:9000/bucket/private/b.parquet'
const S3_VIRTUAL_URL = 'https://bucket.s3.us-west-2.amazonaws.com/private/b.parquet'
const TEN = new Uint8Array(10).map((_, i) => i + 1)
const SENSITIVE = [
  'store.test',
  'AAA111',
  'BBB222',
  '127.0.0.1:9000',
  's3.us-west-2.amazonaws.com',
  'bucket',
  'private/b.parquet',
  'AKIDTEST',
  'SECRETTEST',
  'TOKENTEST',
  'X-Amz',
]

class FakeXHR {
  constructor() {
    this.method = ''
    this.url = ''
    this.headers = {}
    this.status = 0
    this.response = new ArrayBuffer(0)
    this.responseHeaders = {}
    this.responseURL = ''
  }
  open(method, url, async) {
    assert.equal(async, false)
    this.method = method
    this.url = url
  }
  setRequestHeader(name, value) {
    this.headers[name.toLowerCase()] = value
  }
  getResponseHeader(name) {
    const value = this.responseHeaders[name.toLowerCase()]
    return value === undefined ? null : String(value)
  }
  send(body) {
    this.body = body
    const result = FakeXHR.handler(this) || { status: 500 }
    this.status = result.status
    this.responseHeaders = result.headers || {}
    this.responseURL = 'responseURL' in result ? result.responseURL : this.url
    const bytes = result.body ?? new Uint8Array(0)
    this.response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  }
}
FakeXHR.handler = () => ({ status: 500 })

function fakeMod() {
  let next = 16
  return {
    _malloc(size) {
      const ptr = next
      next += Math.max(8, size)
      return ptr
    },
    HEAPU8: new Uint8Array(1024),
    HEAPF64: new Float64Array(64),
  }
}

function rawFile(id, path, url = PRIVATE_URL_PREFIX + path, protocol = 4) {
  return {
    cacheEpoch: 1,
    fileId: id,
    fileName: path,
    dataUrl: url,
    dataProtocol: protocol,
    blob: null,
  }
}

function session(now, extra = {}) {
  return {
    region: 'us-east-1',
    endpoint: 'https://127.0.0.1:9000',
    accessKeyId: 'AKIDTEST',
    secretAccessKey: 'SECRETTEST',
    sessionToken: 'TOKENTEST',
    expiration: new Date(now + 60_000),
    ...extra,
  }
}

function setup(raw = {}, options = {}) {
  const calls = []
  const helperCalls = []
  const originalGetFileInfo = function getFileInfo(mod, id) {
    calls.push(['baseGetFileInfo', id])
    return raw[id] || null
  }
  const runtime = {
    getFileInfo: originalGetFileInfo,
    openFile(mod, id, flags) {
      calls.push(['baseOpenFile', id, flags])
      return 123
    },
    readFile(mod, id, buf, bytes, location) {
      calls.push(['baseReadFile', id, buf, bytes, location])
      return 7
    },
    writeFile(mod, id, buf, bytes, location) {
      calls.push(['baseWriteFile', id, buf, bytes, location])
      return 9
    },
    truncateFile(mod, id, size) {
      calls.push(['baseTruncateFile', id, size])
      return 5
    },
  }
  let clock = 1_000_000
  const getHTTPUrl =
    options.getHTTPUrl ??
    ((config, url) => {
      const match = /^s3:\/\/([^/]+)(\/.*)$/.exec(url)
      assert(match, 'test S3 URL')
      return config.endpoint.startsWith('https://')
        ? config.endpoint + '/' + match[1] + match[2]
        : 'https://' + match[1] + '.' + config.endpoint + match[2]
    })
  const addS3Headers =
    options.addS3Headers ??
    ((xhr, config, url, method) => {
      helperCalls.push({
        config: { ...config },
        url,
        method,
      })
      xhr.setRequestHeader('authorization', 'AWS4-HMAC-SHA256 Credential=' + config.accessKeyId + '/test')
      xhr.setRequestHeader('x-amz-security-token', config.sessionToken)
      xhr.setRequestHeader('x-amz-date', 'test')
      xhr.setRequestHeader('x-amz-content-sha256', 'test')
    })
  const controller = installPrivateRuntime({
    runtime,
    FileFlags,
    addS3Headers,
    getHTTPUrl,
    createXHR: () => new FakeXHR(),
    now: () => clock,
  })
  return {
    runtime,
    controller,
    calls,
    helperCalls,
    raw,
    originalGetFileInfo,
    mod: fakeMod(),
    now: () => clock,
    advance(ms) {
      clock += ms
    },
  }
}

function throwsSafe(fn, pattern) {
  let error
  try {
    fn()
  } catch (caught) {
    error = caught
  }
  assert(error instanceof Error, 'Expected a thrown Error')
  assert.equal(error.cause, undefined)
  const text = String(error.message) + '\n' + String(error.stack)
  for (const value of SENSITIVE) {
    assert(!text.includes(value), 'Sensitive value leaked in error: ' + value)
  }
  if (pattern) assert.match(error.message, pattern)
  return error
}

function rangeResponse(range, total, bytes, extra = {}) {
  const match = /^bytes=(\d+)-(\d+)$/.exec(range || '')
  assert(match, 'test range syntax')
  const first = Number(match[1])
  const last = Number(match[2])
  return {
    status: 206,
    headers: {
      'content-range': `bytes ${first}-${last}/${total}`,
      'content-length': String(last - first + 1),
      ...extra,
    },
    body: bytes.subarray(first, last + 1),
  }
}

test('private aliases keep raw upstream info, rotate fresh views and fail closed', () => {
  const t = setup({
    1: rawFile(1, P1),
    3: rawFile(3, P1, 'https://other.test/a.parquet'),
    4: rawFile(4, 'other/a.parquet', PRIVATE_URL_PREFIX + 'other/a.parquet'),
  })
  t.controller.setGrant({
    presigned: [{ path: P1, url: URL1 }],
    objects: [],
    session: null,
  })
  assert.deepEqual(t.controller.paths(), [P1])

  // Methods we do not override keep seeing only the virtual alias. They never
  // receive the signed URL or credentials through getFileInfo.
  assert.equal(t.runtime.getFileInfo, t.originalGetFileInfo)
  const raw = t.runtime.getFileInfo(t.mod, 1)
  assert.equal(raw, t.raw[1])
  assert.equal(raw.dataUrl, PRIVATE_URL_PREFIX + P1)
  assert.ok(!('s3Config' in raw))
  assert(!JSON.stringify(raw).includes('AAA111'))

  // Only the virtual fileName/dataUrl pair is treated as a private alias.
  t.runtime.openFile(t.mod, 3, FileFlags.FILE_FLAGS_READ)
  t.runtime.openFile(t.mod, 4, FileFlags.FILE_FLAGS_READ)
  assert.deepEqual(
    t.calls.filter((call) => call[0] === 'baseOpenFile').map((call) => call[1]),
    [3, 4]
  )

  const requests = []
  FakeXHR.handler = (xhr) => {
    requests.push({
      method: xhr.method,
      url: xhr.url,
      range: xhr.headers.range,
      authorization: xhr.headers.authorization,
      token: xhr.headers['x-amz-security-token'],
    })
    return rangeResponse(xhr.headers.range, 10, TEN)
  }
  const meta = t.runtime.openFile(t.mod, 1, FileFlags.FILE_FLAGS_READ)
  assert.equal(meta, 16)
  assert.equal(t.mod.HEAPF64[16 / 8], 10)
  assert.equal(t.runtime.readFile(t.mod, 1, 100, 4, 3), 4)
  assert.deepEqual([...t.mod.HEAPU8.slice(100, 104)], [4, 5, 6, 7])
  assert.deepEqual(
    requests.map((request) => [request.method, request.url, request.range]),
    [
      ['GET', URL1, 'bytes=0-0'],
      ['GET', URL1, 'bytes=3-6'],
    ]
  )
  assert(requests.every((request) => request.authorization === undefined))
  assert(requests.every((request) => request.token === undefined))

  t.controller.setGrant({
    presigned: [{ path: P1, url: URL2 }],
    objects: [],
    session: null,
  })
  assert.equal(t.runtime.readFile(t.mod, 1, 100, 4, 3), 4)
  assert.equal(requests.at(-1).url, URL2)

  // A failed rotation keeps the previous grant intact.
  throwsSafe(
    () =>
      t.controller.setGrant({
        presigned: [
          { path: P1, url: URL1 },
          { path: P1, url: URL2 },
        ],
        objects: [],
        session: null,
      }),
    /Duplicate/
  )
  assert.equal(t.runtime.readFile(t.mod, 1, 100, 4, 3), 4)
  assert.equal(requests.at(-1).url, URL2)

  t.controller.setGrant({ presigned: [], objects: [], session: null })
  assert.equal(t.runtime.getFileInfo(t.mod, 1), t.raw[1])
  assert.deepEqual(t.controller.paths(), [])
  const before = requests.length
  throwsSafe(() => t.runtime.openFile(t.mod, 1, FileFlags.FILE_FLAGS_READ), /not available/)
  throwsSafe(() => t.runtime.readFile(t.mod, 1, 100, 4, 3), /not available/)
  assert.equal(requests.length, before)

  // Re-granting a removed path does not revive a stale probe total.
  t.controller.setGrant({
    presigned: [{ path: P1, url: URL1 }],
    objects: [],
    session: null,
  })
  throwsSafe(() => t.runtime.readFile(t.mod, 1, 100, 4, 3), /not open/)
  assert.equal(requests.length, before)
})

test('presigned probes use GET 0-0 and every range response is strict', () => {
  const t = setup({ 1: rawFile(1, P1) })
  t.controller.setGrant({
    presigned: [{ path: P1, url: URL1 }],
    objects: [],
    session: null,
  })
  const requests = []
  const lastModified = 'Wed, 01 Jan 2025 00:00:00 GMT'
  FakeXHR.handler = (xhr) => {
    requests.push({ method: xhr.method, url: xhr.url, headers: { ...xhr.headers } })
    return rangeResponse(xhr.headers.range, 10, TEN, { 'last-modified': lastModified })
  }
  const meta = t.runtime.openFile(t.mod, 1, FileFlags.FILE_FLAGS_READ)
  assert.equal(meta, 16)
  assert.equal(t.mod.HEAPF64[16 / 8], 10)
  assert.equal(t.mod.HEAPF64[16 / 8 + 1], 0)
  assert.equal(t.mod.HEAPF64[16 / 8 + 2], Date.parse(lastModified) / 1000)
  assert.deepEqual(
    requests.map((request) => [request.method, request.url, request.headers.range]),
    [['GET', URL1, 'bytes=0-0']]
  )
  assert.equal(requests[0].headers.authorization, undefined)
  assert.equal(requests[0].headers['x-amz-security-token'], undefined)

  assert.equal(t.runtime.readFile(t.mod, 1, 100, 4, 3), 4)
  assert.deepEqual([...t.mod.HEAPU8.slice(100, 104)], [4, 5, 6, 7])
  assert.equal(requests[1].headers.range, 'bytes=3-6')
  assert.equal(requests[1].headers.authorization, undefined)
  assert.equal(requests[1].headers['x-amz-security-token'], undefined)
  assert(requests.every((request) => request.method === 'GET'))

  for (const [handler, pattern] of [
    [
      () => ({
        status: 200,
        headers: { 'content-range': 'bytes 0-0/10', 'content-length': '1' },
        body: TEN,
      }),
      /HTTP 206/,
    ],
    [() => ({ status: 206, headers: {}, body: TEN.subarray(0, 1) }), /byte range/],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-1/10', 'content-length': '1' },
        body: TEN.subarray(0, 1),
      }),
      /byte range/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-0/10' },
        body: TEN.subarray(0, 1),
      }),
      /invalid length/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-0/10', 'content-length': '2' },
        body: TEN.subarray(0, 1),
      }),
      /invalid length/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-0/10', 'content-length': '1' },
        body: new Uint8Array(),
      }),
      /range body/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-0/10', 'content-length': '1' },
        body: TEN.subarray(0, 2),
      }),
      /range body/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-0/*', 'content-length': '1' },
        body: TEN.subarray(0, 1),
      }),
      /byte range/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-0/0', 'content-length': '1' },
        body: TEN.subarray(0, 1),
      }),
      /byte range/,
    ],
    [
      () => ({
        status: 403,
        headers: { 'content-range': 'bytes 0-0/10', 'content-length': '1' },
        body: TEN.subarray(0, 1),
      }),
      /denied/,
    ],
    [() => ({ status: 401, headers: {}, body: TEN.subarray(0, 1) }), /denied/],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-0/10', 'content-length': '1' },
        body: TEN.subarray(0, 1),
        responseURL: 'https://evil.test/private/a.parquet',
      }),
      /redirected/,
    ],
  ]) {
    FakeXHR.handler = handler
    throwsSafe(() => t.runtime.openFile(t.mod, 1, FileFlags.FILE_FLAGS_READ), pattern)
    throwsSafe(() => t.runtime.readFile(t.mod, 1, 100, 4, 3), /not open/)
  }

  FakeXHR.handler = (xhr) => rangeResponse(xhr.headers.range, 10, TEN)
  assert.ok(t.runtime.openFile(t.mod, 1, FileFlags.FILE_FLAGS_READ))
  const invalidReads = [
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 2-5/10', 'content-length': '4' },
        body: TEN.subarray(2, 6),
      }),
      /byte range/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 3-6/10', 'content-length': '3' },
        body: TEN.subarray(3, 7),
      }),
      /invalid length/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 3-6/10' },
        body: TEN.subarray(3, 7),
      }),
      /invalid length/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 3-6/10', 'content-length': '4' },
        body: TEN.subarray(3, 6),
      }),
      /range body/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 3-6/11', 'content-length': '4' },
        body: TEN.subarray(3, 7),
      }),
      /size changed/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 3-6/*', 'content-length': '4' },
        body: TEN.subarray(3, 7),
      }),
      /byte range/,
    ],
    [
      () => ({
        status: 200,
        headers: { 'content-range': 'bytes 3-6/10', 'content-length': '4' },
        body: TEN.subarray(3, 7),
      }),
      /HTTP 206/,
    ],
    [
      () => ({
        status: 403,
        headers: { 'content-range': 'bytes 3-6/10', 'content-length': '4' },
        body: TEN.subarray(3, 7),
      }),
      /denied/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 3-6/10', 'content-length': '4' },
        body: TEN.subarray(3, 7),
        responseURL: URL1 + '&redirect=1',
      }),
      /redirected/,
    ],
  ]
  for (const [handler, pattern] of invalidReads) {
    t.mod.HEAPU8.fill(0, 100, 104)
    let sent = 0
    FakeXHR.handler = (xhr) => {
      sent++
      return handler(xhr)
    }
    throwsSafe(() => t.runtime.readFile(t.mod, 1, 100, 4, 3), pattern)
    assert.equal(sent, 1, 'failed read must not retry or fall back')
    assert.deepEqual([...t.mod.HEAPU8.slice(100, 104)], [0, 0, 0, 0])
  }

  const noRequest = () => {
    throw Error('unexpected network request')
  }
  FakeXHR.handler = noRequest
  throwsSafe(() => t.runtime.readFile(t.mod, 1, 100, 4, -1), /range is invalid/)
  throwsSafe(() => t.runtime.readFile(t.mod, 1, 100, Number.MAX_SAFE_INTEGER, 2), /range is invalid/)
  throwsSafe(() => t.runtime.readFile(t.mod, 1, 100, 4, 8), /range is invalid/)
  throwsSafe(() => t.runtime.readFile(t.mod, 1, 100, 4, 1.5), /range is invalid/)
  throwsSafe(() => t.runtime.readFile(t.mod, 1, -1, 4, 0), /range is invalid/)
  throwsSafe(() => t.runtime.readFile(t.mod, 1, 1022, 4, 0), /buffer is invalid/)
  assert.equal(t.runtime.readFile(t.mod, 1, 100, 0, 0), 0)

  FakeXHR.handler = (xhr) => rangeResponse(xhr.headers.range, 10, TEN)
  const malloc = t.mod._malloc
  t.mod._malloc = () => 0
  throwsSafe(() => t.runtime.openFile(t.mod, 1, FileFlags.FILE_FLAGS_READ), /metadata allocation failed/)
  t.mod._malloc = malloc
})

test('temporary S3 modes sign HEAD and ranged GET with the current session', () => {
  const t = setup({ 2: rawFile(2, P2) })
  const current = session(t.now())
  t.controller.setGrant({
    presigned: [],
    objects: [{ path: P2, url: S3_URL }],
    session: current,
  })
  const requests = []
  FakeXHR.handler = (xhr) => {
    requests.push({
      method: xhr.method,
      url: xhr.url,
      range: xhr.headers.range,
      headers: { ...xhr.headers },
    })
    if (xhr.method === 'HEAD') {
      return {
        status: 206,
        headers: {
          'content-range': 'bytes 0-9/10',
          'content-length': '10',
          'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
        },
      }
    }
    return rangeResponse(xhr.headers.range, 10, TEN)
  }
  const meta = t.runtime.openFile(t.mod, 2, FileFlags.FILE_FLAGS_READ)
  assert.equal(meta, 16)
  assert.equal(t.mod.HEAPF64[16 / 8], 10)
  assert.equal(t.mod.HEAPF64[16 / 8 + 2], Date.parse('Wed, 01 Jan 2025 00:00:00 GMT') / 1000)
  assert.equal(t.calls.filter((call) => call[0] === 'baseOpenFile' || call[0] === 'baseReadFile').length, 0)
  assert.deepEqual(
    requests.map((request) => [request.method, request.url, request.range]),
    [['HEAD', S3_PATH_URL, 'bytes=0-']]
  )
  assert.match(requests[0].headers.authorization, /AKIDTEST/)
  assert.equal(requests[0].headers['x-amz-security-token'], 'TOKENTEST')
  assert.equal(t.helperCalls[0].method, 'HEAD')
  assert.equal(t.helperCalls[0].url, S3_URL)
  assert.deepEqual(t.helperCalls[0].config, {
    region: 'us-east-1',
    endpoint: 'https://127.0.0.1:9000',
    accessKeyId: 'AKIDTEST',
    secretAccessKey: 'SECRETTEST',
    sessionToken: 'TOKENTEST',
  })

  assert.equal(t.runtime.readFile(t.mod, 2, 50, 8, 0), 8)
  assert.deepEqual([...t.mod.HEAPU8.slice(50, 58)], [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(requests[1].method, 'GET')
  assert.equal(requests[1].url, S3_PATH_URL)
  assert.equal(requests[1].range, 'bytes=0-7')
  assert.equal(requests[1].headers['x-amz-security-token'], 'TOKENTEST')
  assert.equal(t.helperCalls[1].method, 'GET')
  assert.equal(t.helperCalls[1].url, S3_URL)
  assert.equal(t.helperCalls[1].config.accessKeyId, 'AKIDTEST')

  const rotated = session(t.now(), {
    accessKeyId: 'AKIDTWO',
    secretAccessKey: 'SECRETTWO',
    sessionToken: 'TOKENTWO',
    expiration: new Date(t.now() + 120_000),
  })
  t.controller.setGrant({
    presigned: [],
    objects: [{ path: P2, url: S3_URL }],
    session: rotated,
  })
  assert.equal(t.runtime.readFile(t.mod, 2, 50, 4, 2), 4)
  assert.deepEqual([...t.mod.HEAPU8.slice(50, 54)], [3, 4, 5, 6])
  assert.match(requests[2].headers.authorization, /AKIDTWO/)
  assert.equal(requests[2].headers['x-amz-security-token'], 'TOKENTWO')
  const helper = t.helperCalls.at(-1)
  assert.equal(helper.config.accessKeyId, 'AKIDTWO')
  assert.equal(helper.config.secretAccessKey, 'SECRETTWO')
  assert.equal(helper.config.sessionToken, 'TOKENTWO')

  t.advance(120_001)
  const before = requests.length
  throwsSafe(() => t.runtime.openFile(t.mod, 2, FileFlags.FILE_FLAGS_READ), /not available/)
  throwsSafe(() => t.runtime.readFile(t.mod, 2, 50, 4, 0), /not available/)
  assert.equal(requests.length, before)
})

test('S3 HEAD accepts AWS 200 lengths and host-only regional endpoints', () => {
  for (const [region, endpoint, expectedUrl] of [
    ['us-west-2', 's3.us-west-2.amazonaws.com', S3_VIRTUAL_URL],
    [
      'cn-north-1',
      's3.cn-north-1.amazonaws.com.cn',
      'https://bucket.s3.cn-north-1.amazonaws.com.cn/private/b.parquet',
    ],
  ]) {
    const t = setup({ 2: rawFile(2, P2) })
    t.controller.setGrant({
      presigned: [],
      objects: [{ path: P2, url: S3_URL }],
      session: session(t.now(), { region, endpoint }),
    })
    const requests = []
    FakeXHR.handler = (xhr) => {
      requests.push({ method: xhr.method, url: xhr.url, range: xhr.headers.range })
      if (xhr.method === 'HEAD') {
        return { status: 200, headers: { 'content-length': '10' } }
      }
      return rangeResponse(xhr.headers.range, 10, TEN)
    }
    assert.equal(t.runtime.openFile(t.mod, 2, FileFlags.FILE_FLAGS_READ), 16)
    assert.equal(t.mod.HEAPF64[16 / 8], 10)
    assert.equal(t.runtime.readFile(t.mod, 2, 100, 4, 3), 4)
    assert.deepEqual([...t.mod.HEAPU8.slice(100, 104)], [4, 5, 6, 7])
    assert.deepEqual(
      requests.map((request) => [request.method, request.url, request.range]),
      [
        ['HEAD', expectedUrl, 'bytes=0-'],
        ['GET', expectedUrl, 'bytes=3-6'],
      ]
    )
  }
})

test('S3 HEAD and GET reject full, mismatched, redirected and denied responses', () => {
  const t = setup({ 2: rawFile(2, P2) })
  const current = session(t.now())
  t.controller.setGrant({
    presigned: [],
    objects: [{ path: P2, url: S3_URL }],
    session: current,
  })
  const noRequest = () => {
    throw Error('unexpected network request')
  }
  const invalidHeads = [
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 1-9/10', 'content-length': '10' },
      }),
      /byte range/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-8/10', 'content-length': '10' },
      }),
      /byte range/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-9/10', 'content-length': '9' },
      }),
      /invalid length/,
    ],
    [() => ({ status: 206, headers: { 'content-length': '10' } }), /byte range/],
    [() => ({ status: 200, headers: {} }), /invalid length/],
    [() => ({ status: 200, headers: { 'content-length': '0' } }), /invalid length/],
    [() => ({ status: 200, headers: { 'content-length': 'ten' } }), /invalid length/],
    [() => ({ status: 200, headers: { 'content-length': '99999999999999999999' } }), /invalid length/],
    [
      () => ({
        status: 200,
        headers: { 'content-range': 'bytes 0-9/10', 'content-length': '10' },
      }),
      /byte range/,
    ],
    [
      () => ({
        status: 403,
        headers: { 'content-range': 'bytes 0-9/10', 'content-length': '10' },
      }),
      /denied/,
    ],
    [() => ({ status: 401, headers: {} }), /denied/],
    [() => ({ status: 404, headers: {} }), /HEAD request failed/],
    [() => ({ status: 500, headers: {} }), /HEAD request failed/],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 0-9/10', 'content-length': '10' },
        responseURL: 'https://evil.test/bucket/private/b.parquet',
      }),
      /redirected/,
    ],
    [
      () => ({
        status: 200,
        headers: { 'content-length': '10' },
        responseURL: 'https://evil.test/bucket/private/b.parquet',
      }),
      /redirected/,
    ],
  ]
  for (const [handler, pattern] of invalidHeads) {
    FakeXHR.handler = handler
    throwsSafe(() => t.runtime.openFile(t.mod, 2, FileFlags.FILE_FLAGS_READ), pattern)
  }

  FakeXHR.handler = (xhr) => {
    if (xhr.method === 'HEAD') {
      return {
        status: 206,
        headers: { 'content-range': 'bytes 0-9/10', 'content-length': '10' },
      }
    }
    return rangeResponse(xhr.headers.range, 10, TEN)
  }
  assert.equal(t.runtime.openFile(t.mod, 2, FileFlags.FILE_FLAGS_READ), 16)
  const invalidGets = [
    [() => ({ status: 200, headers: { 'content-length': '10' }, body: TEN }), /HTTP 206/],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 3-6/11', 'content-length': '4' },
        body: TEN.subarray(3, 7),
      }),
      /size changed/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 3-6/10', 'content-length': '3' },
        body: TEN.subarray(3, 7),
      }),
      /invalid length/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 3-6/10', 'content-length': '4' },
        body: TEN.subarray(3, 6),
      }),
      /range body/,
    ],
    [
      () => ({
        status: 403,
        headers: { 'content-range': 'bytes 3-6/10', 'content-length': '4' },
        body: TEN.subarray(3, 7),
      }),
      /denied/,
    ],
    [
      () => ({
        status: 206,
        headers: { 'content-range': 'bytes 3-6/10', 'content-length': '4' },
        body: TEN.subarray(3, 7),
        responseURL: 'https://evil.test/bucket/private/b.parquet',
      }),
      /redirected/,
    ],
  ]
  for (const [handler, pattern] of invalidGets) {
    let sent = 0
    t.mod.HEAPU8.fill(0, 100, 104)
    FakeXHR.handler = (xhr) => {
      sent++
      return handler(xhr)
    }
    throwsSafe(() => t.runtime.readFile(t.mod, 2, 100, 4, 3), pattern)
    assert.equal(sent, 1, 'STS read must not retry or fall back')
    assert.deepEqual([...t.mod.HEAPU8.slice(100, 104)], [0, 0, 0, 0])
  }

  // Even if a helper misbehaves, the worker refuses non-HTTPS destinations
  // before sending credentials.
  for (const output of [
    'http://127.0.0.1:9000/bucket/private/b.parquet',
    'https://user:pass@example.test/bucket/private/b.parquet',
    'https://example.test/bucket/private/b.parquet?x=1',
    'https://example.test/bucket/private/b.parquet/',
  ]) {
    const bad = setup({ 2: rawFile(2, P2) }, { getHTTPUrl: () => output })
    bad.controller.setGrant({
      presigned: [],
      objects: [{ path: P2, url: S3_URL }],
      session: session(bad.now()),
    })
    FakeXHR.handler = noRequest
    throwsSafe(() => bad.runtime.openFile(bad.mod, 2, FileFlags.FILE_FLAGS_READ), /endpoint is invalid/)
  }
})

test('private aliases reject writes, truncates and write-open flags', () => {
  const t = setup({
    1: rawFile(1, P1),
    2: rawFile(2, P2),
    8: rawFile(8, 'remote/missing.parquet'),
  })
  t.controller.setGrant({
    presigned: [{ path: P1, url: URL1 }],
    objects: [{ path: P2, url: S3_URL }],
    session: session(t.now()),
  })
  FakeXHR.handler = () => {
    throw Error('unexpected network request')
  }
  for (const flags of [
    FileFlags.FILE_FLAGS_WRITE,
    FileFlags.FILE_FLAGS_READ | FileFlags.FILE_FLAGS_WRITE,
    FileFlags.FILE_FLAGS_APPEND,
    FileFlags.FILE_FLAGS_FILE_CREATE,
    FileFlags.FILE_FLAGS_FILE_CREATE_NEW,
    FileFlags.FILE_FLAGS_EXCLUSIVE_CREATE,
    FileFlags.FILE_FLAGS_READ | FileFlags.FILE_FLAGS_APPEND,
    0,
  ]) {
    throwsSafe(() => t.runtime.openFile(t.mod, 1, flags), /read-only/)
    throwsSafe(() => t.runtime.openFile(t.mod, 2, flags), /read-only/)
  }
  throwsSafe(() => t.runtime.openFile(t.mod, 8, FileFlags.FILE_FLAGS_READ), /not available/)
  for (const id of [1, 2, 8]) {
    throwsSafe(() => t.runtime.writeFile(t.mod, id, 0, 1, 0), /read-only/)
    throwsSafe(() => t.runtime.truncateFile(t.mod, id, 0), /read-only/)
  }
  assert.equal(t.calls.filter((call) => /^base(Open|Read|Write|Truncate)/.test(call[0])).length, 0)
  const t2 = setup({ 9: rawFile(9, 'remote/public.parquet', 'https://public.test/p.parquet') })
  assert.equal(t2.runtime.openFile(t2.mod, 9, FileFlags.FILE_FLAGS_READ), 123)
  assert.equal(t2.runtime.readFile(t2.mod, 9, 10, 2, 0), 7)
  assert.equal(t2.runtime.writeFile(t2.mod, 9, 10, 2, 0), 9)
  assert.equal(t2.runtime.truncateFile(t2.mod, 9, 3), 5)
})

test('malformed snapshots and session endpoints are rejected without leaks', () => {
  const t = setup({ 2: rawFile(2, P2) })
  const valid = session(t.now())
  const invalid = [
    null,
    [],
    {},
    { presigned: [], objects: [] },
    { presigned: {}, objects: [], session: null },
    { presigned: [], objects: [], session: null, extra: true },
    { presigned: [{ path: 'a.parquet', url: URL1 }], objects: [], session: null },
    { presigned: [{ path: '../x', url: URL1 }], objects: [], session: null },
    { presigned: [{ path: P1, url: 'http://store.test/a' }], objects: [], session: null },
    {
      presigned: [{ path: P1, url: 'https://user:pass@store.test/a' }],
      objects: [],
      session: null,
    },
    {
      presigned: [{ path: P1, url: 'https://store.test/a#frag' }],
      objects: [],
      session: null,
    },
    {
      presigned: [
        { path: P1, url: URL1 },
        { path: P1, url: URL2 },
      ],
      objects: [],
      session: null,
    },
    {
      presigned: [{ path: P1, url: URL1 }],
      objects: [{ path: P1, url: S3_URL }],
      session: valid,
    },
    { presigned: [], objects: [{ path: P2, url: S3_URL }], session: null },
    { presigned: [], objects: [{ path: P2, url: 's3:///key' }], session: valid },
    { presigned: [], objects: [{ path: P2, url: 's3://bucket/' }], session: valid },
    { presigned: [], objects: [{ path: P2, url: 'https://bucket/key' }], session: valid },
    {
      presigned: [],
      objects: [],
      session: { ...valid, expiration: new Date(t.now() - 1) },
    },
    { presigned: [], objects: [], session: { ...valid, expiration: 'later' } },
    { presigned: [], objects: [], session: { ...valid, expiration: new Date(NaN) } },
    { presigned: [], objects: [], session: { ...valid, region: 'us east 1' } },
    { presigned: [], objects: [], session: { ...valid, region: 'us-iso-east-1' } },
    { presigned: [], objects: [], session: { ...valid, secretAccessKey: 'bad\nkey' } },
    { presigned: [], objects: [], session: { ...valid, sessionToken: '' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'http://127.0.0.1:9000' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'https://127.0.0.1:9000/' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'https://u:p@host' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'https://host/path' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'https://host?x=1' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'https://host#frag' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'https://host:0' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'https://host:443' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'https://exa_mple.com' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'https://example.com.' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'host/path' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 'evil.example' } },
    { presigned: [], objects: [], session: { ...valid, endpoint: 's3.amazonaws.com' } },
    {
      presigned: [],
      objects: [],
      session: { ...valid, endpoint: 's3.us-west-2.amazonaws.com' },
    },
    {
      presigned: [],
      objects: [],
      session: { ...valid, endpoint: 's3.us-east-1.amazonaws.com.cn' },
    },
    {
      presigned: [],
      objects: [],
      session: {
        ...valid,
        region: 'cn-north-1',
        endpoint: 's3.cn-north-1.amazonaws.com',
      },
    },
    {
      presigned: [],
      objects: [],
      session: { ...valid, endpoint: 'S3.US-EAST-1.AMAZONAWS.COM' },
    },
  ]
  for (const snapshot of invalid) {
    throwsSafe(() => t.controller.setGrant(snapshot), /grant|alias|session|expired|URL/)
  }
  t.controller.setGrant({ presigned: [], objects: [], session: valid })
  assert.deepEqual(t.controller.paths(), [])

  for (const [region, endpoint] of [
    ['us-east-1', 's3.us-east-1.amazonaws.com'],
    ['us-east-1', 's3-us-east-1.amazonaws.com'],
    ['cn-north-1', 's3.cn-north-1.amazonaws.com.cn'],
    ['us-west-2', 'https://127.0.0.1:9000'],
    ['us-west-2', 'https://example.com:8443'],
    ['us-west-2', 'https://s3.us-west-2.amazonaws.com'],
  ]) {
    t.controller.setGrant({
      presigned: [],
      objects: [{ path: P2, url: S3_URL }],
      session: session(t.now(), { region, endpoint }),
    })
    assert.deepEqual(t.controller.paths(), [P2])
  }
  t.controller.clear()

  const missing = setup()
  assert.throws(
    () =>
      installPrivateRuntime({
        runtime: missing.runtime,
        FileFlags,
        createXHR: () => new FakeXHR(),
      }),
    /Missing private S3 helpers/
  )
})

function hostCredentials() {
  return {
    accessKeyId: 'AKIDTEST',
    secretAccessKey: 'SECRETTEST',
    sessionToken: 'TOKENTEST',
    expiration: new Date(Date.now() + 60_000),
  }
}

test('private runtime reuses the host URL prefix and accepts host S3 snapshots', async () => {
  assert.equal(PRIVATE_URL_PREFIX, GRANT_URL_PREFIX)

  const snapshot = await privateFiles({
    presignedFiles: {
      'exact.parquet': 'https://bucket.example/key?b=2&a=1&a=%2f&empty=&sig=a+b%7E',
    },
  }).prepare()
  const t = setup({ 2: rawFile(2, P2) })
  t.controller.setGrant(snapshot)
  assert.deepEqual(t.controller.paths(), ['remote/exact.parquet'])
  assert.equal(snapshot.presigned[0].url, 'https://bucket.example/key?b=2&a=1&a=%2f&empty=&sig=a+b%7E')
})

test('host and worker S3 endpoints agree for standard, China and EU sovereign regions', async () => {
  const cases = [
    {
      region: 'us-east-1',
      uri: 's3://bucket/private/b.parquet',
      endpoint: 's3.us-east-1.amazonaws.com',
      request: 'https://bucket.s3.us-east-1.amazonaws.com/private/b.parquet',
    },
    {
      region: 'us-east-1',
      uri: 's3://my.bucket/private/b.parquet',
      endpoint: 'https://s3.us-east-1.amazonaws.com',
      request: 'https://s3.us-east-1.amazonaws.com/my.bucket/private/b.parquet',
    },
    {
      region: 'cn-north-1',
      uri: 's3://bucket/private/b.parquet',
      endpoint: 's3.cn-north-1.amazonaws.com.cn',
      request: 'https://bucket.s3.cn-north-1.amazonaws.com.cn/private/b.parquet',
    },
    {
      region: 'cn-north-1',
      uri: 's3://my.bucket/private/b.parquet',
      endpoint: 'https://s3.cn-north-1.amazonaws.com.cn',
      request: 'https://s3.cn-north-1.amazonaws.com.cn/my.bucket/private/b.parquet',
    },
    {
      region: 'eusc-de-east-1',
      uri: 's3://bucket/private/b.parquet',
      endpoint: 's3.eusc-de-east-1.amazonaws.eu',
      request: 'https://bucket.s3.eusc-de-east-1.amazonaws.eu/private/b.parquet',
    },
    {
      region: 'eusc-de-east-1',
      uri: 's3://my.bucket/private/b.parquet',
      endpoint: 'https://s3.eusc-de-east-1.amazonaws.eu',
      request: 'https://s3.eusc-de-east-1.amazonaws.eu/my.bucket/private/b.parquet',
    },
    {
      region: 'us-east-1',
      uri: 's3://bucket/private/b.parquet',
      customEndpoint: 'https://127.0.0.1:9000/',
      endpoint: 'https://127.0.0.1:9000',
      request: 'https://127.0.0.1:9000/bucket/private/b.parquet',
    },
  ]
  for (const entry of cases) {
    const snapshot = await privateFiles({
      remoteFiles: { 'b.parquet': entry.uri },
      s3: {
        region: entry.region,
        credentials: async () => hostCredentials(),
        ...(entry.customEndpoint ? { endpoint: entry.customEndpoint } : {}),
      },
    }).prepare()
    assert.equal(snapshot.objects[0].path, P2)
    assert.equal(snapshot.session.endpoint, entry.endpoint)

    const t = setup({ 2: rawFile(2, P2) })
    t.controller.setGrant(snapshot)
    assert.deepEqual(t.controller.paths(), [P2])
    const requests = []
    FakeXHR.handler = (xhr) => {
      requests.push(xhr.url)
      if (xhr.method === 'HEAD') {
        return { status: 200, headers: { 'content-length': '10' } }
      }
      return rangeResponse(xhr.headers.range, 10, TEN)
    }
    assert.equal(t.runtime.openFile(t.mod, 2, FileFlags.FILE_FLAGS_READ), 16)
    assert.deepEqual(requests, [entry.request])
  }

  const t = setup({ 2: rawFile(2, P2) })
  for (const [region, endpoint] of [
    ['us-east-1', 's3-us-east-1.amazonaws.com'],
    ['cn-north-1', 's3-cn-north-1.amazonaws.com.cn'],
    ['eusc-de-east-1', 's3-eusc-de-east-1.amazonaws.eu'],
    ['eusc-de-east-1', 'https://s3.eusc-de-east-1.amazonaws.eu'],
  ]) {
    t.controller.setGrant({
      presigned: [],
      objects: [{ path: P2, url: S3_URL }],
      session: session(t.now(), { region, endpoint }),
    })
    assert.deepEqual(t.controller.paths(), [P2])
  }
  for (const [region, endpoint] of [
    ['eusc-de-east-1', 's3.eusc-de-east-1.amazonaws.com'],
    ['eusc-de-east-1', 's3.eusc-de-east-1.amazonaws.eu/'],
    ['eusc-de-east-1', 'https://s3.eusc-de-east-1.amazonaws.eu/'],
    ['cn-north-1', 's3.cn-north-1.amazonaws.com'],
    ['us-east-1', 's3.eusc-de-east-1.amazonaws.eu'],
    ['eusc-de-east-0', 's3.eusc-de-east-0.amazonaws.eu'],
  ]) {
    throwsSafe(
      () =>
        t.controller.setGrant({
          presigned: [],
          objects: [{ path: P2, url: S3_URL }],
          session: session(t.now(), { region, endpoint }),
        }),
      /Invalid private session/
    )
  }
})

test('host and worker reject malformed URLs and S3 URIs with redacted errors', () => {
  const t = setup({ 2: rawFile(2, P2) })
  const malformedPresigned = [
    'http://store.test/private/a.parquet?X-Amz-Signature=AAA111',
    'ftp://store.test/private/a.parquet?X-Amz-Signature=AAA111',
    's3://bucket/private/b.parquet',
    'not a url store.test/private/a.parquet?X-Amz-Signature=AAA111',
    'https://user:AAA111@store.test/private/a.parquet',
    'https://store.test/private/a.parquet#AAA111',
    'https://store.test/%zz/private/a.parquet?X-Amz-Signature=AAA111',
    'https://store.test/private/a.parquet?X-Amz-Signature=AAA111%zz',
    'https://store.test/private/a parquet?X-Amz-Signature=AAA111',
    'https://store.test/café/private/a.parquet?X-Amz-Signature=AAA111',
    'https://store.test:0/private/a.parquet?X-Amz-Signature=AAA111',
    'https://store.test/../private/a.parquet?X-Amz-Signature=AAA111',
    'https://exa_mple.test/private/a.parquet?X-Amz-Signature=AAA111',
  ]
  for (const url of malformedPresigned) {
    assert.throws(() => privateFiles({ presignedFiles: { 'a.parquet': url } }))
    throwsSafe(
      () =>
        t.controller.setGrant({
          presigned: [{ path: P1, url }],
          objects: [],
          session: null,
        }),
      /Invalid private presigned URL/
    )
  }

  const malformedObjects = [
    's3://',
    's3:/bucket/private/b.parquet',
    's3:bucket/private/b.parquet',
    's3://bucket',
    's3://bucket/',
    's3:///private/b.parquet',
    's3://bucket/./private/b.parquet',
    's3://bucket/private/../b.parquet',
    's3://bucket/private/b.parquet?x=1',
    's3://bucket/private/b.parquet#AAA111',
    's3://bucket/private/b.parquet ',
    's3://bucket/private/a b.parquet',
    's3://bucket/private/a%20b.parquet',
    's3://Bad_Bucket/private/b.parquet',
    'S3://bucket/private/b.parquet',
    's3://bucket/' + 'a'.repeat(1025),
  ]
  for (const uri of malformedObjects) {
    assert.throws(() =>
      privateFiles({
        remoteFiles: { 'b.parquet': uri },
        s3: { region: 'us-east-1', credentials: async () => hostCredentials() },
      })
    )
    throwsSafe(
      () =>
        t.controller.setGrant({
          presigned: [],
          objects: [{ path: P2, url: uri }],
          session: session(t.now()),
        }),
      /Invalid private object URL/
    )
  }
})
