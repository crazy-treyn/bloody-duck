const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/
const URL_TEXT = /^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/
const UNRESERVED = /^[A-Za-z0-9._~-]+$/
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const REGION = /^(?:[a-z]{2}|eusc)(?:-[a-z]+)+-[1-9]\d*$/
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const MAX_MARGIN = 60_000

function urlOf(value) {
  try {
    return new URL(value)
  } catch {
    throw TypeError('Expected an HTTPS URL')
  }
}

function aliasPath(name) {
  if (typeof name !== 'string' || !ALIAS.test(name)) {
    throw TypeError('Expected a simple file name without a path or URL')
  }
  return 'remote/' + name
}

// Public files keep the original URL API acceptance (including unicode and
// raw spaces), canonicalized through url.href, without userinfo or fragments.
function publicHref(value) {
  if (typeof value !== 'string' || value.includes('#')) throw TypeError('Expected an HTTPS URL')
  const url = urlOf(value)
  const authority = value.slice(value.indexOf('://') + 3).split(/[/?]/)[0]
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || authority.includes('@')) {
    throw TypeError('Expected an HTTPS URL without user information or fragment')
  }
  return url.href
}

// Signed URLs and origins are used verbatim. Require the input to equal its
// platform-canonical form so ambiguous hosts, ports, paths and dot segments fail.
// Exported for the private worker runtime so host and worker validation stay
// identical; private.mjs is not re-exported from the public host entry point.
export function privateHttpsUrl(value, originOnly = false) {
  if (
    typeof value !== 'string' ||
    !URL_TEXT.test(value) ||
    value.includes('#') ||
    /%(?![0-9A-Fa-f]{2})/.test(value)
  ) {
    throw TypeError('Expected an HTTPS URL')
  }
  const url = urlOf(value)
  if (
    url.protocol !== 'https:' ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.hash ||
    url.port === '0'
  ) {
    throw TypeError('Expected an HTTPS URL without user information or fragment')
  }
  const host = url.hostname
  if (
    host[0] === '['
      ? !/^\[[0-9a-f:.]+\]$/.test(host)
      : host.length > 253 || !host.split('.').every((l) => LABEL.test(l))
  ) {
    throw TypeError('Expected an HTTPS URL with a valid host')
  }
  if (
    originOnly
      ? value !== url.origin && value !== url.origin + '/'
      : value !== url.href && value !== url.origin + url.search
  ) {
    throw TypeError(originOnly ? 'Expected an HTTPS origin' : 'Expected an HTTPS URL with a canonical path')
  }
  return url
}

export function privateHttpsOrigin(value) {
  return privateHttpsUrl(value, true).origin
}

export function privateS3Uri(value) {
  if (typeof value !== 'string' || !value.startsWith('s3://')) {
    throw TypeError('Expected an s3://bucket/key URI')
  }
  const [bucket, ...parts] = value.slice(5).split('/')
  const key = parts.join('/')
  if (!bucket || !key) throw TypeError('Expected an s3://bucket/key URI')
  if (
    !BUCKET.test(bucket) ||
    bucket.includes('..') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bucket) ||
    /^(?:xn--|sthree-|amzn-s3-demo-)/.test(bucket) ||
    /(?:-s3alias|--ol-s3|--x-s3|--table-s3)$/.test(bucket)
  ) {
    throw TypeError('Invalid S3 bucket name')
  }
  if (key.length > 1024) throw TypeError('Invalid S3 object key')
  if (!key.split('/').every((part) => UNRESERVED.test(part) && part !== '.' && part !== '..')) {
    throw TypeError('S3 object keys must use simple unreserved path segments')
  }
  return bucket
}

export function privateS3Region(value) {
  if (
    typeof value !== 'string' ||
    value.length > 32 ||
    !REGION.test(value) ||
    /^(?:us-iso|us-isob|us-isof|eu-isoe)-/.test(value)
  ) {
    throw TypeError('Invalid S3 region')
  }
  return value
}

export function privateS3Domain(region) {
  if (region.startsWith('cn-')) return 'amazonaws.com.cn'
  if (region.startsWith('eusc-')) return 'amazonaws.eu'
  return 'amazonaws.com'
}

export function privateS3DefaultHost(region) {
  return 's3.' + region + '.' + privateS3Domain(region)
}

function s3Options(s3) {
  if (!s3 || typeof s3 !== 'object' || Array.isArray(s3)) throw TypeError('s3 must be an object')
  if (Object.keys(s3).some((key) => !['region', 'credentials', 'endpoint'].includes(key))) {
    throw TypeError('Unexpected S3 option')
  }
  privateS3Region(s3.region)
  if (typeof s3.credentials !== 'function') {
    throw TypeError('S3 credentials must be a provider function')
  }
  if (s3.endpoint === undefined) return { region: s3.region, credentials: s3.credentials }
  try {
    return { region: s3.region, credentials: s3.credentials, endpoint: privateHttpsOrigin(s3.endpoint) }
  } catch {
    throw TypeError('Invalid S3 endpoint: expected a secure HTTPS origin')
  }
}

function expirationTime(value, label) {
  let ms
  try {
    if (Object.prototype.toString.call(value) !== '[object Date]') throw 0
    ms = Date.prototype.getTime.call(value)
  } catch {
    throw TypeError(label + ' must be a valid Date')
  }
  if (!Number.isFinite(ms)) throw TypeError(label + ' must be a finite Date')
  return ms
}

async function providerFields(provider, label, names) {
  let result
  try {
    result = await provider()
  } catch {
    throw Error(label + ' provider failed')
  }
  try {
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw 0
    return names.map((name) => result[name])
  } catch {
    throw Error('Invalid ' + label + ' provider result')
  }
}

async function resolveCredentials(provider) {
  const [accessKeyId, secretAccessKey, sessionToken, expiration] = await providerFields(
    provider,
    'S3 credential',
    ['accessKeyId', 'secretAccessKey', 'sessionToken', 'expiration']
  )
  for (const [field, value] of [
    ['accessKeyId', accessKeyId],
    ['secretAccessKey', secretAccessKey],
    ['sessionToken', sessionToken],
  ]) {
    if (typeof value !== 'string' || !/^[\x21-\x7e]+$/.test(value)) {
      throw TypeError('S3 credential ' + field + ' must be a nonempty string')
    }
  }
  const ms = expirationTime(expiration, 'S3 credential expiration')
  if (ms <= Date.now()) throw Error('S3 credential expiration is not in the future')
  return { accessKeyId, secretAccessKey, sessionToken, ms }
}

async function resolvePresigned(provider, expected) {
  const [url, expiration] = await providerFields(provider, 'Presigned URL', ['url', 'expiration'])
  const parsed = privateHttpsUrl(url)
  const ms = expirationTime(expiration, 'Presigned URL expiration')
  if (ms <= Date.now()) throw Error('Presigned URL expiration is not in the future')
  const grant = { origin: parsed.origin, pathname: parsed.pathname }
  if (expected && (grant.origin !== expected.origin || grant.pathname !== expected.pathname)) {
    throw Error('Presigned URL renewal must keep the same origin and pathname')
  }
  return { url, ms, grant }
}

export function privateFiles(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw TypeError('Expected private file options')
  }
  const { remoteFiles = {}, presignedFiles = {}, s3 } = options
  if (!remoteFiles || typeof remoteFiles !== 'object' || Array.isArray(remoteFiles)) {
    throw TypeError('remoteFiles must map names to HTTPS URLs or S3 URIs')
  }
  if (!presignedFiles || typeof presignedFiles !== 'object' || Array.isArray(presignedFiles)) {
    throw TypeError('presignedFiles must map names to HTTPS URLs or URL providers')
  }
  const s3Config = s3 === undefined ? null : s3Options(s3)
  const publicFiles = {}
  const paths = []
  const objects = []
  const presigned = []
  const seen = new Set()
  const claim = (alias) => {
    if (seen.has(alias)) throw TypeError('File aliases must be distinct')
    seen.add(alias)
    return aliasPath(alias)
  }
  for (const [alias, value] of Object.entries(remoteFiles)) {
    const path = claim(alias)
    if (typeof value !== 'string') throw TypeError('Expected an HTTPS URL or S3 URI')
    if (!value.startsWith('s3://')) publicFiles[alias] = publicHref(value)
    else {
      if (!s3Config) throw TypeError('S3 files require an s3 configuration')
      objects.push({ path, url: value, bucket: privateS3Uri(value) })
      paths.push(path)
    }
  }
  for (const [alias, value] of Object.entries(presignedFiles)) {
    const path = claim(alias)
    if (typeof value === 'string') {
      privateHttpsUrl(value)
      presigned.push({ path, url: value })
    } else if (typeof value === 'function') presigned.push({ path, provider: value })
    else throw TypeError('Expected an HTTPS URL or an async URL provider')
    paths.push(path)
  }

  const s3Endpoint = s3Config
    ? (s3Config.endpoint ??
      (objects.some(({ bucket }) => bucket.includes('.')) ? 'https://' : '') +
        privateS3DefaultHost(s3Config.region))
    : null
  let current = null
  let currentPromise = null
  let expiresAt = Infinity
  let refreshAt = Infinity
  let flight = null
  let grants = new Map()

  async function refresh(token) {
    const previous = grants
    const [creds, ...resolved] = await Promise.all([
      s3Config && objects.length ? resolveCredentials(s3Config.credentials) : null,
      ...presigned.map((entry) =>
        entry.provider ? resolvePresigned(entry.provider, previous.get(entry.path)) : null
      ),
    ])
    if (token.detached) throw Error('Private file preparation was cancelled')
    const now = Date.now()
    let nextExpires = Infinity
    let nextRefresh = Infinity
    const deadline = (ms) => {
      if (ms <= now) throw Error('Private object credentials expired before use')
      nextExpires = Math.min(nextExpires, ms)
      nextRefresh = Math.min(nextRefresh, ms - Math.min(MAX_MARGIN, (ms - now) / 4))
    }
    if (creds) deadline(creds.ms)
    const nextGrants = new Map(previous)
    const entries = presigned.map((entry, i) => {
      if (!entry.provider) return { path: entry.path, url: entry.url }
      const result = resolved[i]
      deadline(result.ms)
      nextGrants.set(entry.path, result.grant)
      return { path: entry.path, url: result.url }
    })
    const next = {
      presigned: entries,
      objects: objects.map(({ path, url }) => ({ path, url })),
      session: creds && {
        region: s3Config.region,
        endpoint: s3Endpoint,
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        sessionToken: creds.sessionToken,
        expiration: new Date(creds.ms),
      },
    }
    current = next
    expiresAt = nextExpires
    refreshAt = nextRefresh
    grants = nextGrants
    return next
  }

  function prepare(signal) {
    const now = Date.now()
    if (signal?.aborted) return Promise.reject(Error('Private file preparation was cancelled'))
    if (current && now < expiresAt && now < refreshAt) return currentPromise ?? Promise.resolve(current)
    if (flight) return flight.promise
    const token = { detached: false }
    const run = refresh(token)
    const entry = { promise: run, token }
    flight = entry
    const detach = () => {
      token.detached = true
      if (flight === entry) flight = null
    }
    if (signal) {
      if (signal.aborted) detach()
      else signal.addEventListener('abort', detach, { once: true })
    }
    const clear = () => {
      signal?.removeEventListener('abort', detach)
      if (flight === entry) flight = null
    }
    run.then(
      (value) => {
        if (current === value) currentPromise = run
      },
      () => {}
    )
    run.then(clear, clear)
    return run
  }

  return { publicFiles, paths, prepare }
}
