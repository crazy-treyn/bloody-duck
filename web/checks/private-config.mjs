import test from 'node:test'
import assert from 'node:assert/strict'
import { settleStreams } from '../host/engine.mjs'
import { createPrivateAuth } from '../host/grants.mjs'
import { privateFiles } from '../host/private.mjs'

const BASE = Date.UTC(2026, 0, 1)
const ACCESS = 'TEST_ACCESS_KEY_ID'
const SECRET = 'SECRET_KEY_VALUE'
const TOKEN = 'SECRET_TOKEN_VALUE'
const SIGNATURE = 'PRIVATE_SIGNATURE_VALUE'
const PROVIDER_SECRET = 'PROVIDER_SECRET_ERROR'
const SENSITIVE = [ACCESS, SECRET, TOKEN, SIGNATURE, PROVIDER_SECRET, 'LEAK_ME']
const URL = 'https://bucket.example/object.parquet?X-Amz-Credential=abc%2Fdef&X-Amz-Signature=' + SIGNATURE
const URL2 =
  'https://bucket.example/object.parquet?X-Amz-Credential=abc%2Fdef&X-Amz-Expires=60&X-Amz-Signature=ROTATED'

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function useClock(t, now = BASE) {
  t.mock.timers.enable({ apis: ['Date'], now })
  t.after(() => t.mock.timers.reset())
  return {
    set(value) {
      t.mock.timers.setTime(value)
    },
    tick(value) {
      t.mock.timers.tick(value)
    },
  }
}

function credentials(expiration, extra = {}) {
  return { accessKeyId: ACCESS, secretAccessKey: SECRET, sessionToken: TOKEN, expiration, ...extra }
}

function s3Config(expiration, extra = {}) {
  return {
    region: 'us-east-1',
    credentials: async () => credentials(expiration),
    ...extra,
  }
}

function sanitized(error) {
  assert(error instanceof Error, 'Expected an Error')
  assert.equal(error.cause, undefined)
  const text = String(error.message) + '\n' + String(error.stack)
  for (const value of SENSITIVE) assert(!text.includes(value), 'Sensitive input leaked in error')
}

function throws(fn, pattern) {
  let error
  try {
    fn()
  } catch (caught) {
    error = caught
  }
  assert(error, 'Expected an exception')
  sanitized(error)
  if (pattern) assert.match(error.message, pattern)
  return error
}

async function rejects(promise, pattern) {
  let error
  try {
    await promise
  } catch (caught) {
    error = caught
  }
  assert(error, 'Expected a rejection')
  sanitized(error)
  if (pattern) assert.match(error.message, pattern)
  return error
}

test('keeps public HTTPS files and private paths disjoint and exact', async (t) => {
  useClock(t)
  const publicUrl = 'https://public.example/data.parquet?version=1&part=%2F'
  const signed = URL
  const files = privateFiles({
    remoteFiles: { 'public.parquet': publicUrl },
    presignedFiles: { 'private.parquet': signed },
  })
  assert.deepEqual(files.publicFiles, { 'public.parquet': publicUrl })
  assert.deepEqual(files.paths, ['remote/private.parquet'])
  const snapshot = await files.prepare()
  const again = await files.prepare()
  assert.equal(snapshot, again)
  assert.deepEqual(snapshot, {
    presigned: [{ path: 'remote/private.parquet', url: signed }],
    objects: [],
    session: null,
  })
  assert.equal(snapshot.presigned, again.presigned, 'Snapshot is cached by reference')

  const unusual = 'https://bucket.example/key?b=2&a=1&a=%2f&empty=&sig=a+b%7E'
  const exact = privateFiles({ presignedFiles: { 'exact.parquet': unusual } })
  const exactSnapshot = await exact.prepare()
  assert.equal(exactSnapshot.presigned[0].url, unusual)

  for (const value of [
    'https://example.com/café/data.parquet',
    'https://example.com/a b/data.parquet',
    'https://example.com/a/../data.parquet',
  ]) {
    const files = privateFiles({ remoteFiles: { 'public.parquet': value } })
    assert.equal(files.publicFiles['public.parquet'], new globalThis.URL(value).href)
  }

  const empty = privateFiles()
  assert.deepEqual(empty.publicFiles, {})
  assert.deepEqual(empty.paths, [])
  const emptySnapshot = await empty.prepare()
  assert.equal(await empty.prepare(), emptySnapshot)
  assert.deepEqual(emptySnapshot, { presigned: [], objects: [], session: null })
})

test('rejects malformed inputs, aliases and HTTPS URLs without leaking values', () => {
  for (const value of [null, [], 'x', 7]) {
    throws(() => privateFiles(value), /options/)
    throws(() => privateFiles({ remoteFiles: value }), /remoteFiles/)
    throws(() => privateFiles({ presignedFiles: value }), /presignedFiles/)
  }
  for (const alias of ['', 'a/b', '_a', '.a', '-a', 'a b', 'a'.repeat(256), 'a?', 'a:b']) {
    throws(() => privateFiles({ remoteFiles: { [alias]: URL } }), /file name/)
    throws(() => privateFiles({ presignedFiles: { [alias]: URL } }), /file name/)
  }
  throws(
    () =>
      privateFiles({
        remoteFiles: { same: URL },
        presignedFiles: { same: URL },
      }),
    /distinct/
  )
  throws(
    () =>
      privateFiles({
        remoteFiles: { same: 's3://bucket/key' },
        presignedFiles: { same: URL },
        s3: s3Config(new Date(BASE + 60000)),
      }),
    /distinct/
  )
  const bad = [
    '',
    'http://example.com/object',
    'ftp://example.com/object',
    'https://user:' + TOKEN + '@example.com/object',
    'https://' + TOKEN + '@example.com/object',
    'https://example.com/object#' + SECRET,
    'https://example.com/object#',
    'https://example.com/a/../' + SIGNATURE,
    'https://example.com/%2e%2e/' + SIGNATURE,
    'https://example.com/a/%2E./' + SIGNATURE,
    'https://example.com/' + SIGNATURE + '%zz',
    'https://example.com/' + SIGNATURE + ' space',
    'https://example.com/' + SIGNATURE + '\n',
    'https://example.com/' + SIGNATURE + '\\x',
    'https://example.com/café/' + SIGNATURE,
    'https://example.com/"' + SIGNATURE + '"',
    'https://example.com:0443/' + SIGNATURE,
    'https://example.com:0/' + SIGNATURE,
    'https://example.com:/' + SIGNATURE,
    'https://0x7f000001/' + SIGNATURE,
    'https://127.1/' + SIGNATURE,
    'https://example.com./' + SIGNATURE,
    'https://exa_mple.com/' + SIGNATURE,
  ]
  for (const value of bad) {
    throws(() => privateFiles({ presignedFiles: { file: value } }), /HTTPS/)
  }
  const badPublic = [
    '',
    'not a url',
    'https://',
    'http://example.com/object',
    'ftp://example.com/object',
    'https://user:' + TOKEN + '@example.com/object',
    'https://' + TOKEN + '@example.com/object',
    'https://example.com/object#' + SECRET,
    'https://example.com/object#',
  ]
  for (const value of badPublic) {
    throws(() => privateFiles({ remoteFiles: { file: value } }), /HTTPS/)
    throws(() => privateFiles({ presignedFiles: { file: value } }), /HTTPS/)
  }
  for (const value of [null, 1, {}, []]) {
    throws(() => privateFiles({ remoteFiles: { file: value } }), /HTTPS/)
    throws(() => privateFiles({ presignedFiles: { file: value } }), /HTTPS|provider/)
  }
  throws(() => privateFiles({ remoteFiles: { file: 's3://bucket/key' } }), /s3/)
})

test('resolves S3 objects with default and explicit secure endpoints', async (t) => {
  useClock(t)
  let calls = 0
  const expiration = new Date(BASE + 600_000)
  const files = privateFiles({
    remoteFiles: { 'one.parquet': 's3://my-bucket/dir/one.parquet' },
    presignedFiles: { 'three.parquet': URL },
    s3: {
      region: 'us-west-2',
      credentials: async () => {
        calls++
        return credentials(expiration, { accountId: 'ignored' })
      },
    },
  })
  assert.deepEqual(files.publicFiles, {})
  assert.deepEqual(files.paths, ['remote/one.parquet', 'remote/three.parquet'])
  const snapshot = await files.prepare()
  assert.equal(calls, 1)
  assert.deepEqual(snapshot.objects, [{ path: 'remote/one.parquet', url: 's3://my-bucket/dir/one.parquet' }])
  assert.deepEqual(snapshot.presigned, [{ path: 'remote/three.parquet', url: URL }])
  assert.deepEqual(snapshot.session, {
    region: 'us-west-2',
    endpoint: 's3.us-west-2.amazonaws.com',
    accessKeyId: ACCESS,
    secretAccessKey: SECRET,
    sessionToken: TOKEN,
    expiration,
  })
  assert.notEqual(snapshot.session.expiration, expiration, 'Session expiration is copied')
  assert.equal(await files.prepare(), snapshot)
  assert.equal(calls, 1)
  expiration.setTime(0)
  assert.equal(snapshot.session.expiration.getTime(), BASE + 600_000)

  for (const [region, endpoint] of [
    ['us-west-2', 'https://s3.us-west-2.amazonaws.com'],
    ['cn-north-1', 'https://s3.cn-north-1.amazonaws.com.cn'],
    ['eusc-de-east-1', 'https://s3.eusc-de-east-1.amazonaws.eu'],
  ]) {
    const dotted = privateFiles({
      remoteFiles: { 'two.parquet': 's3://my.bucket/two.parquet' },
      s3: s3Config(new Date(BASE + 600_000), { region }),
    })
    const dottedSnapshot = await dotted.prepare()
    assert.deepEqual(dottedSnapshot.objects, [
      { path: 'remote/two.parquet', url: 's3://my.bucket/two.parquet' },
    ])
    assert.equal(dottedSnapshot.session.endpoint, endpoint)
  }
  const china = privateFiles({
    remoteFiles: { 'one.parquet': 's3://my-bucket/dir/one.parquet' },
    s3: s3Config(new Date(BASE + 600_000), { region: 'cn-north-1' }),
  })
  assert.equal((await china.prepare()).session.endpoint, 's3.cn-north-1.amazonaws.com.cn')

  for (const endpoint of ['https://127.0.0.1:9000', 'https://127.0.0.1:9000/']) {
    const custom = privateFiles({
      remoteFiles: { 'file.parquet': 's3://bucket/a-b_c.~0/dir/file.parquet' },
      s3: s3Config(new Date(BASE + 600_000), { endpoint }),
    })
    const snap = await custom.prepare()
    assert.equal(snap.session.endpoint, 'https://127.0.0.1:9000')
    assert.equal(snap.objects[0].url, 's3://bucket/a-b_c.~0/dir/file.parquet')
  }

  let unused = false
  const withoutObjects = privateFiles({
    remoteFiles: { 'public.parquet': URL },
    s3: {
      region: 'us-east-1',
      credentials: async () => {
        unused = true
        return credentials(new Date(BASE + 60000))
      },
    },
  })
  const plain = await withoutObjects.prepare()
  assert.equal(plain.session, null)
  assert.deepEqual(plain.objects, [])
  assert.equal(unused, false)
})

test('validates S3 regions, endpoints, credentials shape and URIs strictly', () => {
  const expiration = new Date(BASE + 60000)
  const config = s3Config(expiration)
  const badConfigs = [
    null,
    [],
    'us-east-1',
    { credentials: config.credentials },
    { region: '', credentials: config.credentials },
    { region: 'US-EAST-1', credentials: config.credentials },
    { region: 'us-east-1.evil.example', credentials: config.credentials },
    { region: 'us-east-1/path', credentials: config.credentials },
    { region: 'us-east-1-2', credentials: config.credentials },
    { region: 'us-east-0', credentials: config.credentials },
    { region: 'us-iso-east-1', credentials: config.credentials },
    { region: 'us-east-1\n', credentials: config.credentials },
    { region: 'a'.repeat(40), credentials: config.credentials },
    { region: 'us-east-1', credentials: credentials(expiration) },
    { region: 'us-east-1', credentials: { ...credentials(expiration) } },
    { region: 'us-east-1', credentials: null },
    { region: 'us-east-1', credentials: config.credentials, accessKeyId: ACCESS },
    { region: 'us-east-1', credentials: config.credentials, headers: {} },
  ]
  for (const bad of badConfigs) {
    throws(() => privateFiles({ s3: bad }), /s3|S3|region|credential|option/)
  }
  const badEndpoints = [
    '',
    7,
    'http://127.0.0.1:9000',
    'ftp://example.com',
    'https://user:' + SECRET + '@example.com',
    'https://example.com/path',
    'https://example.com/../',
    'https://example.com?query=1',
    'https://example.com#fragment',
    'https://example.com:0',
    'https://example.com:65536',
    'https://example.com:0443',
    'https://example.com:/',
    'https://0x7f000001',
    'https://example.com\\@evil.example',
    'https://exa mple.com',
    'https://example.com./',
    'https://exa_mple.com',
  ]
  for (const endpoint of badEndpoints) {
    throws(() => privateFiles({ s3: s3Config(expiration, { endpoint }) }), /HTTPS|origin|host|port/)
  }

  const goodUris = [
    's3://my-bucket/a.parquet',
    's3://my.bucket/dir/sub/file-name_1.0~2.parquet',
    's3://abc/x',
  ]
  for (const uri of goodUris) {
    assert.doesNotThrow(() => privateFiles({ remoteFiles: { file: uri }, s3: config }))
  }
  const badUris = [
    's3://bucket',
    's3://bucket/',
    's3:///key',
    's3://ab/key',
    's3://' + 'a'.repeat(64) + '/key',
    's3://Bucket/key',
    's3://bucket_key/key',
    's3://bucket./key',
    's3://.bucket/key',
    's3://bucket-/key',
    's3://-bucket/key',
    's3://buck..et/key',
    's3://192.168.1.1/key',
    's3://xn--bucket/key',
    's3://sthree-bucket/key',
    's3://amzn-s3-demo-bucket/key',
    's3://bucket-s3alias/key',
    's3://bucket--ol-s3/key',
    's3://bucket--x-s3/key',
    's3://bucket--table-s3/key',
    'S3://bucket/key',
    's3://bucket//key',
    's3://bucket/a//b',
    's3://bucket/a/',
    's3://bucket/./key',
    's3://bucket/a/../key',
    's3://bucket/a b',
    's3://bucket/a%20b',
    's3://bucket/a+b',
    's3://bucket/a?versionId=' + SIGNATURE,
    's3://bucket/a#' + SECRET,
    's3://bucket/a@b',
    's3://bucket/a\\b',
    's3://bucket/café',
    's3://bucket/' + 'a'.repeat(1025),
  ]
  for (const uri of badUris) {
    throws(() => privateFiles({ remoteFiles: { file: uri }, s3: config }), /S3|bucket|key|HTTPS/)
  }
})

test('validates S3 credential providers, dates, and suppresses provider secrets', async (t) => {
  useClock(t)
  const validExpiration = new Date(BASE + 60000)
  const providerError = Object.assign(new Error('Unable to load ' + PROVIDER_SECRET + ' ' + URL), {
    cause: new Error('nested ' + SECRET),
  })
  let calls = 0
  const failing = privateFiles({
    remoteFiles: { file: 's3://bucket/key' },
    s3: {
      region: 'us-east-1',
      credentials: async () => {
        calls++
        throw providerError
      },
    },
  })
  await rejects(failing.prepare(), /credential provider failed/)
  assert.equal(calls, 1)
  const failingSync = privateFiles({
    remoteFiles: { file: 's3://bucket/key' },
    s3: {
      region: 'us-east-1',
      credentials: () => {
        throw Error(PROVIDER_SECRET + ' ' + URL)
      },
    },
  })
  await rejects(failingSync.prepare(), /credential provider failed/)

  const badResults = [
    null,
    [],
    'credentials',
    () => {},
    {},
    credentials(validExpiration, { accessKeyId: undefined }),
    credentials(validExpiration, { accessKeyId: '' }),
    credentials(validExpiration, { accessKeyId: 5 }),
    credentials(validExpiration, { accessKeyId: 'has space' }),
    credentials(validExpiration, { secretAccessKey: '' }),
    credentials(validExpiration, { secretAccessKey: SECRET + '\n' }),
    credentials(validExpiration, { sessionToken: undefined }),
    credentials(validExpiration, { sessionToken: '' }),
    credentials(validExpiration, { sessionToken: '   ' }),
    credentials(validExpiration, { sessionToken: TOKEN + '\r\nX: y' }),
    credentials(validExpiration, { sessionToken: 123 }),
    credentials(validExpiration, { expiration: undefined }),
    credentials(validExpiration, { expiration: null }),
    credentials(validExpiration, { expiration: BASE + 60000 }),
    credentials(validExpiration, { expiration: '2099-01-01T00:00:00Z' }),
    credentials(validExpiration, { expiration: new Date(NaN) }),
    credentials(validExpiration, { expiration: new Date(Infinity) }),
    credentials(validExpiration, { expiration: new Date(BASE) }),
    credentials(validExpiration, { expiration: new Date(BASE - 1) }),
  ]
  for (const result of badResults) {
    const files = privateFiles({
      remoteFiles: { file: 's3://bucket/key' },
      s3: { region: 'us-east-1', credentials: async () => result },
    })
    await rejects(files.prepare(), /credential|Date|expiration|sessionToken/)
  }
  const getter = privateFiles({
    remoteFiles: { file: 's3://bucket/key' },
    s3: {
      region: 'us-east-1',
      credentials: async () => ({
        get accessKeyId() {
          throw Error(PROVIDER_SECRET)
        },
      }),
    },
  })
  await rejects(getter.prepare(), /credential provider result/)
})

test('fails closed at expiry and recovers after provider failures', async (t) => {
  const { set } = useClock(t)
  let fail = true
  let calls = 0
  const files = privateFiles({
    remoteFiles: { file: 's3://bucket/key' },
    s3: {
      region: 'us-east-1',
      credentials: async () => {
        calls++
        if (fail) throw Error(PROVIDER_SECRET + ' ' + SECRET)
        return credentials(new Date(Date.now() + 1000))
      },
    },
  })
  await rejects(files.prepare(), /credential provider failed/)
  fail = false
  const first = await files.prepare()
  assert.equal(calls, 2)
  assert.equal(first.session.expiration.getTime(), BASE + 1000)
  assert.equal(await files.prepare(), first)
  assert.equal(calls, 2)

  // Renewal starts at 750ms, with a 250ms bounded margin.
  set(BASE + 749)
  assert.equal(await files.prepare(), first)
  assert.equal(calls, 2)
  set(BASE + 750)
  const second = await files.prepare()
  assert.equal(calls, 3)
  assert.notEqual(second, first)
  assert.equal(second.session.expiration.getTime(), BASE + 1750)
  assert.deepEqual(second.objects, first.objects)

  // At the exact expiration an expired provider result is rejected, never stale.
  set(BASE + 1750)
  const expired = privateFiles({
    remoteFiles: { file: 's3://bucket/key' },
    s3: {
      region: 'us-east-1',
      credentials: async () => credentials(new Date(BASE + 1750)),
    },
  })
  await rejects(expired.prepare(), /future/)
})

test('caches renewable presigned URLs and renews near expiry with a bounded margin', async (t) => {
  const { set } = useClock(t)
  let calls = 0
  const urls = [URL, URL2]
  const files = privateFiles({
    presignedFiles: {
      'file.parquet': async () => {
        calls++
        return { url: urls[(calls - 1) % 2], expiration: new Date(Date.now() + 1000) }
      },
    },
  })
  assert.deepEqual(files.paths, ['remote/file.parquet'])
  const first = await files.prepare()
  assert.equal(calls, 1)
  assert.equal(first.presigned[0].url, URL)
  assert.equal(await files.prepare(), first)
  assert.equal(calls, 1)

  set(BASE + 749)
  assert.equal(await files.prepare(), first)
  assert.equal(calls, 1)
  set(BASE + 750)
  const pending = files.prepare()
  assert.equal(files.prepare(), pending, 'Renewal is single-flight')
  const second = await pending
  assert.equal(calls, 2)
  assert.notEqual(second, first)
  assert.deepEqual(second.presigned, [{ path: 'remote/file.parquet', url: URL2 }])
  assert.equal(second.session, null)
  assert.equal(await files.prepare(), second)
  assert.equal(calls, 2)
})

test('uses the earliest expiration across S3 and URL providers', async (t) => {
  const { set } = useClock(t)
  let credentialsCalls = 0
  let urlCalls = 0
  const files = privateFiles({
    remoteFiles: { 'object.parquet': 's3://bucket/object.parquet' },
    presignedFiles: {
      'long.parquet': async () => {
        urlCalls++
        return { url: URL, expiration: new Date(Date.now() + 10_000) }
      },
    },
    s3: {
      region: 'us-east-1',
      credentials: async () => {
        credentialsCalls++
        return credentials(new Date(Date.now() + 1000))
      },
    },
  })
  const first = await files.prepare()
  assert.equal(credentialsCalls, 1)
  assert.equal(urlCalls, 1)
  set(BASE + 749)
  assert.equal(await files.prepare(), first)
  set(BASE + 750)
  const second = await files.prepare()
  assert.notEqual(second, first)
  assert.equal(credentialsCalls, 2)
  assert.equal(urlCalls, 2)
  assert.deepEqual(second.objects, first.objects)
  assert.deepEqual(second.presigned, first.presigned)
  assert.equal(second.session.expiration.getTime(), BASE + 1750)
})

test('requires the same origin and pathname when rotating signed URLs', async (t) => {
  const { set } = useClock(t)
  let next = null
  let calls = 0
  const files = privateFiles({
    presignedFiles: {
      'file.parquet': async () => {
        calls++
        if (next) return next()
        return { url: URL, expiration: new Date(Date.now() + 1000) }
      },
    },
  })
  const first = await files.prepare()
  assert.equal(calls, 1)

  set(BASE + 750)
  for (const url of [
    'https://other.example/object.parquet?X-Amz-Signature=' + SIGNATURE,
    'https://bucket.example/other.parquet?X-Amz-Signature=' + SIGNATURE,
  ]) {
    next = () => ({ url, expiration: new Date(Date.now() + 1000) })
    await rejects(files.prepare(), /same origin and pathname/)
    assert.notEqual(await files.prepare().catch(() => null), first, 'Stale snapshots are not reused')
  }

  next = () => {
    throw Error('rotation failed ' + PROVIDER_SECRET + ' ' + URL)
  }
  await rejects(files.prepare(), /Presigned URL provider failed/)
  next = () => ({ url: URL2, expiration: new Date(Date.now() + 1000) })
  const second = await files.prepare()
  assert.notEqual(second, first)
  assert.equal(second.presigned[0].url, URL2)
  assert.equal(calls, 7)
  assert.equal(await files.prepare(), second)
})

test('rejects malformed presigned provider results without leaking URLs or secrets', async (t) => {
  useClock(t)
  const expiration = new Date(BASE + 60000)
  const badResults = [
    null,
    [],
    URL,
    {},
    { url: URL, expiration: undefined },
    { url: URL, expiration: new Date(NaN) },
    { url: URL, expiration: new Date(BASE) },
    { url: URL, expiration: new Date(BASE - 1) },
    { url: URL, expiration: '2099-01-01T00:00:00Z' },
    { url: 7, expiration },
    { url: 'http://bucket.example/object?X-Amz-Signature=' + SIGNATURE, expiration },
    { url: 'https://user@bucket.example/object?X-Amz-Signature=' + SIGNATURE, expiration },
    { url: 'https://bucket.example/object#fragment?X-Amz-Signature=' + SIGNATURE, expiration },
    { url: 'https://bucket.example/../object?X-Amz-Signature=' + SIGNATURE, expiration },
    { url: 'https://bucket.example/%2e%2e/object?X-Amz-Signature=' + SIGNATURE, expiration },
    { url: 'https://bucket.example/object?X-Amz-Signature=' + SIGNATURE + '%zz', expiration },
    { url: 'https://bucket.example/object?X-Amz-Signature=' + SIGNATURE + ' space', expiration },
    { url: 'https://bucket.example/object?X-Amz-Signature=' + SIGNATURE + '\n', expiration },
    { url: 'https://0x7f000001/object?X-Amz-Signature=' + SIGNATURE, expiration },
  ]
  for (const result of badResults) {
    const files = privateFiles({
      presignedFiles: { 'file.parquet': async () => result },
    })
    await rejects(files.prepare(), /presigned|HTTPS|URL|origin|host|Date|expiration/)
  }
  const badProvider = privateFiles({
    presignedFiles: {
      'file.parquet': async () => {
        const error = Error('provider failed ' + PROVIDER_SECRET + ' ' + URL)
        error.cause = Error(SECRET)
        throw error
      },
    },
  })
  await rejects(badProvider.prepare(), /Presigned URL provider failed/)
  const getter = privateFiles({
    presignedFiles: {
      'file.parquet': async () => ({
        get url() {
          throw Error(PROVIDER_SECRET + ' ' + URL)
        },
      }),
    },
  })
  await rejects(getter.prepare(), /Presigned URL provider|presigned URL provider result/)
})

test('single-flights concurrent resolution, renewal and failures', async (t) => {
  const { set } = useClock(t)
  let calls = 0
  let gate = null
  let fail = false
  const files = privateFiles({
    presignedFiles: {
      'file.parquet': async () => {
        calls++
        if (gate) await gate.promise
        if (fail) throw Error('concurrent failure ' + PROVIDER_SECRET)
        return { url: calls % 2 ? URL : URL2, expiration: new Date(Date.now() + 1000) }
      },
    },
  })
  const makeGate = () => {
    let release
    const promise = new Promise((resolve) => {
      release = resolve
    })
    return { promise, release }
  }
  gate = makeGate()
  const p1 = files.prepare()
  const p2 = files.prepare()
  const p3 = files.prepare()
  assert.equal(p1, p2)
  assert.equal(p1, p3)
  gate.release()
  const snapshots = await Promise.all([p1, p2, p3])
  assert.equal(calls, 1)
  assert.equal(snapshots[0], snapshots[1])
  assert.equal(snapshots[0], snapshots[2])
  const first = snapshots[0]
  assert.equal(await files.prepare(), first)
  assert.equal(calls, 1)

  gate = makeGate()
  set(BASE + 750)
  const r1 = files.prepare()
  const r2 = files.prepare()
  assert.equal(r1, r2)
  gate.release()
  const renewed = await r1
  assert.equal(calls, 2)
  assert.notEqual(renewed, first)
  assert.equal(renewed.presigned[0].url, URL2)

  fail = true
  gate = null
  set(BASE + 1500)
  const f1 = files.prepare()
  const f2 = files.prepare()
  assert.equal(f1, f2)
  const errors = await Promise.allSettled([f1, f2])
  assert(errors.every((item) => item.status === 'rejected'))
  sanitized(errors[0].reason)
  assert.equal(errors[0].reason, errors[1].reason)
  assert.equal(calls, 3)
  fail = false
  const recovered = await files.prepare()
  assert.equal(calls, 4)
  assert.notEqual(recovered, renewed)
  assert.equal(recovered.presigned[0].url, URL2)
})

test('timeout detaches a hung provider flight and late completion cannot overwrite fresh grants', async (t) => {
  useClock(t)
  const gates = []
  let calls = 0
  const files = privateFiles({
    presignedFiles: {
      'file.parquet': () => {
        calls++
        const gate = deferred()
        gates.push(gate)
        return gate.promise
      },
    },
  })
  const published = []
  const ports = []
  const auth = createPrivateAuth({
    prepare: files.prepare,
    timeout: 25,
    postMessage(message, transfer) {
      published.push(message.duckdbBloodPrivate)
      ports.push(transfer[0])
      queueMicrotask(() => {
        transfer[0].postMessage(true)
        transfer[0].close()
      })
    },
  })
  const waitFor = async (target) => {
    for (let i = 0; i < 100 && calls < target; i++) await Promise.resolve()
    assert.equal(calls, target)
  }
  const first = auth.authenticate()
  await waitFor(1)
  await rejects(first, /timed out/)
  const second = auth.authenticate()
  await waitFor(2)
  gates[1].resolve({ url: URL2, expiration: new Date(BASE + 1000) })
  await second
  const snapshot = await files.prepare()
  assert.equal(snapshot.presigned[0].url, URL2)

  gates[0].resolve({ url: URL, expiration: new Date(BASE + 1000) })
  for (let i = 0; i < 10; i++) await Promise.resolve()
  assert.equal(await files.prepare(), snapshot)
  assert.equal(snapshot.presigned[0].url, URL2)
  assert.deepEqual(
    published.map((item) => item.presigned[0].url),
    [URL2]
  )
  for (const port of ports) port.close()
})

test('does not log or expose provider secrets in errors', async (t) => {
  useClock(t)
  const logged = []
  const original = {}
  for (const key of ['log', 'info', 'warn', 'error', 'debug']) {
    original[key] = console[key]
    console[key] = (...args) => logged.push(args)
  }
  t.after(() => {
    for (const key of Object.keys(original)) console[key] = original[key]
  })
  const files = privateFiles({
    remoteFiles: { file: 's3://bucket/key' },
    presignedFiles: {
      'url.parquet': async () => {
        throw Error(PROVIDER_SECRET + ' ' + URL + ' ' + SECRET + ' ' + TOKEN)
      },
    },
    s3: {
      region: 'us-east-1',
      credentials: async () => {
        throw Error(PROVIDER_SECRET + ' ' + SECRET + ' ' + TOKEN)
      },
    },
  })
  await rejects(files.prepare(), /provider failed/)
  assert.deepEqual(logged, [])
})

test('settleStreams settles every connection with the same grant generation', async () => {
  const seen = []
  const waited = []
  const gate = deferred()
  const connections = new Set([
    {
      settle(generation) {
        seen.push(['one', generation])
        waited.push('one')
        return Promise.resolve()
      },
    },
    {
      settle(generation) {
        seen.push(['two', generation])
        return gate.promise.then(() => waited.push('two'))
      },
    },
  ])
  const pending = settleStreams(connections, 4)
  assert.deepEqual(seen, [
    ['one', 4],
    ['two', 4],
  ])
  gate.resolve()
  await pending
  assert.deepEqual(waited, ['one', 'two'])
})
