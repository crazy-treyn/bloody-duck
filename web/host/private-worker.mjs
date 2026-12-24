import { AsyncDuckDBDispatcher } from '@duckdb/duckdb-wasm'
import { BROWSER_RUNTIME, DuckDBDataProtocol, FileFlags, createDuckDB } from '@duckdb/duckdb-wasm/blocking'
import { addS3Headers, getHTTPUrl } from 'duckdb-wasm:s3'
import { PRIVATE_URL_PREFIX, installPrivateRuntime } from './private-runtime.mjs'

const GRANT_KEY = 'duckdbBloodPrivate'

const privateRuntime = installPrivateRuntime({
  runtime: BROWSER_RUNTIME,
  FileFlags,
  addS3Headers,
  getHTTPUrl,
})

const logger = { log() {} }
let bindings = null
let appliedPaths = []
let grantedPaths = []
let invalidationPending = false

// The DuckDB web filesystem caches remote file data by registered name. A
// changed private grant must invalidate those cached names so a new signed
// URL is used and a revoked or expired grant cannot serve cached bytes.
// Re-registering only the virtual alias keeps real URLs and credentials out of
// DuckDB's registry and leaves unrelated files untouched.
function dropPrivateFiles(paths) {
  for (const path of new Set(paths)) {
    try {
      bindings.dropFile(path)
    } catch {
      // A path that was never registered has no cached data to invalidate.
    }
  }
}

function invalidatePrivateFiles(previousPaths, nextPaths) {
  const next = new Set(nextPaths)
  const affected = new Set([...previousPaths, ...nextPaths])
  for (const path of affected) {
    try {
      bindings.dropFile(path)
    } catch {
      // Re-registering below restores the virtual alias.
    }
    if (next.has(path)) {
      bindings.registerFileURL(path, PRIVATE_URL_PREFIX + path, DuckDBDataProtocol.HTTP, false)
    }
  }
}

function failClosed() {
  privateRuntime.clear()
  if (bindings) dropPrivateFiles([...appliedPaths, ...grantedPaths])
  appliedPaths = []
  grantedPaths = []
  invalidationPending = false
}

function flushInvalidation() {
  if (!invalidationPending || !bindings || bindings.queriesInFlight()) return
  const previous = appliedPaths
  invalidationPending = false
  try {
    invalidatePrivateFiles(appliedPaths, grantedPaths)
    appliedPaths = grantedPaths
  } catch {
    appliedPaths = previous
    failClosed()
  }
}

class PrivateWorkerDispatcher extends AsyncDuckDBDispatcher {
  async instantiate(mainModule, _pthreadWorker, progress) {
    const instance = await createDuckDB({ base: { mainModule } }, logger, BROWSER_RUNTIME)
    await instance.instantiate(progress)
    bindings = instance
    return instance
  }

  postMessage(response, transfer) {
    globalThis.postMessage(response, transfer)
  }

  log() {}
}

const dispatcher = new PrivateWorkerDispatcher()

function isPrivateGrant(data) {
  return data !== null && typeof data === 'object' && Object.prototype.hasOwnProperty.call(data, GRANT_KEY)
}

globalThis.addEventListener('message', (event) => {
  const data = event.data
  if (!isPrivateGrant(data)) {
    flushInvalidation()
    dispatcher.onMessage(data)
    return
  }
  const port = event.ports && event.ports[0]
  let accepted = false
  let valid = false
  try {
    privateRuntime.setGrant(data[GRANT_KEY])
    valid = true
  } catch {
    valid = false
  }
  if (valid) {
    try {
      const nextPaths = privateRuntime.paths()
      grantedPaths = nextPaths
      if (!bindings) {
        // Nothing has been registered or cached yet. Track the virtual names
        // so the first later rotation still invalidates them.
        appliedPaths = nextPaths
        invalidationPending = false
        accepted = true
      } else if (bindings.queriesInFlight()) {
        // An active query keeps its open file; reads use the fresh grant view.
        // Invalidate cached names before the next query once it is idle.
        invalidationPending = true
        accepted = true
      } else {
        invalidatePrivateFiles(appliedPaths, grantedPaths)
        appliedPaths = grantedPaths
        invalidationPending = false
        accepted = true
      }
    } catch {
      // Invalidating the native file cache failed after accepting the new
      // grant. Fail closed rather than leave old or unknown access usable.
      failClosed()
      accepted = false
    }
  }
  if (!port) return
  try {
    port.postMessage(accepted)
    port.close()
  } catch {
    // The grant is already applied or rejected; a closed/transferred port has
    // no other side channel and must never fall back to worker postMessage.
  }
})
