import { AsyncDuckDB, DuckDBDataProtocol, VoidLogger } from '@duckdb/duckdb-wasm'
import { tableFromIPC } from 'apache-arrow'
import { extensionConfig, loadExtensions } from '../extensions/extensions.mjs'
import { connection, serial } from './connection.mjs'
import { createPrivateAuth, PRIVATE_URL_PREFIX } from './grants.mjs'
import { privateFiles } from './private.mjs'
import { checkSize, copyInput } from './wire.mjs'

const WASM = new URL('duckdb-base.wasm', import.meta.url)
const WORKER = new URL('duckdb-browser-base.worker.js', import.meta.url)
const PRIVATE_WORKER = new URL('duckdb-private.worker.js', import.meta.url)
const MiB = 1024 * 1024

// Only metadata is decoded on the JS side. Application queries
// deliver Arrow IPC without materializing rows in JavaScript.
function scalar(bytes) {
  const table = tableFromIPC(bytes)
  if (table.numCols !== 1 || table.numRows !== 1) throw Error('Expected one metadata value')
  return table.getChildAt(0).get(0)
}

// The upstream worker clears pending tasks on error without rejecting the
// corresponding promises. Reject every outstanding operation on failure,
// including concurrent connections and out-of-band cancellation.
function startWorker(url = WORKER) {
  const worker = new Worker(url)
  const db = new AsyncDuckDB(new VoidLogger(), worker)
  const waiting = new Set()
  const stops = new Set()
  let failure

  function terminate(reason = Error('DuckDB worker terminated')) {
    if (failure) return
    failure = reason
    worker.removeEventListener('error', fail)
    worker.removeEventListener('messageerror', fail)
    db.detach()
    worker.terminate()
    for (const stop of Array.from(stops)) {
      try {
        stop(failure)
      } catch {
        /* termination callbacks must not prevent cleanup */
      }
    }
    stops.clear()
    for (const reject of Array.from(waiting)) reject(failure)
    waiting.clear()
  }

  function fail(event) {
    terminate(Error(event.message || 'DuckDB worker failed'))
  }

  function onStop(callback) {
    if (failure) {
      callback(failure)
      return () => {}
    }
    stops.add(callback)
    return () => stops.delete(callback)
  }

  worker.addEventListener('error', fail)
  worker.addEventListener('messageerror', fail)

  async function run(operation) {
    if (failure) throw failure
    let interrupt
    const stopped = new Promise((_, reject) => {
      interrupt = reject
    })
    waiting.add(interrupt)
    try {
      return await Promise.race([operation(), stopped])
    } finally {
      waiting.delete(interrupt)
    }
  }

  return {
    db,
    run,
    terminate,
    onStop,
    postMessage(message, transfer) {
      if (failure) throw failure
      worker.postMessage(message, transfer)
    },
    get failure() {
      return failure
    },
    get stopped() {
      return !!failure
    },
  }
}

function filePath(name, prefix = 'files/') {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(name)) {
    throw TypeError('Expected a simple file name without a path or URL')
  }
  return prefix + name
}

// privateFiles() has already validated aliases and canonicalized public URLs.
// SQL gets only these aliases, never a general HTTP filesystem or credentials.
function remoteEntries(files) {
  return Object.entries(files).map(([name, url]) => ['remote/' + name, url])
}

// Running statements and open streams keep a DuckDB pending query alive in
// the worker, so the private worker defers file cache invalidation while
// queries are in flight. Before a new statement runs after a grant change,
// wait for stale running statements to finish and interrupt stale streams
// through each connection's own queue. Their completion/discard messages
// release the pending query, letting the worker flush invalidation before the
// new statement starts. A connection that is closing rejects instead.
export async function settleStreams(connections, generation) {
  const pending = []
  for (const conn of connections) pending.push(conn.settle(generation))
  await Promise.all(pending)
}

/** Open an isolated in-memory database. Use trusted SQL and Arrow data. */
export async function openEngine({
  maxBytes = 16 * MiB,
  maxUploadBytes = maxBytes,
  files = false,
  extensions = [],
  remoteFiles = {},
  presignedFiles,
  s3,
  allowFullReads = false,
} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 64 * MiB) {
    throw RangeError('maxBytes must be an integer between 1 and 67108864')
  }
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes < 1 || maxUploadBytes > 64 * MiB) {
    throw RangeError('maxUploadBytes must be an integer between 1 and 67108864')
  }
  if (typeof files !== 'boolean') throw TypeError('files must be a boolean')
  if (typeof allowFullReads !== 'boolean') throw TypeError('allowFullReads must be a boolean')
  const { publicFiles, paths: granted, prepare } = privateFiles({ remoteFiles, presignedFiles, s3 })
  const remote = remoteEntries(publicFiles)
  const privateMode = granted.length > 0
  const config = extensionConfig(extensions)
  const requested = [...extensions]
  const engineWorker = startWorker(privateMode ? PRIVATE_WORKER : WORKER)
  const { db, run, terminate, onStop } = engineWorker
  let grantGeneration = 0
  const privateAuth = privateMode
    ? createPrivateAuth({
        prepare,
        postMessage: (message, transfer) => engineWorker.postMessage(message, transfer),
        onPublish() {
          grantGeneration++
        },
        onStop,
        isStopped: () => engineWorker.stopped,
        failure: () => engineWorker.failure,
      })
    : null
  const timer = setTimeout(() => terminate(Error('DuckDB startup timed out')), 60000)
  let version, platform
  try {
    await run(async () => {
      await db.instantiate(WASM.href)
      await db.open({
        ...config,
        path: ':memory:',
        maximumThreads: 1,
        // The default DECIMAL(38,0) mapping cannot represent every
        // HUGEINT / UHUGEINT. Retain the original 16 bytes and type.
        arrowLosslessConversion: true,
        opfs: { disabled: true },
        filesystem: {
          reliableHeadRequests: true,
          forceFullHTTPReads: false,
          allowFullHTTPReads: allowFullReads,
        },
        query: {
          queryPollingInterval: 4,
          castBigIntToDouble: false,
          castDecimalToDouble: false,
          castTimestampToDate: false,
          castDurationToTime64: false,
        },
      })
      const id = await db.connectInternal()
      await db.runQuery(id, 'SET autoinstall_known_extensions = false')
      await db.runQuery(id, 'SET autoload_known_extensions = false')
      version = scalar(await db.runQuery(id, 'SELECT version()'))
      platform = scalar(await db.runQuery(id, 'PRAGMA platform'))
      if (version !== 'v2.0.1' || platform !== 'wasm_eh') {
        throw Error('Unexpected DuckDB engine: ' + version + ' / ' + platform)
      }
      await loadExtensions(db, id, requested)
      if (files) await db.runQuery(id, "SET allowed_directories = ['files/']")
      if (remote.length || granted.length) {
        for (const [path, url] of remote) {
          await db.registerFileURL(path, url, DuckDBDataProtocol.HTTP, false)
        }
        // SQL sees the alias. Only the private worker gets the corresponding
        // signed URL or temporary credentials, through the grant message.
        for (const path of granted) {
          await db.registerFileURL(path, PRIVATE_URL_PREFIX + path, DuckDBDataProtocol.HTTP, false)
        }
        // Each path contains only the checked ASCII file name and our prefix.
        const allowed = [...remote.map(([path]) => path), ...granted]
          .map((path) => "'" + path + "'")
          .join(',')
        await db.runQuery(id, 'SET allowed_paths = [' + allowed + ']')
      }
      await db.runQuery(id, 'SET enable_external_access = false')
      if (privateAuth) await privateAuth.authenticate()
      await db.disconnect(id)
    })
  } catch (error) {
    terminate()
    throw error
  } finally {
    clearTimeout(timer)
  }

  const control = serial()
  const connections = new Set()
  const authenticate = privateAuth ? privateAuth.authenticate : null
  const settle = privateMode ? () => settleStreams(connections, grantGeneration) : undefined
  let closing
  const available = () => !closing && !engineWorker.stopped

  // Snapshot earlier SQL on every connection before queuing a multi-step
  // operation. Later SQL sees the new control.idle promise and waits for it.
  function exclusive(work) {
    const earlier = Promise.all(Array.from(connections, (conn) => conn.idle))
    return control.add(async () => {
      await earlier
      return run(work)
    })
  }

  // An open cursor keeps its input files live.
  async function fileOperation(name, work) {
    if (!available()) throw Error('DuckDB is closed')
    if (!files) throw Error('Enable files to use in-memory file buffers')
    const path = filePath(name)
    return exclusive(() => {
      for (const conn of connections) {
        if (conn.busy) throw Error('Close active DuckDB streams before accessing files')
      }
      return work(path)
    })
  }

  return {
    version,
    platform,
    async connect() {
      if (!available()) throw Error('DuckDB is closed')
      return control.add(async () => {
        const id = await run(() => db.connectInternal())
        const conn = connection({
          db,
          id,
          limit: maxBytes,
          run,
          available,
          control,
          exclusive,
          authenticate,
          generation: () => grantGeneration,
          settleStreams: settle,
          onClose: () => connections.delete(conn),
        })
        connections.add(conn)
        return conn.api
      })
    },
    async registerFile(name, bytes) {
      const data = copyInput(bytes, maxUploadBytes, maxUploadBytes === maxBytes ? 'maxBytes' : 'maxUploadBytes')
      return fileOperation(name, (path) => db.registerFileBuffer(path, data))
    },
    readFile(name) {
      return fileOperation(name, async (path) => {
        // copyFileToBuffer alone can create a missing file. Stat the exact
        // virtual key first and reject large output before it crosses threads.
        const file = (await db.globFiles(path)).find((item) => item.fileName === path)
        if (!file) throw Error('No such DuckDB file: ' + name)
        if (!Number.isSafeInteger(file.fileSize) || file.fileSize < 0) throw Error('Invalid DuckDB file size')
        checkSize(file.fileSize, maxBytes)
        const data = await db.copyFileToBuffer(path)
        if (data.length !== file.fileSize) throw Error('DuckDB file size changed while reading')
        return data
      })
    },
    dropFile(name) {
      return fileOperation(name, (path) => db.dropFile(path))
    },
    close() {
      if (engineWorker.stopped && !closing) return Promise.resolve()
      closing ??= control.idle
        .then(async () => {
          const all = await Promise.allSettled(Array.from(connections, (conn) => conn.api.close()))
          const failed = all.find((result) => result.status === 'rejected')
          if (failed) throw failed.reason
        })
        .finally(() => terminate())
      return closing
    },
    terminate() {
      terminate()
    },
  }
}
