// Synthetic input validation tests for checks/private-aws.mjs. Uses fake
// credentials and never contacts AWS or starts a browser.
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseInput } from './private-aws.mjs'

const ACCESS = 'AKIAEXAMPLEACCESS123'
const SECRET = 'FAKE_SECRET_KEY_DO_NOT_LEAK'
const TOKEN = 'FAKE_SESSION_TOKEN_DO_NOT_LEAK'
const SIGNATURE = 'a'.repeat(64)
const DATE = '20261224T120000Z'
const EXPIRATION = '2099-01-01T00:00:00.000Z'

function signedUrl(host, path, { region = 'us-east-1', date = DATE, params = [], mutate } = {}) {
  const url = new URL('https://' + host + path)
  const values = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${ACCESS}/${date.slice(0, 8)}/${region}/s3/aws4_request`],
    ['X-Amz-Date', date],
    ['X-Amz-Expires', '900'],
    ['X-Amz-SignedHeaders', 'host'],
    ['X-Amz-Signature', SIGNATURE],
    ...params,
  ]
  for (const [name, value] of values) url.searchParams.append(name, value)
  if (mutate) mutate(url)
  return url.href
}

function credentials(extra = {}) {
  return {
    accessKeyId: ACCESS,
    secretAccessKey: SECRET,
    sessionToken: TOKEN,
    expiration: EXPIRATION,
    ...extra,
  }
}

function rejects(text, pattern) {
  let error
  try {
    parseInput(text)
  } catch (caught) {
    error = caught
  }
  assert(error, 'Expected input rejection')
  assert.equal(error.cause, undefined)
  const output = String(error.message) + '\n' + String(error.stack)
  for (const value of [ACCESS, SECRET, TOKEN, SIGNATURE, 'LEAK_MARKER', 'X-Amz-Signature']) {
    assert(!output.includes(value), 'Sensitive input leaked in error')
  }
  if (pattern) assert.match(error.message, pattern)
}

test('accepts standard SigV4 presigned GET endpoint forms', () => {
  const cases = [
    ['my-bucket.s3.amazonaws.com', '/dir/data.parquet', 'us-east-1'],
    ['my-bucket.s3.us-west-2.amazonaws.com', '/dir/data.parquet', 'us-west-2'],
    ['my-bucket.s3-us-west-2.amazonaws.com', '/dir/data.parquet', 'us-west-2'],
    ['s3.amazonaws.com', '/my-bucket/dir/data.parquet', 'us-east-1'],
    ['s3.us-east-1.amazonaws.com', '/my-bucket/dir/data.parquet', 'us-east-1'],
    ['s3-us-east-1.amazonaws.com', '/my-bucket/dir/data.parquet', 'us-east-1'],
    ['s3.us-east-1.amazonaws.com', '/my.bucket/dir/data.parquet', 'us-east-1'],
    ['my-bucket.s3.cn-north-1.amazonaws.com.cn', '/dir/data.parquet', 'cn-north-1'],
    ['s3.cn-north-1.amazonaws.com.cn', '/my-bucket/dir/data.parquet', 'cn-north-1'],
    ['my-bucket.s3.eusc-de-east-1.amazonaws.eu', '/dir/data.parquet', 'eusc-de-east-1'],
    ['s3.eusc-de-east-1.amazonaws.eu', '/my-bucket/dir/data.parquet', 'eusc-de-east-1'],
    ['s3-eusc-de-east-1.amazonaws.eu', '/my-bucket/dir/data.parquet', 'eusc-de-east-1'],
  ]
  for (const [host, path, region] of cases) {
    const url = signedUrl(host, path, { region })
    const input = parseInput(JSON.stringify({ url, expectedRows: 12 }))
    assert.equal(input.mode, 'presigned')
    assert.equal(input.origin, 'http://127.0.0.1:4173')
    assert.equal(input.port, 4173)
    assert.equal(input.expectedRows, 12)
    assert.equal(input.presignedUrl, url)
    assert.equal(input.versionId, null)
    assert.deepEqual(input.objectUrls, ['https://' + host + path])
    assert.deepEqual(input.cspSources, ['https://' + host + path])
    assert.equal(input.anonymousUrl, 'https://' + host + path)
    assert.equal(input.credentials, null)
  }
})

test('accepts AWS SDK v3 extra signed query parameters and preserves versionId', () => {
  const versionId = 'v1/2+3='
  const url = signedUrl('my-bucket.s3.us-east-1.amazonaws.com', '/dir/data.parquet', {
    params: [
      ['X-Amz-Security-Token', TOKEN],
      ['X-Amz-Content-Sha256', 'UNSIGNED-PAYLOAD'],
      ['x-amz-checksum-mode', 'ENABLED'],
      ['x-id', 'GetObject'],
      ['versionId', versionId],
      ['response-cache-control', 'no-cache'],
      ['response-content-disposition', 'attachment; filename="data file.parquet"'],
      ['response-content-encoding', 'gzip'],
      ['response-content-language', 'en'],
      ['response-content-type', 'application/octet-stream'],
      ['response-expires', 'Wed, 23 Dec 2026 00:00:00 GMT'],
    ],
  })
  const input = parseInput(JSON.stringify({ url, origin: 'http://localhost:8443' }))
  assert.equal(input.presignedUrl, url)
  assert.equal(input.versionId, versionId)
  assert.equal(input.origin, 'http://localhost:8443')
  assert.equal(input.port, 8443)
  const expected = new URL('https://my-bucket.s3.us-east-1.amazonaws.com/dir/data.parquet')
  expected.searchParams.set('versionId', versionId)
  assert.equal(input.anonymousUrl, expected.href)
  assert(!input.anonymousUrl.includes(TOKEN))
  assert(!input.anonymousUrl.includes(SIGNATURE))
  assert(!input.anonymousUrl.includes('X-Amz-'))
  const hashed = signedUrl('my-bucket.s3.us-east-1.amazonaws.com', '/dir/data.parquet', {
    params: [['X-Amz-Content-Sha256', 'b'.repeat(64)]],
  })
  assert.equal(parseInput(JSON.stringify({ url: hashed })).presignedUrl, hashed)
})

test('accepts s3 URIs with temporary credentials and normalizes endpoints', () => {
  const value = {
    uri: 's3://my-bucket/dir/data.parquet',
    region: 'us-east-1',
    credentials: credentials({ expiration: '2099-01-01T00:00:00.123+05:30' }),
    expectedRows: 100,
    origin: 'http://127.0.0.1:5555',
  }
  const input = parseInput(JSON.stringify(value))
  assert.equal(input.mode, 's3')
  assert.equal(input.origin, 'http://127.0.0.1:5555')
  assert.equal(input.port, 5555)
  assert.equal(input.expectedRows, 100)
  assert.equal(input.presignedUrl, null)
  assert.equal(input.anonymousUrl, null)
  assert.equal(input.uri, value.uri)
  assert.equal(input.region, value.region)
  assert.deepEqual(input.credentials, value.credentials)
  assert.deepEqual(input.objectUrls, [
    'https://my-bucket.s3.us-east-1.amazonaws.com/dir/data.parquet',
    'https://s3.us-east-1.amazonaws.com/my-bucket/dir/data.parquet',
  ])
  assert.deepEqual(input.cspSources, input.objectUrls)
  assert.doesNotThrow(() =>
    parseInput(
      JSON.stringify({
        uri: 's3://my-bucket/key',
        region: 'cn-north-1',
        credentials: credentials(),
      })
    )
  )
  const china = parseInput(
    JSON.stringify({
      uri: 's3://my-bucket/key',
      region: 'cn-north-1',
      credentials: credentials(),
    })
  )
  assert.equal(china.objectUrls[0], 'https://my-bucket.s3.cn-north-1.amazonaws.com.cn/key')
  const sovereign = parseInput(
    JSON.stringify({
      uri: 's3://my-bucket/key',
      region: 'eusc-de-east-1',
      credentials: credentials(),
    })
  )
  assert.deepEqual(sovereign.objectUrls, [
    'https://my-bucket.s3.eusc-de-east-1.amazonaws.eu/key',
    'https://s3.eusc-de-east-1.amazonaws.eu/my-bucket/key',
  ])
})

test('rejects unsafe destinations, parameters and malformed inputs without leaks', () => {
  const good = signedUrl('my-bucket.s3.us-east-1.amazonaws.com', '/dir/data.parquet')
  assert.doesNotThrow(() => parseInput(JSON.stringify({ url: good })))
  const variants = {
    http: signedUrl('my-bucket.s3.us-east-1.amazonaws.com', '/dir/data.parquet').replace('https:', 'http:'),
    foreignHost: signedUrl('evil.example', '/LEAK_MARKER'),
    lookalikeHost: signedUrl('my-bucket.s3.amazonaws.com.evil.example', '/LEAK_MARKER'),
    bucketDot: signedUrl('my.bucket.s3.amazonaws.com', '/LEAK_MARKER'),
    userInfo: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER').replace(
      'https://',
      'https://user:pass@'
    ),
    port: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER').replace('.com/', '.com:8443/'),
    fragment: good + '#LEAK_MARKER',
    inheritedParameter: good + '&constructor=LEAK_MARKER',
    dotSegment: good.replace('/dir/data.parquet', '/a/../LEAK_MARKER'),
    encodedDot: good.replace('/dir/data.parquet', '/%2e%2e/LEAK_MARKER'),
    doubleSlash: signedUrl('my-bucket.s3.amazonaws.com', '//LEAK_MARKER'),
    trailingSlash: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER/'),
    encodedControl: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER%0a'),
    unknownParam: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', { params: [['other', 'x']] }),
    unknownAmz: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', { params: [['X-Amz-Extra', 'x']] }),
    badXid: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', { params: [['x-id', 'PutObject']] }),
    badChecksum: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      params: [['x-amz-checksum-mode', 'enabled']],
    }),
    badSha: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      params: [['X-Amz-Content-Sha256', 'LEAK_MARKER']],
    }),
    badVersion: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      params: [['versionId', 'LEAK MARKER']],
    }),
    badResponse: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      params: [['response-content-type', 'bad\tvalue']],
    }),
    duplicateRequired: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      params: [['X-Amz-Signature', SIGNATURE]],
    }),
    duplicateExtra: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      params: [
        ['x-id', 'GetObject'],
        ['x-id', 'GetObject'],
      ],
    }),
    missingSignature: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      mutate(url) {
        url.searchParams.delete('X-Amz-Signature')
      },
    }),
    badAlgorithm: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      mutate(url) {
        url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA1')
      },
    }),
    badCredential: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      mutate(url) {
        url.searchParams.set('X-Amz-Credential', 'LEAK_MARKER')
      },
    }),
    wrongRegion: signedUrl('my-bucket.s3.us-east-1.amazonaws.com', '/LEAK_MARKER', { region: 'us-west-2' }),
    standardOnSovereign: signedUrl('my-bucket.s3.us-east-1.amazonaws.eu', '/LEAK_MARKER', {
      region: 'us-east-1',
    }),
    sovereignOnStandard: signedUrl('my-bucket.s3.eusc-de-east-1.amazonaws.com', '/LEAK_MARKER', {
      region: 'eusc-de-east-1',
    }),
    sovereignOnChina: signedUrl('my-bucket.s3.eusc-de-east-1.amazonaws.com.cn', '/LEAK_MARKER', {
      region: 'eusc-de-east-1',
    }),
    chinaOnSovereign: signedUrl('my-bucket.s3.cn-north-1.amazonaws.eu', '/LEAK_MARKER', {
      region: 'cn-north-1',
    }),
    sovereignRegionOnStandard: signedUrl('my-bucket.s3.us-east-1.amazonaws.com', '/LEAK_MARKER', {
      region: 'eusc-de-east-1',
    }),
    badDate: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', { date: '20260230T120000Z' }),
    dateMismatch: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      mutate(url) {
        url.searchParams.set('X-Amz-Date', '20261223T120000Z')
      },
    }),
    badExpiry: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      mutate(url) {
        url.searchParams.set('X-Amz-Expires', '604801')
      },
    }),
    badSignedHeaders: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      mutate(url) {
        url.searchParams.set('X-Amz-SignedHeaders', 'range')
      },
    }),
    badSignature: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      mutate(url) {
        url.searchParams.set('X-Amz-Signature', 'LEAK_MARKER')
      },
    }),
    badToken: signedUrl('my-bucket.s3.amazonaws.com', '/LEAK_MARKER', {
      params: [['X-Amz-Security-Token', 'LEAK MARKER']],
    }),
  }
  for (const url of Object.values(variants)) {
    rejects(
      JSON.stringify({ url }),
      /URL|S3|SigV4|query|credential|region|date|expiry|header|signature|token|parameter/i
    )
  }

  const expired = credentials({ expiration: '2000-01-01T00:00:00Z', secretAccessKey: SECRET })
  const badInputs = [
    'not json',
    'null',
    '[]',
    JSON.stringify({ url: good, extra: 'LEAK_MARKER' }),
    JSON.stringify({ url: good, origin: 'http://127.0.0.1:0' }),
    JSON.stringify({ url: good, uri: 's3://my-bucket/key', region: 'us-east-1', credentials: credentials() }),
    JSON.stringify({ url: 7 }),
    JSON.stringify({ url: good, expectedRows: -1 }),
    JSON.stringify({ url: good, expectedRows: 1.5 }),
    JSON.stringify({ url: good, expectedRows: '5' }),
    JSON.stringify({ url: good, origin: 'http://evil.example:4173' }),
    JSON.stringify({ url: good, origin: 'https://127.0.0.1:4173' }),
    JSON.stringify({ url: good, origin: 'http://127.0.0.1:4173/path' }),
    JSON.stringify({ url: good, origin: 'http://127.0.0.1:4173?x=1' }),
    JSON.stringify({ url: good, origin: 'http://127.0.0.1' }),
    JSON.stringify({ url: good, origin: 'http://127.0.0.1:4173@evil.example' }),
    JSON.stringify({ expectedRows: 1 }),
    JSON.stringify({ uri: 's3://my-bucket/key', region: 'us-east-1' }),
    JSON.stringify({ uri: 'http://my-bucket/key', region: 'us-east-1', credentials: credentials() }),
    JSON.stringify({ uri: 's3://my-bucket/key', region: 'US-EAST-1', credentials: credentials() }),
    JSON.stringify({ uri: 's3://my-bucket//key', region: 'us-east-1', credentials: credentials() }),
    JSON.stringify({ uri: 's3://my-bucket/../LEAK_MARKER', region: 'us-east-1', credentials: credentials() }),
    JSON.stringify({
      uri: 's3://my-bucket/key',
      region: 'us-east-1',
      credentials: { ...credentials(), extra: 'x' },
    }),
    JSON.stringify({
      uri: 's3://my-bucket/key',
      region: 'us-east-1',
      credentials: credentials({ sessionToken: '' }),
    }),
    JSON.stringify({
      uri: 's3://my-bucket/key',
      region: 'us-east-1',
      credentials: credentials({ expiration: 'not a date' }),
    }),
    JSON.stringify({ uri: 's3://my-bucket/key', region: 'us-east-1', credentials: expired }),
    JSON.stringify({ url: good, secret: SECRET }),
    ' '.repeat(70 * 1024),
  ]
  for (const text of badInputs) rejects(text)
})

test('validation uses no network and no real AWS credentials', (t) => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = (...args) => {
    calls++
    return original(...args)
  }
  t.after(() => {
    globalThis.fetch = original
  })
  const url = signedUrl('my-bucket.s3.us-east-1.amazonaws.com', '/dir/data.parquet')
  assert.equal(parseInput(JSON.stringify({ url })).mode, 'presigned')
  assert.equal(
    parseInput(
      JSON.stringify({
        uri: 's3://my-bucket/dir/data.parquet',
        region: 'us-east-1',
        credentials: credentials(),
      })
    ).mode,
    's3'
  )
  assert.equal(calls, 0)
})
