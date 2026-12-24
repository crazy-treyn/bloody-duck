// Private remote files never carry credentials in DuckDB SQL, settings or
// registered URLs. The host registers each alias under a non-routable HTTPS
// name and sends a separate grant to the private worker. Every file access
// gets a fresh view of the current grant, and both presigned and temporary-S3
// modes use our own strict ranged-XHR path: signing stays in the pinned
// upstream helper, while every response is verified before any byte is
// exposed to DuckDB.

import { PRIVATE_URL_PREFIX } from './grants.mjs'
import {
  privateHttpsOrigin,
  privateHttpsUrl,
  privateS3DefaultHost,
  privateS3Domain,
  privateS3Region,
  privateS3Uri,
} from './private.mjs'

export { PRIVATE_URL_PREFIX }

const PRIVATE_PATH = /^remote\/[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/
const UNSAFE_URL = /[\s\u0000-\u001f\u007f]/
const EMPTY_GRANT = Object.freeze({ entries: new Map(), session: null })

class PrivateAccessError extends Error {}

function invalidGrant(message = 'Invalid private grant') {
  throw new TypeError(message)
}

function validatePresignedUrl(value) {
  try {
    privateHttpsUrl(value)
  } catch {
    invalidGrant('Invalid private presigned URL')
  }
  return value
}

function validateObjectUrl(value) {
  try {
    privateS3Uri(value)
  } catch {
    invalidGrant('Invalid private object URL')
  }
  return value
}

// Session endpoints are either a regional AWS host name (virtual-hosted
// style) or a canonical HTTPS origin used for path-style requests. Anything
// else is rejected here too, so the worker never signs for plain HTTP or a
// path/query/userinfo variant even if a grant arrives out of band.
function validateEndpoint(endpoint, region) {
  try {
    privateS3Region(region)
  } catch {
    invalidGrant('Invalid private session')
  }
  const domain = privateS3Domain(region)
  if (endpoint === privateS3DefaultHost(region) || endpoint === 's3-' + region + '.' + domain) {
    return endpoint
  }
  let origin
  try {
    origin = privateHttpsOrigin(endpoint)
  } catch {
    invalidGrant('Invalid private session')
  }
  if (origin !== endpoint) invalidGrant('Invalid private session')
  return endpoint
}

function validateSession(session, now) {
  if (session === null) return null
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    invalidGrant('Invalid private session')
  }
  for (const field of ['region', 'endpoint', 'accessKeyId', 'secretAccessKey', 'sessionToken']) {
    const value = session[field]
    if (typeof value !== 'string' || !value || UNSAFE_URL.test(value)) {
      invalidGrant('Invalid private session')
    }
  }
  const endpoint = validateEndpoint(session.endpoint, session.region)
  const expiration = session.expiration
  if (!(expiration instanceof Date) || !Number.isFinite(expiration.getTime())) {
    invalidGrant('Invalid private session')
  }
  const expirationMs = expiration.getTime()
  if (expirationMs <= now()) invalidGrant('Private session is expired')
  return Object.freeze({
    region: session.region,
    endpoint,
    accessKeyId: session.accessKeyId,
    secretAccessKey: session.secretAccessKey,
    sessionToken: session.sessionToken,
    expiration: expirationMs,
  })
}

function validateGrant(snapshot, now) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    invalidGrant()
  }
  for (const key of Object.keys(snapshot)) {
    if (key !== 'presigned' && key !== 'objects' && key !== 'session') invalidGrant()
  }
  const { presigned, objects, session } = snapshot
  if (!Array.isArray(presigned) || !Array.isArray(objects)) invalidGrant()
  const entries = new Map()
  function add(kind, item, validateUrl) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) invalidGrant()
    const { path, url } = item
    if (typeof path !== 'string' || !PRIVATE_PATH.test(path)) {
      invalidGrant('Invalid private alias')
    }
    if (entries.has(path)) invalidGrant('Duplicate private alias')
    entries.set(path, Object.freeze({ kind, url: validateUrl(url) }))
  }
  for (const item of presigned) add('presigned', item, validatePresignedUrl)
  for (const item of objects) add('object', item, validateObjectUrl)
  const currentSession = validateSession(session, now)
  if (objects.length && !currentSession) invalidGrant('Private objects require a session')
  return Object.freeze({ entries, session: currentSession })
}

function privateAlias(raw) {
  if (!raw || typeof raw !== 'object') return null
  const { fileName, dataUrl } = raw
  if (typeof fileName !== 'string' || typeof dataUrl !== 'string') return null
  if (dataUrl !== PRIVATE_URL_PREFIX + fileName || !PRIVATE_PATH.test(fileName)) return null
  return fileName
}

// Internal-only view. It is never returned by runtime.getFileInfo, so
// upstream methods we do not override keep seeing the virtual alias and cannot
// read the signed URL, session token or signing key.
function viewFor(path, grant, now) {
  const entry = grant.entries.get(path)
  if (!entry) return null
  if (entry.kind === 'presigned') return Object.freeze({ kind: 'presigned', url: entry.url })
  const session = grant.session
  if (!session || session.expiration <= now()) return null
  return Object.freeze({
    kind: 'object',
    url: entry.url,
    s3: Object.freeze({
      region: session.region,
      endpoint: session.endpoint,
      accessKeyId: session.accessKeyId,
      secretAccessKey: session.secretAccessKey,
      sessionToken: session.sessionToken,
    }),
  })
}

function metadata(mod, size, data, modified) {
  let result
  try {
    result = mod._malloc(3 * 8) >>> 0
  } catch {
    throw new PrivateAccessError('Private file metadata allocation failed')
  }
  if (!result || (result & 7) !== 0 || (result >>> 3) + 3 > mod.HEAPF64.length) {
    throw new PrivateAccessError('Private file metadata allocation failed')
  }
  const index = result >>> 3
  mod.HEAPF64[index] = size
  mod.HEAPF64[index + 1] = data
  mod.HEAPF64[index + 2] = modified
  return result
}

function header(xhr, name) {
  try {
    return xhr.getResponseHeader(name)
  } catch {
    return null
  }
}

function contentLength(xhr) {
  const value = header(xhr, 'Content-Length')
  if (value === null) return null
  const text = value.trim()
  if (!/^[0-9]+$/.test(text)) {
    throw new PrivateAccessError('Private file returned an invalid length')
  }
  const length = Number(text)
  if (!Number.isSafeInteger(length)) {
    throw new PrivateAccessError('Private file returned an invalid length')
  }
  return length
}

function parseContentRange(value) {
  if (typeof value !== 'string') return null
  const match = /^bytes\s+([0-9]+)-([0-9]+)\/([0-9]+)$/i.exec(value.trim())
  if (!match) return null
  const first = Number(match[1])
  const last = Number(match[2])
  const total = Number(match[3])
  if (
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    first > last ||
    last >= total
  ) {
    return null
  }
  return { first, last, total }
}

function parseModificationTime(xhr) {
  const value = header(xhr, 'Last-Modified')
  if (!value) return 0
  const millis = Date.parse(value)
  return Number.isFinite(millis) ? millis / 1000 : 0
}

function denied(xhr) {
  if (xhr.status === 401 || xhr.status === 403) {
    throw new PrivateAccessError('Private file access was denied (HTTP ' + xhr.status + ')')
  }
}

function objectHttpUrl(view, getHTTPUrl) {
  let url
  try {
    url = getHTTPUrl(view.s3, view.url)
  } catch {
    throw new PrivateAccessError('Private file endpoint is invalid')
  }
  let parsed
  try {
    parsed = privateHttpsUrl(url)
  } catch {
    throw new PrivateAccessError('Private file endpoint is invalid')
  }
  if (parsed.search || parsed.pathname.endsWith('/')) {
    throw new PrivateAccessError('Private file endpoint is invalid')
  }
  return url
}

// Synchronous XHR is required by the blocking file API, and the worker is its
// only environment. XHR follows redirects transparently, so a changed
// responseURL means the browser already contacted another origin and may have
// received bytes from it. Reject it before inspecting status or body and never
// copy post-redirect bytes. CSP connect-src remains important: it must pin the
// allowed object origins so the browser cannot follow redirects off them.
function request(view, method, range, io) {
  const url = view.kind === 'object' ? objectHttpUrl(view, io.getHTTPUrl) : view.url
  const xhr = io.makeXHR()
  xhr.open(method, url, false)
  if (method === 'GET') xhr.responseType = 'arraybuffer'
  if (view.kind === 'object') io.addS3Headers(xhr, view.s3, view.url, method)
  xhr.setRequestHeader('Range', range)
  xhr.send(null)
  if (xhr.responseURL !== url) {
    throw new PrivateAccessError('Private file request was redirected')
  }
  return xhr
}

function getRange(view, first, last, expectedTotal, io) {
  const width = last - first + 1
  const xhr = request(view, 'GET', 'bytes=' + first + '-' + last, io)
  denied(xhr)
  if (xhr.status !== 206) {
    throw new PrivateAccessError('Private file requires an HTTP 206 partial response')
  }
  const range = parseContentRange(header(xhr, 'Content-Range'))
  if (!range || range.first !== first || range.last !== last) {
    throw new PrivateAccessError('Private file returned an invalid byte range')
  }
  if (expectedTotal !== undefined && range.total !== expectedTotal) {
    throw new PrivateAccessError('Private file size changed between reads')
  }
  if (contentLength(xhr) !== width) {
    throw new PrivateAccessError('Private file returned an invalid length')
  }
  if (!(xhr.response instanceof ArrayBuffer)) {
    throw new PrivateAccessError('Private file response is not readable')
  }
  const body = new Uint8Array(xhr.response)
  if (body.byteLength !== width) {
    throw new PrivateAccessError('Private file returned an invalid range body')
  }
  return { body, total: range.total, modified: parseModificationTime(xhr) }
}

function probeObject(view, io) {
  const xhr = request(view, 'HEAD', 'bytes=0-', io)
  denied(xhr)
  if (xhr.status === 206) {
    const range = parseContentRange(header(xhr, 'Content-Range'))
    if (!range || range.first !== 0 || range.last !== range.total - 1) {
      throw new PrivateAccessError('Private file returned an invalid byte range')
    }
    const length = contentLength(xhr)
    if (length !== null && length !== range.total) {
      throw new PrivateAccessError('Private file returned an invalid length')
    }
    return { total: range.total, modified: parseModificationTime(xhr) }
  }
  if (xhr.status === 200) {
    // AWS HEAD may ignore Range and return the full object length. Require a
    // trustworthy Content-Length and no contradictory Content-Range header.
    if (header(xhr, 'Content-Range') !== null) {
      throw new PrivateAccessError('Private file returned an invalid byte range')
    }
    const length = contentLength(xhr)
    if (length === null || length < 1) {
      throw new PrivateAccessError('Private file returned an invalid length')
    }
    return { total: length, modified: parseModificationTime(xhr) }
  }
  throw new PrivateAccessError('Private file HEAD request failed (HTTP ' + xhr.status + ')')
}

function openPrivate(mod, view, io) {
  let probe
  if (view.kind === 'presigned') {
    // Presigned GET URLs are single-method capabilities; never probe with HEAD.
    probe = getRange(view, 0, 0, undefined, io)
  } else {
    probe = probeObject(view, io)
  }
  return { ptr: metadata(mod, probe.total, 0, probe.modified), total: probe.total }
}

function readRange(mod, buffer, bytes, location, total) {
  if (
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    !Number.isSafeInteger(location) ||
    location < 0 ||
    !Number.isSafeInteger(buffer) ||
    buffer < 0 ||
    !(mod.HEAPU8 instanceof Uint8Array)
  ) {
    throw new PrivateAccessError('Private file range is invalid')
  }
  const end = location + bytes - 1
  if (!Number.isSafeInteger(end) || end < location || end >= total) {
    throw new PrivateAccessError('Private file range is invalid')
  }
  if (buffer > mod.HEAPU8.byteLength || bytes > mod.HEAPU8.byteLength - buffer) {
    throw new PrivateAccessError('Private file read buffer is invalid')
  }
  return end
}

function safeMessage(error, fallback) {
  return error instanceof PrivateAccessError ? error.message : fallback
}

/** Install private-alias overrides on a BROWSER_RUNTIME-shaped object. */
export function installPrivateRuntime({
  runtime,
  FileFlags,
  addS3Headers,
  getHTTPUrl,
  createXHR = () => new XMLHttpRequest(),
  now = () => Date.now(),
}) {
  if (!runtime || typeof runtime !== 'object') throw new TypeError('Missing DuckDB runtime')
  if (!FileFlags) throw new TypeError('Missing DuckDB runtime constants')
  if (typeof addS3Headers !== 'function' || typeof getHTTPUrl !== 'function') {
    throw new TypeError('Missing private S3 helpers')
  }
  const baseGetFileInfo = runtime.getFileInfo
  const baseOpenFile = runtime.openFile
  const baseReadFile = runtime.readFile
  const baseWriteFile = runtime.writeFile
  const baseTruncateFile = runtime.truncateFile
  for (const method of [baseGetFileInfo, baseOpenFile, baseReadFile, baseWriteFile, baseTruncateFile]) {
    if (typeof method !== 'function') throw new TypeError('Missing DuckDB runtime file methods')
  }
  const io = { makeXHR: createXHR, addS3Headers, getHTTPUrl }
  let grant = EMPTY_GRANT
  const probes = new Map()

  const writeFlags =
    (FileFlags.FILE_FLAGS_WRITE || 0) |
    (FileFlags.FILE_FLAGS_APPEND || 0) |
    (FileFlags.FILE_FLAGS_FILE_CREATE || 0) |
    (FileFlags.FILE_FLAGS_FILE_CREATE_NEW || 0) |
    (FileFlags.FILE_FLAGS_EXCLUSIVE_CREATE || 0)

  function inspect(mod, fileId) {
    const raw = baseGetFileInfo.call(runtime, mod, fileId)
    const path = privateAlias(raw)
    if (!path) return { path: null }
    return { path, view: viewFor(path, grant, now) }
  }

  runtime.openFile = function openFile(mod, fileId, flags) {
    const info = inspect(mod, fileId)
    if (!info.path) return baseOpenFile.call(runtime, mod, fileId, flags)
    if (!info.view) throw new PrivateAccessError('Private file is not available')
    if ((flags & writeFlags) !== 0 || (flags & FileFlags.FILE_FLAGS_READ) === 0) {
      throw new PrivateAccessError('Private files are read-only')
    }
    probes.delete(fileId)
    try {
      const opened = openPrivate(mod, info.view, io)
      probes.set(fileId, { path: info.path, total: opened.total })
      return opened.ptr
    } catch (error) {
      throw new PrivateAccessError(safeMessage(error, 'Private file could not be opened'))
    }
  }

  runtime.readFile = function readFile(mod, fileId, buffer, bytes, location) {
    if (bytes === 0) return 0
    const info = inspect(mod, fileId)
    if (!info.path) return baseReadFile.call(runtime, mod, fileId, buffer, bytes, location)
    if (!info.view) throw new PrivateAccessError('Private file is not available')
    try {
      const probe = probes.get(fileId)
      if (!probe || probe.path !== info.path) {
        throw new PrivateAccessError('Private file is not open')
      }
      const end = readRange(mod, buffer, bytes, location, probe.total)
      const result = getRange(info.view, location, end, probe.total, io)
      mod.HEAPU8.set(result.body, buffer)
      return result.body.byteLength
    } catch (error) {
      throw new PrivateAccessError(safeMessage(error, 'Private file could not be read'))
    }
  }

  runtime.writeFile = function writeFile(mod, fileId, buffer, bytes, location) {
    if (inspect(mod, fileId).path) throw new PrivateAccessError('Private files are read-only')
    return baseWriteFile.call(runtime, mod, fileId, buffer, bytes, location)
  }

  runtime.truncateFile = function truncateFile(mod, fileId, newSize) {
    if (inspect(mod, fileId).path) throw new PrivateAccessError('Private files are read-only')
    return baseTruncateFile.call(runtime, mod, fileId, newSize)
  }

  return {
    setGrant(snapshot) {
      const next = validateGrant(snapshot, now)
      grant = next
      for (const [fileId, probe] of probes) {
        if (!next.entries.has(probe.path)) probes.delete(fileId)
      }
    },
    paths() {
      return [...grant.entries.keys()]
    },
    clear() {
      grant = EMPTY_GRANT
      probes.clear()
    },
  }
}
